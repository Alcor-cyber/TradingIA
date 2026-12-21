# TradingIA — portefeuille boursier **fictif** (PWA)

> ⚠️ **Simulation uniquement.** Aucune connexion à un courtier, aucun ordre réel n'est jamais passé. Rien ici ne constitue un conseil en investissement.

Application web installable sur iPhone (PWA) pour suivre un portefeuille fictif ouvert le **21/12/2026** avec un capital de **250 €** :

| Ligne | Place | Montant | Prix d'entrée (modifiable) |
|---|---|---|---|
| Nvidia (NVDA) | Nasdaq | 100 € | 136,10 $ |
| Red Cat Holdings (RCAT) | Nasdaq | 75 € | 2,13 $ |
| Alphabet (GOOG) | Nasdaq | 75 € | 278,61 $ |

Les quantités fractionnaires sont calculées avec le taux EUR/USD BCE du 21/12/2026 (API Frankfurter). Si le taux n'est pas encore publié (vers 16 h), l'appli prend le dernier disponible, le marque « provisoire » et recalcule automatiquement plus tard. Le taux reste modifiable dans **Réglages**.

## Architecture

```
iPhone (PWA, écran d'accueil)                         Cloudflare Worker (gratuit)
┌───────────────────────────────┐   /api/sync       ┌────────────────────────────────────┐
│ app/  HTML/CSS/JS (modules ES)│ ────────────────▶ │ worker/src/index.js                │
│  • IndexedDB (lignes, journal,│   /api/quote …    │  • sert aussi l'appli (Static Assets)│
│    bilans, historique)        │ ◀──────────────── │  • Cron chaque minute : cours →     │
│  • Finnhub websocket (US)     │                   │    règles → Web Push (VAPID+RFC 8291)│
│  • Twelve Data / Alpha Vantage│   Web Push        │  • Cron lundi 07:00 UTC : bilan vs  │
│  • sw.js : push + hors-ligne  │ ◀──────────────── │    S&P 500 et CAC 40               │
└───────────────────────────────┘                   │  • KV : lignes, abonnement, alertes │
        app/js/shared/  ◀── modules communs ──▶     └────────────────────────────────────┘
   calc.js · rules.js · market-hours.js · report.js
```

- **Cours** : Finnhub websocket (temps réel US) → Finnhub REST → Twelve Data → Alpha Vantage → serveur (Yahoo, places étrangères, différé). Conversion USD→EUR en direct (Finnhub `OANDA:EUR_USD` ou Twelve Data), sinon taux BCE.
- **Règles par ligne** (modifiables) : stop-loss −15 % (« Vendre », vente simulée en un clic), prise de bénéfice +25 % (« Encaisser la moitié »), mouvement brutal ±5 % sur la séance. Calculées sur le cours vs prix d'entrée (et vs clôture de la veille pour la séance). Une alerte par règle et par jour.
- **Horaires de marché** : NYSE/Nasdaq avec jours fériés US calculés (Pâques, Juneteenth, reports, séances écourtées), Euronext, Xetra, Londres ; week-ends pour les autres places. Aucune alerte Bourse fermée.
- **Tickers du monde entier** : suffixes Yahoo (`AIR.PA`, `SAP.DE`, `HSBA.L`, `7203.T`, `0700.HK`…).
- **Données** : IndexedDB, export/import JSON (clés API exclues de l'export).
- **Clés** : saisies dans Réglages et stockées sur l'appareil ; côté serveur, en secrets Wrangler. Jamais dans le code.

## 1. Obtenir les clés API (gratuites)

1. **Finnhub** (prioritaire) : allez sur <https://finnhub.io/register>, créez un compte, puis copiez la clé affichée sur le tableau de bord (« API Key »). Offre gratuite : 60 requêtes/min + websocket temps réel US.
2. **Twelve Data** (secours, places mondiales) : <https://twelvedata.com/pricing> → *Basic* (gratuit) → *API Keys*. 800 requêtes/jour.
3. **Alpha Vantage** (dernier secours) : <https://www.alphavantage.co/support/#api-key> → formulaire → clé affichée immédiatement. 25 requêtes/jour.

Dans l'appli : **Réglages → Clés API** → collez → *Enregistrer les clés*.

## 2. Déployer gratuitement (Cloudflare Workers)

Prérequis : un ordinateur avec [Node.js 20+](https://nodejs.org) et un compte gratuit <https://dash.cloudflare.com/sign-up>.

```bash
git clone https://github.com/alcor-cyber/TradingIA.git && cd TradingIA
npm install
cd worker
npx wrangler login                              # ouvre le navigateur pour autoriser Cloudflare
npx wrangler kv namespace create TRADINGIA      # copiez l'« id » affiché…
#   …et collez-le dans worker/wrangler.toml à la place de REMPLACEZ_PAR_VOTRE_ID_KV
cd .. && npm run vapid                          # génère les clés de notification
cd worker
npx wrangler secret put VAPID_PRIVATE_JWK       # collez la ligne JSON « Clé privée »
npx wrangler secret put FINNHUB_KEY             # collez votre clé Finnhub (surveillance appli fermée)
npx wrangler deploy                             # affiche l'adresse https://tradingia.<vous>.workers.dev
```

Le Worker sert **l'appli et l'API à la même adresse** : rien d'autre à héberger. Le Cron (chaque minute, gratuit) ignore les places fermées et n'écrit dans KV que lorsqu'une alerte part (quotas gratuits respectés).

Pour mettre à jour plus tard : `git pull && npm run deploy`.

> Tester en local sans compte : `npm run serve` (API simulée) puis <http://localhost:8787>.

## 3. Installer l'appli sur l'iPhone (iOS 16.4 ou plus récent)

1. Ouvrez **Safari** à l'adresse `https://tradingia.<vous>.workers.dev`.
2. Touchez **Partager** (carré avec flèche) → **Sur l'écran d'accueil** → **Ajouter**.
3. Ouvrez TradingIA **depuis l'icône** (indispensable pour les notifications sur iOS).
4. **Réglages → Notifications → Activer les notifications** → *Autoriser*.
5. Touchez **Tester** : une notification arrive en quelques secondes.
6. Saisissez vos clés API (étape 1).

Les alertes arrivent ensuite même appli fermée, avec le son de notification iOS ; appli ouverte, un carillon et un bandeau s'y ajoutent. Toucher une alerte « Vendre » ouvre directement la vente simulée.

## Tests

```bash
npm test            # 17 tests unitaires : fériés, règles, calculs, bilan, chiffrement Web Push, Worker, Cron
npm run test:e2e    # parcours complet sur iPhone simulé (Playwright), API simulées
```

## Structure

```
app/                 PWA (servie telle quelle, sans build)
  index.html, styles.css, manifest.webmanifest, sw.js, icons/
  js/main.js         interface, règles côté appli, ventes simulées, bilans, réglages
  js/quotes.js       sources de cours et de change
  js/db.js           IndexedDB + export/import
  js/notify.js       son, notifications locales, abonnement Web Push
  js/shared/         modules communs appli + serveur
worker/              Cloudflare Worker (API, Cron, Web Push sans dépendance)
tests/               unitaires (node:test) + bout en bout (Playwright)
```
