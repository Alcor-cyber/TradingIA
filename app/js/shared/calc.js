// Calculs du portefeuille FICTIF — module partagé (front + Worker).
import { parseSymbol } from './market-hours.js';

export const PORTFOLIO_OPENED = '2026-12-21';

/** Portefeuille de départ (capital fictif 250 €). Les quantités sont calculées au premier lancement. */
export const DEFAULT_POSITIONS = [
  { id: 'nvda', symbol: 'NVDA', name: 'Nvidia', exchangeLabel: 'Nasdaq', investedEUR: 100, entryPrice: 136.10, currency: 'USD' },
  { id: 'rcat', symbol: 'RCAT', name: 'Red Cat Holdings', exchangeLabel: 'Nasdaq', investedEUR: 75, entryPrice: 2.13, currency: 'USD' },
  { id: 'goog', symbol: 'GOOG', name: 'Alphabet', exchangeLabel: 'Nasdaq', investedEUR: 75, entryPrice: 278.61, currency: 'USD' },
];

export const DEFAULT_RULES = {
  stopLossPct: -15, stopLossOn: true,
  takeProfitPct: 25, takeProfitOn: true,
  movePct: 5, moveOn: true,
};

/**
 * Taux « unités de devise pour 1 € » (base EUR, comme la BCE / Frankfurter).
 * GBX (pence) = GBP × 100.
 */
export function rateFor(currency, rates) {
  const c = String(currency || 'EUR').toUpperCase();
  if (c === 'EUR') return 1;
  if (c === 'GBX' || c === 'GBP_PENCE') return rates.GBP ? rates.GBP * 100 : NaN;
  return rates[c] ?? NaN;
}
/** Montant en devise → euros. */
export const toEUR = (amount, currency, rates) => amount / rateFor(currency, rates);
/** Euros → montant en devise. */
export const fromEUR = (eur, currency, rates) => eur * rateFor(currency, rates);

/** Quantité fractionnaire achetée avec `investedEUR` au prix `entryPrice` (devise de cotation), au taux d'entrée. */
export function computeQty(investedEUR, entryPrice, currency, entryRates) {
  const r = rateFor(currency, entryRates);
  if (!(entryPrice > 0) || !(r > 0)) return 0;
  return (investedEUR * r) / entryPrice;
}

export const pct = (a, b) => (b ? ((a - b) / b) * 100 : 0);
export const round = (x, n = 2) => Math.round(x * 10 ** n) / 10 ** n;

/**
 * Valorisation d'une ligne.
 * @param position {symbol, qty, investedEUR, entryPrice, currency}
 * @param quote {price, prevClose}
 * @param rates taux actuels base EUR
 */
export function valuePosition(position, quote, rates) {
  const price = quote?.price ?? position.entryPrice;
  const currency = position.currency || parseSymbol(position.symbol).exchange.currency;
  const valueEUR = toEUR(position.qty * price, currency, rates);
  const costEUR = position.investedEUR;
  const pnlEUR = valueEUR - costEUR;
  return {
    price,
    valueEUR,
    costEUR,
    pnlEUR,
    pnlPct: costEUR ? (pnlEUR / costEUR) * 100 : 0,
    priceChangePct: pct(price, position.entryPrice), // base des règles (cours vs prix d'entrée)
    dayChangePct: quote?.prevClose ? pct(price, quote.prevClose) : null,
  };
}

/** Totaux du portefeuille (lignes ouvertes + liquidités fictives). */
export function portfolioTotals(positions, quotes, rates, cashEUR = 0) {
  let value = 0, cost = 0;
  for (const p of positions) {
    if (p.status === 'closed' || !(p.qty > 0)) continue;
    const v = valuePosition(p, quotes[p.symbol], rates);
    if (!Number.isFinite(v.valueEUR)) continue;
    value += v.valueEUR; cost += v.costEUR;
  }
  const initial = positions.reduce((s, p) => s + (p.initialInvestedEUR ?? p.investedEUR ?? 0), 0);
  const total = value + cashEUR;
  return {
    positionsValueEUR: value,
    costEUR: cost,
    cashEUR,
    totalEUR: total,
    pnlOpenEUR: value - cost,
    pnlOpenPct: cost ? ((value - cost) / cost) * 100 : 0,
    initialEUR: initial,
    pnlTotalEUR: total - initial,
    pnlTotalPct: initial ? ((total - initial) / initial) * 100 : 0,
  };
}

/**
 * Vente simulée d'une fraction (0–1) d'une ligne. Ne passe AUCUN ordre : met à jour l'état local.
 * @returns {{position, proceedsEUR, journal}}
 */
export function simulateSale(position, fraction, price, rates, reason, when = new Date()) {
  const f = Math.min(1, Math.max(0, fraction));
  const qtySold = position.qty * f;
  const currency = position.currency;
  const proceedsEUR = toEUR(qtySold * price, currency, rates);
  const costSold = position.investedEUR * f;
  const remaining = position.qty - qtySold;
  const next = {
    ...position,
    qty: f >= 1 ? 0 : remaining,
    investedEUR: f >= 1 ? 0 : position.investedEUR - costSold,
    status: f >= 1 ? 'closed' : position.status || 'open',
    realizedEUR: (position.realizedEUR || 0) + (proceedsEUR - costSold),
  };
  const journal = {
    date: when.toISOString(), type: 'VENTE', symbol: position.symbol, name: position.name,
    qty: qtySold, price, currency, amountEUR: proceedsEUR, pnlEUR: proceedsEUR - costSold, reason,
    simulated: true,
  };
  return { position: next, proceedsEUR, journal };
}
