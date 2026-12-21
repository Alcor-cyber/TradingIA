// Données de marché côté appli : Finnhub (websocket + REST) en priorité, Twelve Data puis Alpha Vantage en secours,
// enfin le Worker (Yahoo) pour les places hors US. Taux de change : Frankfurter (BCE), Twelve Data/Finnhub en direct.
import { parseSymbol, isUS, marketStatus } from './shared/market-hours.js';

const FRANKFURTER = ['https://api.frankfurter.dev/v1', 'https://api.frankfurter.app'];

async function getJSON(url, init) {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** Taux BCE base EUR pour une date ('latest' ou 'YYYY-MM-DD'). */
export async function fetchRates(date = 'latest') {
  let last;
  for (const base of FRANKFURTER) {
    try {
      const j = await getJSON(`${base}/${date}?base=EUR`);
      if (j && j.rates) return { date: j.date, rates: { EUR: 1, ...j.rates }, source: 'BCE (Frankfurter)' };
    } catch (e) { last = e; }
  }
  throw last || new Error('taux indisponibles');
}

export class MarketData extends EventTarget {
  constructor() {
    super();
    this.settings = {};
    this.symbols = [];
    this.quotes = {};
    this.rates = { EUR: 1 };
    this.ratesInfo = { source: '—', time: null };
    this.ws = null;
    this.wsState = 'off';
    this.timers = [];
    this.lastCall = {}; // anti-dépassement des quotas gratuits
    this.errors = {};
  }

  configure(settings) {
    const prevKey = this.settings.finnhubKey;
    this.settings = { ...settings };
    if (prevKey !== settings.finnhubKey && this.running) this.connectWS();
  }

  backendBase() {
    const b = (this.settings.backendUrl || '').trim().replace(/\/$/, '');
    return b || (this.settings.backendSameOrigin ? '' : null);
  }

  setSymbols(symbols) {
    const next = [...new Set(symbols.map((s) => s.toUpperCase()))];
    const added = next.filter((s) => !this.symbols.includes(s));
    const removed = this.symbols.filter((s) => !next.includes(s));
    this.symbols = next;
    if (this.ws && this.ws.readyState === 1) {
      for (const s of removed) if (isUS(s)) this.ws.send(JSON.stringify({ type: 'unsubscribe', symbol: s }));
      for (const s of added) if (isUS(s)) this.ws.send(JSON.stringify({ type: 'subscribe', symbol: s }));
    }
    if (this.running && added.length) this.refreshQuotes(added, true);
  }

  start() {
    this.running = true;
    this.refreshRates();
    this.refreshQuotes(this.symbols, true);
    this.connectWS();
    this.timers.push(setInterval(() => this.refreshQuotes(this.symbols), 60_000));
    this.timers.push(setInterval(() => this.refreshRates(), 120_000));
  }
  stop() {
    this.running = false;
    this.timers.forEach(clearInterval); this.timers = [];
    if (this.ws) { this.ws.onclose = null; this.ws.close(); this.ws = null; }
  }

  emitQuote(symbol, q) {
    const prev = this.quotes[symbol] || {};
    this.quotes[symbol] = { ...prev, ...q, symbol, receivedAt: Date.now() };
    this.dispatchEvent(new CustomEvent('quote', { detail: this.quotes[symbol] }));
  }
  status(msg) { this.dispatchEvent(new CustomEvent('status', { detail: msg })); }

  // ---------- Finnhub websocket ----------
  connectWS() {
    if (this.ws) { this.ws.onclose = null; try { this.ws.close(); } catch { /* */ } this.ws = null; }
    const key = this.settings.finnhubKey;
    if (!key || typeof WebSocket === 'undefined') { this.wsState = 'off'; return; }
    const ws = new WebSocket(`wss://ws.finnhub.io?token=${encodeURIComponent(key)}`);
    this.ws = ws; this.wsState = 'connecting';
    ws.onopen = () => {
      this.wsState = 'live'; this.wsRetry = 0;
      for (const s of this.symbols) if (isUS(s)) ws.send(JSON.stringify({ type: 'subscribe', symbol: s }));
      ws.send(JSON.stringify({ type: 'subscribe', symbol: 'OANDA:EUR_USD' }));
      this.status('ws');
    };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type !== 'trade' || !Array.isArray(m.data)) return;
      const last = {};
      for (const t of m.data) last[t.s] = t; // dernier trade par symbole
      for (const t of Object.values(last)) {
        if (t.s === 'OANDA:EUR_USD') { this.setLiveUSD(t.p, 'Finnhub (direct)'); continue; }
        this.emitQuote(t.s, { price: t.p, t: t.t, source: 'Finnhub · temps réel' });
      }
    };
    ws.onclose = () => {
      this.wsState = 'off'; this.status('ws');
      if (!this.running) return;
      this.wsRetry = Math.min((this.wsRetry || 0) + 1, 6);
      setTimeout(() => this.running && this.connectWS(), 2000 * 2 ** this.wsRetry);
    };
    ws.onerror = () => { /* onclose gère la reconnexion */ };
  }

  setLiveUSD(usdPerEur, source) {
    if (!(usdPerEur > 0)) return;
    this.rates = { ...this.rates, USD: usdPerEur };
    this.ratesInfo = { source, time: Date.now() };
    this.dispatchEvent(new CustomEvent('rates', { detail: this.rates }));
  }

  // ---------- Taux de change ----------
  async refreshRates() {
    try {
      if (!this.rates.GBP || !this.ratesInfo.base || Date.now() - this.ratesInfo.base > 30 * 60_000) {
        const r = await fetchRates('latest');
        const liveUSD = this.ratesInfo.source.includes('direct') ? this.rates.USD : null;
        this.rates = { ...r.rates, ...(liveUSD ? { USD: liveUSD } : {}) };
        this.ratesInfo = { ...this.ratesInfo, base: Date.now(), source: liveUSD ? this.ratesInfo.source : `${r.source} du ${r.date}`, time: Date.now() };
        this.dispatchEvent(new CustomEvent('rates', { detail: this.rates }));
      }
    } catch { /* on garde les derniers taux */ }
    // EUR/USD quasi temps réel si Twelve Data est configuré et que le websocket ne fournit rien
    if (this.settings.twelveKey && !(this.ratesInfo.source.startsWith('Finnhub') && Date.now() - this.ratesInfo.time < 180_000)) {
      try {
        const j = await getJSON(`https://api.twelvedata.com/price?symbol=EUR/USD&apikey=${encodeURIComponent(this.settings.twelveKey)}`);
        if (j.price) this.setLiveUSD(+j.price, 'Twelve Data (direct)');
      } catch { /* */ }
    }
  }

  // ---------- Cours (REST) ----------
  throttle(key, ms) {
    const now = Date.now();
    if (this.lastCall[key] && now - this.lastCall[key] < ms) return false;
    this.lastCall[key] = now; return true;
  }

  async refreshQuotes(symbols, force = false) {
    const pending = [];
    for (const s of symbols) {
      const st = marketStatus(s);
      const q = this.quotes[s];
      // Marché fermé : un seul rafraîchissement toutes les 15 min suffit
      if (!force && !st.open && q && Date.now() - (q.receivedAt || 0) < 15 * 60_000) continue;
      // Websocket actif et cours récent : REST seulement toutes les 5 min (pour la clôture précédente)
      if (!force && this.wsState === 'live' && isUS(s) && q?.prevClose && Date.now() - (q.restAt || 0) < 5 * 60_000) continue;
      pending.push(s);
    }
    const viaBackend = [];
    await Promise.all(pending.map(async (s) => {
      const q = await this.restQuote(s);
      if (q) this.emitQuote(s, { ...q, restAt: Date.now() });
      else viaBackend.push(s);
    }));
    if (viaBackend.length) await this.backendQuotes(viaBackend);
  }

  async restQuote(symbol) {
    const { base, exchange } = parseSymbol(symbol);
    const st = this.settings;
    if (st.finnhubKey && isUS(symbol)) {
      try {
        const j = await getJSON(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${encodeURIComponent(st.finnhubKey)}`);
        if (j.c > 0) return { price: j.c, prevClose: j.pc, open: j.o, high: j.h, low: j.l, t: j.t * 1000, currency: 'USD', source: this.wsState === 'live' ? 'Finnhub · temps réel' : 'Finnhub' };
      } catch (e) { this.errors[symbol] = `Finnhub : ${e.message}`; }
    }
    if (st.twelveKey && this.throttle(`td:${symbol}`, 110_000)) {
      try {
        const mic = isUS(symbol) ? '' : `&mic_code=${exchange.mic}`;
        const j = await getJSON(`https://api.twelvedata.com/quote?symbol=${encodeURIComponent(base)}${mic}&apikey=${encodeURIComponent(st.twelveKey)}`);
        if (j && j.close) return { price: +j.close, prevClose: +j.previous_close, currency: j.currency || exchange.currency, t: (j.timestamp || 0) * 1000, source: 'Twelve Data' };
        if (j?.message) this.errors[symbol] = `Twelve Data : ${j.message}`;
      } catch (e) { this.errors[symbol] = `Twelve Data : ${e.message}`; }
    }
    if (st.alphaKey && this.throttle(`av:${symbol}`, 30 * 60_000)) {
      try {
        const j = await getJSON(`https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(base + exchange.av)}&apikey=${encodeURIComponent(st.alphaKey)}`);
        const g = j['Global Quote'];
        if (g && g['05. price']) return { price: +g['05. price'], prevClose: +g['08. previous close'], currency: exchange.currency, source: 'Alpha Vantage (différé)' };
        if (j.Note || j.Information) this.errors[symbol] = 'Alpha Vantage : quota atteint';
      } catch (e) { this.errors[symbol] = `Alpha Vantage : ${e.message}`; }
    }
    return null;
  }

  async backendQuotes(symbols) {
    const b = this.backendBase();
    if (b === null) return;
    try {
      const j = await getJSON(`${b}/api/quote?symbols=${encodeURIComponent(symbols.join(','))}`);
      for (const [s, q] of Object.entries(j)) {
        if (q && q.price > 0) {
          const cur = q.currency === 'GBp' ? 'GBX' : q.currency;
          this.emitQuote(s, { price: q.price, prevClose: q.prevClose, currency: cur, t: q.t, source: q.source === 'finnhub' ? 'Finnhub (serveur)' : 'Yahoo (serveur, différé)', restAt: Date.now() });
        } else if (q?.error) this.errors[s] = q.error;
      }
    } catch (e) { for (const s of symbols) this.errors[s] = `Serveur : ${e.message}`; }
  }

  /** Clôtures journalières ~1 mois [{d, c}] pour le mini-graphique et les bilans. */
  async history(symbol) {
    const { base, exchange } = parseSymbol(symbol);
    const st = this.settings;
    const b = this.backendBase();
    if (b !== null) {
      try { const j = await getJSON(`${b}/api/history?symbol=${encodeURIComponent(symbol)}`); if (j.series?.length) return j.series; } catch { /* */ }
    }
    if (st.twelveKey) {
      try {
        const mic = isUS(symbol) || symbol.startsWith('^') ? '' : `&mic_code=${exchange.mic}`;
        const j = await getJSON(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(base)}${mic}&interval=1day&outputsize=30&apikey=${encodeURIComponent(st.twelveKey)}`);
        if (j.values) return j.values.map((v) => ({ d: v.datetime.slice(0, 10), c: +v.close })).reverse();
      } catch { /* */ }
    }
    if (st.alphaKey && this.throttle(`avh:${symbol}`, 6 * 3600_000)) {
      try {
        const j = await getJSON(`https://www.alphavantage.co/query?function=TIME_SERIES_DAILY&outputsize=compact&symbol=${encodeURIComponent(base + exchange.av)}&apikey=${encodeURIComponent(st.alphaKey)}`);
        const ts = j['Time Series (Daily)'];
        if (ts) return Object.entries(ts).slice(0, 30).map(([d, v]) => ({ d, c: +v['4. close'] })).reverse();
      } catch { /* */ }
    }
    return [];
  }
}
