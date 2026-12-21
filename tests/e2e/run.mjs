// Test de bout en bout (iPhone simulé) : démarrage, cours temps réel, règle stop-loss, vente simulée,
// ajout d'une ligne, modification du prix d'entrée, push serveur, bilan hebdomadaire, export JSON.
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { start, kv } from './static-server.mjs';
import { runMonitor } from '../../worker/src/index.js';

const require = createRequire(import.meta.url);
const { chromium, devices } = require(require.resolve('playwright', { paths: [execSync('npm root -g').toString().trim()] }));
const SHOTS = new URL('./screenshots/', import.meta.url).pathname; mkdirSync(SHOTS, { recursive: true });
const BASE = 'http://localhost:8788';
const server = await start(8788);
const browser = await chromium.launch();
const ctx = await browser.newContext({ ...devices['iPhone 13'], serviceWorkers: 'block' });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
const step = (s) => console.log(`✓ ${s}`);

// Mardi 22/12/2026, 11 h à New York : marché ouvert
await page.clock.setFixedTime(new Date('2026-12-22T16:00:00Z'));
// API externes simulées côté navigateur
await page.route(/api\.frankfurter\.(dev|app)/, (r) => { const d = new URL(r.request().url()).pathname.split('/').pop(); r.fulfill({ json: { date: d === 'latest' ? '2026-12-22' : d, rates: { USD: d === 'latest' ? 1.1750 : 1.1712, GBP: 0.8721 } } }); });
const prices = { NVDA: 141.2, RCAT: 2.31, GOOG: 281.4 };
await page.route(/finnhub\.io\/api\/v1\/quote/, (r) => { const s = new URL(r.request().url()).searchParams.get('symbol'); r.fulfill({ json: { c: prices[s], pc: prices[s] * 0.99, o: 1, h: 1, l: 1, t: 1766419200 } }); });
let wsRoute;
await page.routeWebSocket(/ws\.finnhub\.io/, (ws) => { wsRoute = ws; ws.onMessage(() => {}); });

await page.goto(BASE + '/');
await page.waitForSelector('.pos');
let st = await page.evaluate(() => ({ pos: window.__tradingia.S.positions, fx: window.__tradingia.S.entryFx, backend: window.__tradingia.S.backend }));
assert.equal(st.pos.length, 3);
assert.equal(st.fx.date, '2026-12-21'); assert.equal(st.fx.provisional, false);
const nvda = st.pos.find((p) => p.symbol === 'NVDA');
assert.ok(Math.abs(nvda.qty - (100 * 1.1712) / 136.10) < 1e-9, 'quantité NVDA');
assert.ok(st.backend.ok && st.backend.vapidPublicKey, 'Worker détecté');
step(`portefeuille de départ : NVDA ${nvda.qty.toFixed(6)} titres (EUR/USD 1,1712 du 21/12/2026), serveur détecté`);

// Cours via le serveur (aucune clé saisie) puis clé Finnhub → websocket
await page.waitForFunction(() => window.__tradingia.md.quotes.NVDA?.price > 0);
step('cours reçus via le serveur (sans clé)');
await page.click('nav a[data-view=settings]');
await page.fill('input[name=finnhubKey]', 'demo-key-local');
await page.click('#keys button[type=submit]');
await page.waitForFunction(() => window.__tradingia.md.wsState === 'live');
assert.equal(await page.evaluate(() => localStorage.length), 0, 'rien en localStorage');
step('clé Finnhub enregistrée localement, websocket connecté');

await page.click('nav a[data-view=portfolio]');
wsRoute.send(JSON.stringify({ type: 'trade', data: [{ s: 'OANDA:EUR_USD', p: 1.1801, t: Date.now() }] }));
wsRoute.send(JSON.stringify({ type: 'trade', data: [{ s: 'NVDA', p: 112.0, t: Date.now(), v: 10 }] })); // −17,7 % → stop-loss
await page.waitForSelector('.toast.bad');
const toastText = await page.textContent('.toast.bad');
assert.match(toastText, /Vendre — NVDA/);
assert.equal(await page.evaluate(() => window.__tradingia.md.rates.USD), 1.1801);
await page.waitForSelector('.pos.alert-sl');
step('trade websocket NVDA à 112 $ → alerte « Vendre » + conversion USD→EUR en direct (1,1801)');
await page.screenshot({ path: SHOTS + '1-alerte-stop-loss.png' });

