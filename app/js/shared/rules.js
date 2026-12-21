// Règles automatiques par ligne — module partagé (front + Worker).
// Les règles se basent sur le COURS (devise de cotation) : vs prix d'entrée pour stop-loss / prise de bénéfice,
// vs clôture précédente pour le mouvement brutal de séance.
import { DEFAULT_RULES, pct } from './calc.js';
import { marketStatus } from './market-hours.js';

export const ALERT = {
  STOP_LOSS: 'STOP_LOSS',
  TAKE_PROFIT: 'TAKE_PROFIT',
  MOVE_UP: 'MOVE_UP',
  MOVE_DOWN: 'MOVE_DOWN',
};

const fmt = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(1).replace('.', ',')} %`;

/**
 * Évalue les règles d'une ligne.
 * @param position {id, symbol, name, entryPrice, rules, status, takeProfitTaken}
 * @param quote {price, prevClose}
 * @param sent objet { clé → true } des alertes déjà envoyées (dédoublonnage par jour de bourse)
 * @param now Date
 * @returns {Array<{key,type,title,body,url,positionId,symbol,action}>}
 */
export function evaluateRules(position, quote, sent = {}, now = new Date()) {
  if (!position || position.status === 'closed' || !(position.qty > 0)) return [];
  if (!quote || !(quote.price > 0)) return [];
  const status = marketStatus(position.symbol, now);
  if (!status.open) return []; // jamais d'alerte Bourse fermée (week-end, fériés, hors séance)

  const r = { ...DEFAULT_RULES, ...(position.rules || {}) };
  const day = status.localDate;
  const change = pct(quote.price, position.entryPrice);
  const label = `${position.name || position.symbol} (${position.symbol})`;
  const out = [];
  const push = (type, extra) => {
    const key = `${position.id}:${type}:${day}`;
    if (sent[key]) return;
    out.push({ key, type, positionId: position.id, symbol: position.symbol, ...extra });
  };

  if (r.stopLossOn && change <= r.stopLossPct) {
    push(ALERT.STOP_LOSS, {
      title: `🔴 Vendre — ${position.symbol}`,
      body: `${label} : ${fmt(change)} depuis l'entrée (seuil ${r.stopLossPct} %). Vente simulée en un clic.`,
      url: `./#/sell/${position.id}/stop`,
      action: 'sell',
    });
  }
  if (r.takeProfitOn && change >= r.takeProfitPct && !position.takeProfitTaken) {
    push(ALERT.TAKE_PROFIT, {
      title: `🟢 Encaisser la moitié — ${position.symbol}`,
      body: `${label} : ${fmt(change)} depuis l'entrée (seuil +${r.takeProfitPct} %). Prise de bénéfice simulée possible.`,
      url: `./#/sell/${position.id}/half`,
      action: 'half',
    });
  }
  if (r.moveOn && quote.prevClose > 0) {
    const d = pct(quote.price, quote.prevClose);
    if (d >= r.movePct) {
      push(ALERT.MOVE_UP, {
        title: `⚡ Envolée — ${position.symbol}`,
        body: `${label} : ${fmt(d)} sur la séance.`,
        url: `./#/pos/${position.id}`,
      });
    } else if (d <= -r.movePct) {
      push(ALERT.MOVE_DOWN, {
        title: `⚡ Chute brutale — ${position.symbol}`,
        body: `${label} : ${fmt(d)} sur la séance.`,
        url: `./#/pos/${position.id}`,
      });
    }
  }
  return out;
}

/** Purge des clés d'alertes de plus de `days` jours (garde l'état compact). */
export function pruneSent(sent, now = new Date(), days = 10) {
  const limit = new Date(now.getTime() - days * 864e5).toISOString().slice(0, 10);
  const out = {};
  for (const [k, v] of Object.entries(sent || {})) {
    const d = k.split(':').pop();
    if (d >= limit) out[k] = v;
  }
  return out;
}
