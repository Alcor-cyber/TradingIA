// Bilan hebdomadaire — module partagé (front + Worker).
import { rateFor } from './calc.js';

const iso = (d) => d.toISOString().slice(0, 10);

/** Dernière clôture d'une série [{d:'YYYY-MM-DD', c}] à une date ≤ `date`. */
export function closeOnOrBefore(series, date) {
  let best = null;
  for (const pt of series || []) if (pt.d <= date && (!best || pt.d > best.d)) best = pt;
  return best;
}

/**
 * Fenêtre du bilan : de la dernière clôture ≤ (fin − 7 j) à la dernière clôture strictement avant `now`.
 * Le lundi matin, cela donne « vendredi précédent → vendredi dernier ».
 */
export function reportWindow(now = new Date()) {
  const today = iso(now);
  const end = iso(new Date(now.getTime() - 864e5));
  const start = iso(new Date(now.getTime() - 8 * 864e5));
  return { today, start, end };
}

const perf = (series, start, end) => {
  const a = closeOnOrBefore(series, start), b = closeOnOrBefore(series, end);
  if (!a || !b || !a.c) return null;
  return { pct: ((b.c - a.c) / a.c) * 100, from: a.d, to: b.d };
};

/**
 * Calcule le bilan.
 * @param {object} o
 * @param o.positions lignes ouvertes {symbol, name, qty, investedEUR, currency, openedAt}
 * @param o.histories { symbol → [{d,c}] }
 * @param o.bench { spx:[{d,c}], cac:[{d,c}] }
 * @param o.fxStart taux base EUR au début ; o.fxEnd à la fin
 * @param o.cashEUR liquidités fictives
 */
export function computeWeeklyReport({ positions, histories, bench, fxStart, fxEnd, cashEUR = 0, now = new Date() }) {
  const w = reportWindow(now);
  let startVal = cashEUR, endVal = cashEUR;
  const lines = [];
  for (const p of positions) {
    if (p.status === 'closed' || !(p.qty > 0)) continue;
    const s = histories[p.symbol] || [];
    const a = closeOnOrBefore(s, w.start), b = closeOnOrBefore(s, w.end);
    if (!b) { lines.push({ symbol: p.symbol, name: p.name, pct: null }); continue; }
    const openedLater = p.openedAt && p.openedAt.slice(0, 10) > w.start;
    const vStart = openedLater || !a ? p.investedEUR : (p.qty * a.c) / rateFor(p.currency, fxStart);
    const vEnd = (p.qty * b.c) / rateFor(p.currency, fxEnd);
    startVal += vStart; endVal += vEnd;
    lines.push({ symbol: p.symbol, name: p.name, pct: ((vEnd - vStart) / vStart) * 100, valueEUR: vEnd });
  }
  const spx = perf(bench?.spx, w.start, w.end);
  const cac = perf(bench?.cac, w.start, w.end);
  const portfolioPct = startVal ? ((endVal - startVal) / startVal) * 100 : null;
  return {
    id: w.today,
    createdAt: now.toISOString(),
    period: { start: w.start, end: w.end },
    portfolio: { pct: portfolioPct, startEUR: startVal, endEUR: endVal },
    spx: spx?.pct ?? null,
    cac: cac?.pct ?? null,
    vsSpx: portfolioPct != null && spx ? portfolioPct - spx.pct : null,
    vsCac: portfolioPct != null && cac ? portfolioPct - cac.pct : null,
    lines,
  };
}

const f = (x) => (x == null || !Number.isFinite(x) ? 'n/d' : `${x >= 0 ? '+' : ''}${x.toFixed(2).replace('.', ',')} %`);

/** Texte court pour la notification. */
export function reportSummary(r) {
  return `Portefeuille ${f(r.portfolio.pct)} · S&P 500 ${f(r.spx)} · CAC 40 ${f(r.cac)}`;
}
export { f as fmtPct };