// Vente simulée en un clic depuis l'alerte
await page.click('.toast.bad .toast-link');
await page.waitForSelector('.sheet');
assert.equal(await page.inputValue('input[name=pct]'), '100');
await page.screenshot({ path: SHOTS + '2-vente-simulee.png' });
await page.click('.sheet button[type=submit]');
await page.waitForFunction(() => window.__tradingia.S.positions.find((p) => p.id === 'nvda').status === 'closed');
st = await page.evaluate(() => ({ cash: window.__tradingia.S.cashEUR, j: window.__tradingia.S.journal }));
const sale = st.j.find((x) => x.type === 'VENTE');
assert.ok(Math.abs(st.cash - (nvda.qty * 112) / 1.1801) < 0.01, 'liquidités');
assert.ok(sale && sale.simulated && /Stop-loss/.test(sale.reason));
step(`vente simulée : ${st.cash.toFixed(2)} € en liquidités fictives, journalisée`);

// Modification du prix d'entrée GOOG → quantité recalculée
await page.click('.pos[data-id=goog] a[href="#/pos/goog"]');
await page.fill('input[name=entry]', '270');
await page.fill('input[name=sl]', '10');
await page.click('.sheet button[type=submit]');
await page.waitForFunction(() => window.__tradingia.S.positions.find((p) => p.id === 'goog').entryPrice === 270);
const goog = await page.evaluate(() => window.__tradingia.S.positions.find((p) => p.id === 'goog'));
assert.ok(Math.abs(goog.qty - (75 * 1.1712) / 270) < 1e-9);
assert.equal(goog.rules.stopLossPct, -10);
step('prix d’entrée GOOG modifié (270 $) → quantité recalculée, stop-loss −10 %');

// Ajout d'une ligne étrangère (Airbus, Paris) financée par les liquidités
await page.goto(BASE + '/#/add');
await page.fill('input[name=symbol]', 'AIR.PA');
await page.fill('input[name=name]', 'Airbus');
await page.fill('input[name=amount]', '40');
await page.click('#fetch-px');
await page.waitForFunction(() => document.querySelector('input[name=entry]').value !== '');
await page.click('.sheet button[type=submit]');
await page.waitForSelector('.pos >> text=Airbus');
const air = await page.evaluate(() => window.__tradingia.S.positions.find((p) => p.symbol === 'AIR.PA'));
assert.equal(air.currency, 'EUR'); assert.equal(air.entryPrice, 171.2); assert.ok(air.fundedByCash);
step(`ligne AIR.PA ajoutée (cours Euronext via serveur : ${air.entryPrice} €), financée par les liquidités`);

// Synchro serveur + Cron : RCAT chute de 20 % → push « Vendre »
await page.waitForTimeout(1200);
const user = JSON.parse([...kv.entries()].find(([k]) => k.startsWith('user:'))[1]);
assert.equal(user.positions.find((p) => p.id === 'nvda').status, 'closed');
const pushes = [];
const r = await runMonitor({ KV: { get: async (k, t) => (kv.has(k) ? (t === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null), put: async (k, v) => kv.set(k, v) }, VAPID_PRIVATE_JWK: '{}' },
  new Date('2026-12-22T16:00:00Z'), { getQuotes: async (s) => Object.fromEntries(s.map((x) => [x, { price: x === 'RCAT' ? 1.7 : 300, prevClose: x === 'RCAT' ? 1.75 : 300 }])), sendPush: async (_, p) => { pushes.push(p); return { ok: true }; } });
assert.ok(r.alerts >= 1);
step(`Cron serveur : ${r.alerts} alerte(s) — ${JSON.parse(kv.get('user:' + user.id)).alerts.map((a) => a.type).join(', ')} (push non envoyé : appareil non abonné dans ce test)`);

// Bilan hebdomadaire (lundi suivant) via le serveur
await page.clock.setFixedTime(new Date('2026-12-28T08:00:00Z'));
await page.goto(BASE + '/#/reports');
await page.reload();
await page.waitForSelector('.report', { timeout: 15000 });
const rep = await page.textContent('.report');
assert.match(rep, /S&P 500/); assert.match(rep, /CAC 40/);
step('bilan hebdomadaire généré automatiquement le lundi (vs S&P 500 et CAC 40)');
await page.screenshot({ path: SHOTS + '3-bilan.png' });

// Journal + export JSON
await page.goto(BASE + '/#/journal');
await page.waitForSelector('.tag.vente');
const [dl] = await Promise.all([page.waitForEvent('download'), page.goto(BASE + '/#/settings').then(() => page.click('#export'))]);
const data = JSON.parse(require('node:fs').readFileSync(await dl.path(), 'utf8'));
assert.equal(data.simulation, true); assert.ok(!('finnhubKey' in data.settings)); assert.ok(data.journal.length >= 5);
step('journal affiché ; export JSON sans clé API');

await page.goto(BASE + '/');
await page.waitForSelector('.pos');
const big = await page.screenshot({ path: SHOTS + '0-tableau-de-bord.png', fullPage: true });
assert.deepEqual(errors.filter((e) => !/WebSocket|ERR_|Failed to load resource/.test(e)), [], 'erreurs console');
step('aucune erreur JavaScript');
await browser.close(); server.close();
console.log(`\nTous les tests de bout en bout passent. Captures : ${SHOTS}`);
