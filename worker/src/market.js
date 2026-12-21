// Sources de données côté Worker : Finnhub (US, clé en secret), Yahoo Finance (monde, sans clé), Frankfurter (BCE).
import { isUS } from '../../app/js/shared/market-hours.js';

const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; TradingIA-sim/1.0)' };

async function json(url, init) {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error(`${r.status} ${url.split('?')[0]}`);
  return r.json();
}

/** Cours Finnhub : { price, prevClose, open, high, low, t } */
export async function finnhubQuote(symbol, key) {
  const j = await json(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${key}`);
  if (!j || !(j.c > 0)) throw new Error('finnhub: pas de cours');
  return { symbol, price: j.c, prevClose: j.pc, open: j.o, high: j.h, low: j.l, t: j.t * 1000, source: 'finnhub' };
}

/** Graphique Yahoo (non officiel, sans clé) : cours + série journalière. */
export async function yahooChart(symbol, range = '1mo', interval = '1d') {
  const j = await json(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}`, { headers: UA });
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error('yahoo: vide');
  const m = r.meta || {};
  const ts = r.timestamp || [];
  const closes = r.indicators?.quote?.[0]?.close || [];
  const series = [];
  for (let i = 0; i < ts.length; i++) {
    if (closes[i] == null) continue;
    series.push({ d: new Date((ts[i] + (m.gmtoffset || 0)) * 1000).toISOString().slice(0, 10), c: closes[i] });
  }
  // Clôture de la veille : la dernière clôture d'une séance antérieure à celle du dernier cours
  // (chartPreviousClose est la clôture AVANT la période demandée, pas celle de la veille).
  const lastDay = m.regularMarketTime ? new Date((m.regularMarketTime + (m.gmtoffset || 0)) * 1000).toISOString().slice(0, 10) : null;
  const before = lastDay ? series.filter((x) => x.d < lastDay) : series.slice(0, -1);
  const prevClose = m.previousClose ?? (before.length ? before[before.length - 1].c : m.chartPreviousClose);
  return {
    quote: { symbol, price: m.regularMarketPrice, prevClose, currency: m.currency, t: (m.regularMarketTime || 0) * 1000, source: 'yahoo' },
    series,
  };
}

export async function getQuote(symbol, env) {
  if (isUS(symbol) && env.FINNHUB_KEY) {
    try { return await finnhubQuote(symbol, env.FINNHUB_KEY); } catch { /* secours Yahoo */ }
  }
  const { quote } = await yahooChart(symbol, '5d', '1d');
  if (!(quote.price > 0)) throw new Error(`pas de cours pour ${symbol}`);
  return quote;
}

export async function getQuotes(symbols, env) {
  const out = {};
  await Promise.all([...new Set(symbols)].map(async (s) => {
    try { out[s] = await getQuote(s, env); } catch (e) { out[s] = { symbol: s, error: String(e.message || e) }; }
  }));
  return out;
}

/** Série journalière ~1 mois : [{d, c}] */
export async function getHistory(symbol, range = '1mo') {
  try {
    return (await yahooChart(symbol, range, '1d')).series;
  } catch {
    return stooqHistory(symbol);
  }
}

/** Secours indices via Stooq (CSV). */
async function stooqHistory(symbol) {
  const map = { '^GSPC': '^spx', '^FCHI': '^cac' };
  const s = map[symbol] || symbol.toLowerCase().replace(/\.([a-z]+)$/, '.$1');
  const r = await fetch(`https://stooq.com/q/d/l/?s=${encodeURIComponent(s)}&i=d`, { headers: UA });
  if (!r.ok) throw new Error('stooq');
  const lines = (await r.text()).trim().split('\n').slice(1);
  return lines.slice(-40).map((l) => { const c = l.split(','); return { d: c[0], c: +c[4] }; }).filter((x) => x.c > 0);
}

/** Taux BCE base EUR (Frankfurter). date = 'latest' ou 'YYYY-MM-DD'. */
export async function getRates(date = 'latest') {
  for (const base of ['https://api.frankfurter.dev/v1', 'https://api.frankfurter.app']) {
    try {
      const j = await json(`${base}/${date}?base=EUR`);
      return { date: j.date, rates: { EUR: 1, ...j.rates } };
    } catch { /* hôte suivant */ }
  }
  throw new Error('taux de change indisponibles');
}
