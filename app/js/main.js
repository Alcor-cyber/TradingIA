// TradingIA — portefeuille boursier FICTIF. Simulation uniquement : aucun ordre réel n'est jamais passé.
import { db, getSetting, setSetting, exportAll, importAll } from './db.js';
import { MarketData, fetchRates } from './quotes.js';
import { DEFAULT_POSITIONS, DEFAULT_RULES, PORTFOLIO_OPENED, computeQty, valuePosition, portfolioTotals, simulateSale, rateFor, toEUR } from './shared/calc.js';
import { evaluateRules, pruneSent } from './shared/rules.js';
import { marketStatus, parseSymbol, EXCHANGES } from './shared/market-hours.js';
import { computeWeeklyReport, reportSummary, fmtPct } from './shared/report.js';
import * as N from './notify.js';
import { eur, signedEur, pctf, qtyf, money, cls, esc, dateFr, sparkline, toast, modal } from './ui.js';

const FALLBACK_EURUSD = 1.17; // utilisé seulement si aucune source de taux n'est joignable (marqué « provisoire »)
const md = new MarketData();
const S = {
  settings: {}, positions: [], journal: [], reports: [], alertsLog: [], sentLocal: {},
  history: {}, ticks: {}, entryFx: null, cashEUR: 0,
  backend: { ok: false, base: null, vapidPublicKey: null, push: false },
};
const $ = (sel, root = document) => root.querySelector(sel);
const parseNum = (s) => { const n = parseFloat(String(s ?? '').replace(/\s/g, '').replace(',', '.')); return Number.isFinite(n) ? n : NaN; };
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
const randHex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
const fx4 = (x) => x.toLocaleString('fr-FR', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const openPositions = () => S.positions.filter((p) => p.status !== 'closed' && p.qty > 0);

// ======================= Persistance =======================
async function savePosition(p) { await db.put('positions', p); const i = S.positions.findIndex((x) => x.id === p.id); if (i >= 0) S.positions[i] = p; else S.positions.push(p); }
async function addJournal(entry) { const e = { ...entry, simulated: true }; const id = await db.put('journal', e); S.journal = await db.all('journal'); return id; }
async function setCash(v) { S.cashEUR = Math.round(v * 100) / 100; await setSetting('cashEUR', S.cashEUR); }

// ======================= Démarrage =======================
async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('message', onSwMessage);
  }
  document.addEventListener('pointerdown', N.unlockAudio, { once: false, passive: true });

  const entries = Object.fromEntries(await db.entries('settings'));
  S.settings = { soundOn: true, notifyOn: true, ...entries };
  S.cashEUR = entries.cashEUR || 0;
  S.entryFx = entries.entryFx || null;
  S.sentLocal = entries.sentLocal || {};
  S.alertsLog = entries.alertsLog || [];
  if (!S.settings.syncId) { S.settings.syncId = uid(); S.settings.syncSecret = randHex(24); await setSetting('syncId', S.settings.syncId); await setSetting('syncSecret', S.settings.syncSecret); }

  S.positions = await db.all('positions');
  S.journal = await db.all('journal');
  S.reports = await db.all('reports');
  for (const h of await db.all('history')) S.history[h.symbol] = h;
  for (const t of await db.all('ticks')) S.ticks[t.symbol] = t.points || [];

  if (!entries.initialized) await createStartingPortfolio();
  else if (S.entryFx?.provisional) refreshEntryFx(true);

  md.addEventListener('quote', onQuote);
  md.addEventListener('rates', scheduleRender);
  md.addEventListener('status', scheduleRender);
  await detectBackend();
  md.configure(mdSettings());
  md.setSymbols(openPositions().map((p) => p.symbol));
  md.start();

  window.addEventListener('hashchange', route);
  document.querySelectorAll('nav.tabs a').forEach((a) => a.addEventListener('click', () => N.unlockAudio()));
  route();
  loadHistories();
  if (S.backend.ok) pullBackendState().then(maybeWeeklyReport); else maybeWeeklyReport();
  setInterval(persistTicks, 60_000);
  setInterval(maybeWeeklyReport, 30 * 60_000); // appli restée ouverte jusqu'au lundi
  setInterval(() => { if (currentView() === 'portfolio') scheduleRender(); }, 30_000); // statut des marchés
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { md.refreshQuotes(md.symbols, true); if (S.backend.ok) pullBackendState(); } });
}

const mdSettings = () => ({
  finnhubKey: S.settings.finnhubKey || '', twelveKey: S.settings.twelveKey || '', alphaKey: S.settings.alphaKey || '',
  backendUrl: S.settings.backendUrl || '', backendSameOrigin: S.backend.ok && !S.settings.backendUrl,
});

/** Taux EUR/USD du 21/12/2026 (date d'ouverture) pour calculer les quantités fractionnaires. */
async function getEntryFx() {
  try {
    const r = await fetchRates(PORTFOLIO_OPENED);
    return { date: r.date, rates: r.rates, source: r.source, provisional: r.date !== PORTFOLIO_OPENED };
  } catch {
    return { date: null, rates: { EUR: 1, USD: FALLBACK_EURUSD }, source: 'valeur par défaut (hors ligne)', provisional: true };
  }
}

async function createStartingPortfolio() {
  S.entryFx = await getEntryFx();
  await setSetting('entryFx', S.entryFx);
  for (const d of DEFAULT_POSITIONS) {
    const p = {
      ...d, initialInvestedEUR: d.investedEUR, entryRate: rateFor(d.currency, S.entryFx.rates), fxAuto: true,
      qty: computeQty(d.investedEUR, d.entryPrice, d.currency, S.entryFx.rates),
      openedAt: `${PORTFOLIO_OPENED}T15:30:00.000Z`, status: 'open', rules: { ...DEFAULT_RULES },
    };
    await savePosition(p);
    await addJournal({ date: p.openedAt, type: 'ACHAT', symbol: p.symbol, name: p.name, qty: p.qty, price: p.entryPrice, currency: p.currency, amountEUR: p.investedEUR, reason: `Portefeuille de départ (EUR/USD ${p.entryRate.toFixed(4)} du ${S.entryFx.date || 'n/d'})` });
  }
  await setCash(0);
  await setSetting('initialized', true);
}

/** Si le taux du 21/12 n'était pas encore publié (BCE ≈ 16 h), on réessaie et on recalcule les quantités. */
async function refreshEntryFx(silent = false) {
  const fx = await getEntryFx();
  if (fx.provisional && silent) return;
  S.entryFx = fx;
  await setSetting('entryFx', fx);
  await applyEntryRate(fx.rates.USD, fx.provisional ? 'provisoire' : `BCE ${fx.date}`);
  if (!silent) toast(`Taux EUR/USD du ${fx.date || '—'} : ${fx.rates.USD}`, fx.provisional ? 'warn' : 'ok');
}

async function applyEntryRate(usdPerEur, label) {
  let n = 0;
  for (const p of S.positions) {
    if (!p.fxAuto || p.currency !== 'USD' || p.status === 'closed') continue;
    p.entryRate = usdPerEur;
    p.qty = computeQty(p.investedEUR, p.entryPrice, 'USD', { USD: usdPerEur });
    await savePosition(p); n++;
  }
  if (n) await addJournal({ date: new Date().toISOString(), type: 'AJUSTEMENT', symbol: '—', name: 'Taux d’entrée', reason: `Quantités recalculées avec EUR/USD ${usdPerEur} (${label})` });
  syncBackend(); scheduleRender();
}

// ======================= Serveur (Cloudflare Worker) =======================
function backendBase() { return (S.settings.backendUrl || '').trim().replace(/\/$/, ''); }
async function api(path, opts = {}) {
  const r = await fetch(`${backendBase()}/api${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', 'X-Sync-Id': S.settings.syncId, 'X-Sync-Secret': S.settings.syncSecret, ...(opts.headers || {}) },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
async function detectBackend() {
  try {
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 5000);
    const r = await fetch(`${backendBase()}/api/health`, { signal: ctl.signal }); clearTimeout(to);
    const j = r.ok ? await r.json() : null;
    S.backend = { ...S.backend, ok: !!j?.ok, vapidPublicKey: j?.vapidPublicKey || null, finnhub: !!j?.finnhub, kv: !!j?.kv };
  } catch { S.backend = { ...S.backend, ok: false }; }
  return S.backend.ok;
}
let syncTimer;
function syncBackend(extra = {}) {
  if (!S.backend.ok || !S.backend.kv) return Promise.resolve();
  clearTimeout(syncTimer);
  return new Promise((resolve) => {
    syncTimer = setTimeout(async () => {
      try {
        const r = await api('/sync', { method: 'POST', body: JSON.stringify({ positions: S.positions, cashEUR: S.cashEUR, fxEntry: S.entryFx?.rates?.USD, notify: S.settings.notifyOn !== false, ...extra }) });
        S.backend.push = r.push;
      } catch (e) { console.warn('sync', e); }
      resolve();
    }, extra.subscription !== undefined ? 0 : 800);
  });
}
async function pullBackendState() {
  try {
    const st = await api('/state');
    S.backend.push = st.push;
    for (const r of st.reports || []) if (!S.reports.find((x) => x.id === r.id)) { S.reports.push({ ...r, source: 'serveur' }); await db.put('reports', { ...r, source: 'serveur' }); }
    const known = new Set(S.alertsLog.map((a) => a.key));
    const fresh = (st.alerts || []).filter((a) => !known.has(a.key));
    if (fresh.length) { S.alertsLog = [...fresh.map((a) => ({ ...a, via: 'serveur' })), ...S.alertsLog].sort((a, b) => (b.at > a.at ? 1 : -1)).slice(0, 100); await setSetting('alertsLog', S.alertsLog); }
    scheduleRender();
  } catch { /* hors ligne */ }
}

// ======================= Cours & règles =======================
function onQuote(e) {
  const q = e.detail;
  const pts = (S.ticks[q.symbol] ||= []);
  const last = pts[pts.length - 1];
  if (!last || q.receivedAt - last.t > 60_000) { pts.push({ t: q.receivedAt, p: q.price }); if (pts.length > 600) pts.splice(0, pts.length - 600); }
  else last.p = q.price;
  checkRules(q.symbol);
  scheduleRender();
}

async function checkRules(symbol) {
  const now = new Date();
  for (const p of openPositions().filter((x) => x.symbol === symbol)) {
    const alerts = evaluateRules(p, md.quotes[symbol], S.sentLocal, now);
    for (const a of alerts) {
      S.sentLocal[a.key] = true;
      const entry = { ...a, at: now.toISOString(), price: md.quotes[symbol]?.price, via: 'appli' };
      S.alertsLog = [entry, ...S.alertsLog].slice(0, 100);
      if (S.settings.soundOn !== false) N.playSound(a.action === 'sell' ? 'sell' : 'alert');
      const btn = a.action ? ` <a class="toast-link" href="${a.url.replace('./', '')}">${a.action === 'sell' ? 'Vendre (simulé)' : 'Encaisser ½'}</a>` : '';
      toast(`<strong>${esc(a.title)}</strong><br>${esc(a.body)}${btn}`, a.action === 'sell' ? 'bad' : 'warn', 12000);
      // Sans push serveur, on passe par une notification locale (appli ouverte)
      if (!(S.backend.ok && S.backend.push) && S.settings.notifyOn !== false) N.localNotify(a);
    }
    if (alerts.length) { S.sentLocal = pruneSent(S.sentLocal, now); await setSetting('sentLocal', S.sentLocal); await setSetting('alertsLog', S.alertsLog); }
  }
}

async function persistTicks() {
  for (const [symbol, points] of Object.entries(S.ticks)) await db.put('ticks', { symbol, points: points.slice(-600) });
}

async function loadHistories() {
  const today = new Date().toISOString().slice(0, 10);
  for (const p of openPositions()) {
    const h = S.history[p.symbol];
    if (h && h.fetched === today && h.series?.length) continue;
    const series = await md.history(p.symbol).catch(() => []);
    if (series.length) { S.history[p.symbol] = { symbol: p.symbol, fetched: today, series }; await db.put('history', S.history[p.symbol]); scheduleRender(); }
  }
}

function sparkValues(p) {
  const today = marketStatus(p.symbol).localDate;
  const closes = (S.history[p.symbol]?.series || []).filter((x) => x.d < today).slice(-22).map((x) => x.c);
  const ticks = (S.ticks[p.symbol] || []).filter((t) => Date.now() - t.t < 86400_000).map((t) => t.p);
  if (closes.length) return [...closes, ...(ticks.length ? ticks.slice(-30) : [md.quotes[p.symbol]?.price])];
  return ticks.slice(-120);
}

// ======================= Rendu =======================
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; if (currentView() === 'portfolio') renderPortfolio(); renderHeader(); });
}
const currentView = () => (location.hash.replace(/^#\/?/, '').split('/')[0] || 'portfolio');

function renderHeader() {
  const us = marketStatus('US');
  const src = md.wsState === 'live' ? 'Temps réel' : md.settings.finnhubKey || md.settings.twelveKey || md.settings.alphaKey || S.backend.ok ? 'Différé' : 'Aucune source';
  $('#market-pill').innerHTML = `<span class="dot ${us.open ? 'on' : ''}"></span>Wall Street · ${esc(us.label)}`;
  $('#live-pill').textContent = src;
  $('#live-pill').className = `pill ${md.wsState === 'live' ? 'live' : ''}`;
}

function route() {
  const [view, a, b] = location.hash.replace(/^#\/?/, '').split('/');
  document.querySelectorAll('nav.tabs a').forEach((el) => el.classList.toggle('active', el.dataset.view === (['sell', 'pos', 'add'].includes(view) ? 'portfolio' : view || 'portfolio')));
  if (view === 'journal') return renderJournal();
  if (view === 'reports') return renderReports();
  if (view === 'settings') return renderSettings();
  renderPortfolio();
  if (view === 'sell' && a) openSell(a, b);
  if (view === 'pos' && a) openEdit(a);
  if (view === 'add') openAdd();
}
const backHome = () => { if (location.hash !== '#/' && location.hash !== '') history.replaceState(null, '', '#/'); };

function renderPortfolio() {
  const rates = md.rates;
  const hasUSD = rates.USD > 0;
  const totals = portfolioTotals(S.positions, md.quotes, rates, S.cashEUR);
  const usd = hasUSD ? rates.USD : null;
  const open = openPositions();
  const closed = S.positions.filter((p) => p.status === 'closed');
  const main = $('#view');
  main.innerHTML = `
    <section class="hero card">
      <div class="label">Valeur du portefeuille fictif</div>
      <div class="big">${hasUSD ? eur(totals.totalEUR) : '<span class="muted">Chargement…</span>'}</div>
      <div class="hero-row">
        <span class="chip ${cls(totals.pnlTotalEUR)}">${signedEur(totals.pnlTotalEUR)} · ${pctf(totals.pnlTotalPct)}</span>
        <span class="muted small">depuis le 21/12/2026 (capital ${eur(totals.initialEUR)})</span>
      </div>
      <div class="grid3">
        <div><div class="label">Lignes</div><div>${eur(totals.positionsValueEUR)}</div></div>
        <div><div class="label">Latent</div><div class="${cls(totals.pnlOpenEUR)}">${signedEur(totals.pnlOpenEUR)}</div></div>
        <div><div class="label">Liquidités</div><div>${eur(totals.cashEUR)}</div></div>
      </div>
      <div class="fx small muted">EUR/USD <strong>${usd ? fx4(usd) : '—'}</strong> · 1 $ = ${usd ? fx4(1 / usd) : '—'} € · ${esc(md.ratesInfo.source)}</div>
    </section>
    ${!md.settings.finnhubKey && !md.settings.twelveKey && !md.settings.alphaKey && !S.backend.ok ? `<a class="card notice" href="#/settings">⚙️ Ajoutez une clé API Finnhub dans les Réglages pour obtenir les cours en temps réel.</a>` : ''}
    <div class="section-title"><h2>Lignes</h2><a class="btn small" href="#/add">＋ Ajouter</a></div>
    ${open.map(positionCard).join('') || '<p class="muted center">Aucune ligne ouverte.</p>'}
    ${closed.length ? `<details class="card closed"><summary>Lignes soldées (${closed.length})</summary>${closed.map((p) => `<div class="row"><span>${esc(p.name)} <span class="muted">${esc(p.symbol)}</span></span><span class="${cls(p.realizedEUR)}">${signedEur(p.realizedEUR || 0)}</span></div>`).join('')}</details>` : ''}
    <p class="disclaimer">Simulation pédagogique : aucun ordre réel n'est transmis à un courtier. Cours fournis à titre indicatif.</p>`;
}

function positionCard(p) {
  const q = md.quotes[p.symbol];
  const v = valuePosition(p, q, md.rates);
  const st = marketStatus(p.symbol);
  const r = { ...DEFAULT_RULES, ...(p.rules || {}) };
  const slPrice = p.entryPrice * (1 + r.stopLossPct / 100), tpPrice = p.entryPrice * (1 + r.takeProfitPct / 100);
  const err = !q && md.errors[p.symbol] ? `<div class="err small">${esc(md.errors[p.symbol])}</div>` : '';
  const near = v.priceChangePct <= r.stopLossPct ? 'alert-sl' : v.priceChangePct >= r.takeProfitPct && !p.takeProfitTaken ? 'alert-tp' : '';
  return `<article class="card pos ${near}" data-id="${esc(p.id)}">
    <div class="pos-head">
      <div><div class="pos-name">${esc(p.name)}</div><div class="muted small">${esc(p.symbol)} · ${esc(p.exchangeLabel || parseSymbol(p.symbol).exchange.name)} · <span class="dot ${st.open ? 'on' : ''}"></span>${esc(st.open ? 'Ouvert' : 'Fermé')}</div></div>
      <div class="right"><div class="price">${q ? money(q.price, p.currency) : '—'}</div><div class="small ${cls(v.dayChangePct)}">${v.dayChangePct == null ? '' : `${pctf(v.dayChangePct)} séance`}</div></div>
    </div>
    <div class="pos-mid">${sparkline(sparkValues(p), { ref: p.entryPrice, w: 160, h: 40 })}
      <div class="right"><div class="val">${eur(v.valueEUR)}</div><div class="${cls(v.pnlEUR)} small strong">${signedEur(v.pnlEUR)} · ${pctf(v.pnlPct)}</div></div>
    </div>
    <div class="pos-meta small muted">${qtyf(p.qty)} titres · entrée ${money(p.entryPrice, p.currency)} · investi ${eur(p.investedEUR)}${q?.source ? ` · ${esc(q.source)}` : ''}</div>
    ${err}
    <div class="rules small">
      <span class="rule ${r.stopLossOn ? '' : 'off'}" title="Stop-loss">⛔ ${r.stopLossPct} % (${money(slPrice, p.currency)})</span>
      <span class="rule ${r.takeProfitOn && !p.takeProfitTaken ? '' : 'off'}" title="Prise de bénéfice">🎯 +${r.takeProfitPct} % (${money(tpPrice, p.currency)})</span>
      <span class="rule ${r.moveOn ? '' : 'off'}" title="Mouvement brutal">⚡ ±${r.movePct} %</span>
    </div>
    <div class="actions">
      <a class="btn small danger" href="#/sell/${esc(p.id)}/all">Vendre</a>
      <a class="btn small" href="#/sell/${esc(p.id)}/half">Vendre ½</a>
      <a class="btn small ghost" href="#/pos/${esc(p.id)}">Règles & prix</a>
    </div>
  </article>`;
}

// ======================= Vente simulée =======================
function openSell(id, mode = 'all') {
  const p = S.positions.find((x) => x.id === id);
  if (!p || p.status === 'closed') { toast('Ligne introuvable ou déjà soldée', 'warn'); return backHome(); }
  const q = md.quotes[p.symbol];
  const fraction = mode === 'half' ? 50 : 100;
  const reason = mode === 'stop' ? `Stop-loss ${p.rules?.stopLossPct ?? -15} % atteint` : mode === 'half' ? (p.takeProfitTaken ? 'Vente partielle' : `Prise de bénéfice : encaisser la moitié`) : 'Vente manuelle';
  modal({
    title: `Vente simulée — ${p.symbol}`,
    submit: 'Confirmer la vente simulée', danger: true,
    html: `<p class="notice-sim">Simulation : aucun ordre réel ne sera passé.</p>
      <label>Part à vendre (%)<input name="pct" inputmode="decimal" value="${fraction}" required></label>
      <label>Prix de vente (${esc(p.currency)})<input name="price" inputmode="decimal" value="${q ? q.price : ''}" required></label>
      <label>Raison<input name="reason" value="${esc(reason)}"></label>
      <p class="small muted" id="sell-est"></p>`,
    onOpen(form) {
      const est = () => {
        const f = parseNum(form.pct.value) / 100, price = parseNum(form.price.value);
        if (!(f > 0) || !(price > 0) || !(md.rates.USD > 0)) { $('#sell-est').textContent = ''; return; }
        const s = simulateSale(p, f, price, md.rates, '');
        $('#sell-est').innerHTML = `${qtyf(s.journal.qty)} titres → <strong>${eur(s.proceedsEUR)}</strong> · résultat <span class="${cls(s.journal.pnlEUR)}">${signedEur(s.journal.pnlEUR)}</span>`;
      };
      form.addEventListener('input', est); est();
    },
    async onSubmit(fd) {
      const f = parseNum(fd.get('pct')) / 100, price = parseNum(fd.get('price'));
      if (!(f > 0 && f <= 1) || !(price > 0)) { toast('Valeurs invalides', 'bad'); return false; }
      const s = simulateSale(p, f, price, md.rates, fd.get('reason'));
      if (mode === 'half' || /bénéfice/i.test(fd.get('reason'))) s.position.takeProfitTaken = true;
      await savePosition(s.position);
      await setCash(S.cashEUR + s.proceedsEUR);
      await addJournal(s.journal);
      md.setSymbols(openPositions().map((x) => x.symbol));
      syncBackend();
      toast(`Vente simulée : ${eur(s.proceedsEUR)} crédités en liquidités fictives`, 'ok');
      backHome(); renderPortfolio();
    },
  });
  // fermeture sans validation → retour à l'accueil
  $('#modal').querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', backHome));
}

// ======================= Édition d'une ligne =======================
function openEdit(id) {
  const p = S.positions.find((x) => x.id === id);
  if (!p) return backHome();
  const r = { ...DEFAULT_RULES, ...(p.rules || {}) };
  const chk = (n, on) => `<input type="checkbox" name="${n}" ${on ? 'checked' : ''}>`;
  modal({
    title: `${p.name} (${p.symbol})`, submit: 'Enregistrer',
    html: `<label>Nom<input name="name" value="${esc(p.name)}"></label>
      <label>Prix d'entrée (${esc(p.currency)})<input name="entry" inputmode="decimal" value="${p.entryPrice}"></label>
      <p class="small muted">Modifier le prix d'entrée recalcule la quantité fictive (montant investi ${eur(p.investedEUR)} au taux d'entrée ${p.entryRate ? p.entryRate.toFixed(4) : '1'}).</p>
      <fieldset><legend>Règles automatiques</legend>
        <label class="inline">${chk('slOn', r.stopLossOn)} Stop-loss à <input name="sl" class="num" inputmode="decimal" value="${r.stopLossPct}"> %</label>
        <label class="inline">${chk('tpOn', r.takeProfitOn)} Prise de bénéfice à +<input name="tp" class="num" inputmode="decimal" value="${r.takeProfitPct}"> %</label>
        <label class="inline">${chk('mvOn', r.moveOn)} Mouvement brutal ±<input name="mv" class="num" inputmode="decimal" value="${r.movePct}"> % sur la séance</label>
        ${p.takeProfitTaken ? `<label class="inline"><input type="checkbox" name="tpReset"> Réarmer la prise de bénéfice (déjà encaissée)</label>` : ''}
      </fieldset>
      <button type="button" class="btn ghost danger-text" id="del-line">Supprimer cette ligne (sans vente)</button>`,
    onOpen(form) {
      form.querySelector('#del-line').addEventListener('click', async () => {
        if (!confirm(`Supprimer ${p.symbol} du portefeuille fictif ? Le journal est conservé.`)) return;
        await db.del('positions', p.id);
        S.positions = S.positions.filter((x) => x.id !== p.id);
        if (p.fundedByCash) await setCash(S.cashEUR + p.investedEUR);
        await addJournal({ date: new Date().toISOString(), type: 'SUPPRESSION', symbol: p.symbol, name: p.name, reason: 'Ligne retirée (aucune vente)' });
        md.setSymbols(openPositions().map((x) => x.symbol)); syncBackend();
        $('#modal [data-close]').click(); backHome(); renderPortfolio();
      });
    },
    async onSubmit(fd) {
      const entry = parseNum(fd.get('entry'));
      const sl = -Math.abs(parseNum(fd.get('sl'))), tp = Math.abs(parseNum(fd.get('tp'))), mv = Math.abs(parseNum(fd.get('mv')));
      if (!(entry > 0) || ![sl, tp, mv].every(Number.isFinite)) { toast('Valeurs invalides', 'bad'); return false; }
      const next = { ...p, name: fd.get('name') || p.name, rules: { stopLossPct: sl, stopLossOn: !!fd.get('slOn'), takeProfitPct: tp, takeProfitOn: !!fd.get('tpOn'), movePct: mv, moveOn: !!fd.get('mvOn') } };
      if (fd.get('tpReset')) next.takeProfitTaken = false;
      if (entry !== p.entryPrice) {
        next.entryPrice = entry;
        next.qty = computeQty(p.investedEUR, entry, p.currency, { [p.currency === 'GBX' ? 'GBP' : p.currency]: p.currency === 'GBX' ? p.entryRate / 100 : p.entryRate });
        await addJournal({ date: new Date().toISOString(), type: 'AJUSTEMENT', symbol: p.symbol, name: p.name, price: entry, currency: p.currency, qty: next.qty, reason: `Prix d'entrée modifié (${p.entryPrice} → ${entry})` });
      }
      await savePosition(next); syncBackend();
      toast('Ligne mise à jour', 'ok'); backHome(); renderPortfolio();
    },
  });
  $('#modal').querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', backHome));
}

// ======================= Ajout d'une ligne fictive =======================
function openAdd() {
  const options = Object.entries(EXCHANGES).map(([k, e]) => `<option value="${k}">${esc(e.name)}${k === 'US' ? '' : ` (.${k})`}</option>`).join('');
  modal({
    title: 'Nouvelle ligne fictive', submit: 'Ajouter (achat simulé)',
    html: `<label>Ticker<input name="symbol" placeholder="ex. AAPL, AIR.PA, SAP.DE, 7203.T" autocapitalize="characters" required></label>
      <label>Place<select name="ex">${options}</select></label>
      <label>Nom<input name="name" placeholder="ex. Airbus"></label>
      <label>Montant fictif (€)<input name="amount" inputmode="decimal" value="50" required></label>
      <label>Prix d'entrée <span id="cur-lbl"></span><div class="with-btn"><input name="entry" inputmode="decimal" required><button type="button" class="btn small" id="fetch-px">Cours actuel</button></div></label>
      <label class="inline"><input type="checkbox" name="useCash" ${S.cashEUR > 0 ? 'checked' : ''}> Financer avec les liquidités fictives (${eur(S.cashEUR)})</label>
      <p class="small muted">Tickers du monde entier : suffixe de place à la Yahoo (.PA Paris, .DE Xetra, .L Londres, .T Tokyo, .HK, .TO…). Hors US, les cours viennent de Twelve Data / Alpha Vantage ou du serveur.</p>`,
    onOpen(form) {
      const sync = () => {
        const s = form.symbol.value.trim().toUpperCase();
        const ps = parseSymbol(s);
        if (s.includes('.')) form.ex.value = ps.key;
        $('#cur-lbl').textContent = `(${EXCHANGES[form.ex.value].currency})`;
      };
      form.symbol.addEventListener('input', sync); form.ex.addEventListener('change', sync); sync();
      form.querySelector('#fetch-px').addEventListener('click', async () => {
        const sym = fullSymbol(form.symbol.value, form.ex.value);
        if (!sym) return;
        const q = (await md.restQuote(sym)) || (await md.backendQuotes([sym]), md.quotes[sym]);
        if (q?.price) { form.entry.value = q.price; toast(`${sym} : ${q.price}`, 'ok'); } else toast(`Cours introuvable pour ${sym}`, 'warn');
      });
    },
    async onSubmit(fd) {
      const symbol = fullSymbol(fd.get('symbol'), fd.get('ex'));
      const amount = parseNum(fd.get('amount')), entry = parseNum(fd.get('entry'));
      if (!symbol || !(amount > 0) || !(entry > 0)) { toast('Valeurs invalides', 'bad'); return false; }
      const ex = parseSymbol(symbol);
      const currency = ex.exchange.currency;
      const rate = rateFor(currency, md.rates);
      if (!(rate > 0)) { toast('Taux de change indisponible, réessayez', 'bad'); return false; }
      const useCash = !!fd.get('useCash') && S.cashEUR >= amount - 0.005;
      const p = {
        id: uid(), symbol, name: fd.get('name') || symbol, exchangeLabel: ex.exchange.name, currency,
        investedEUR: amount, initialInvestedEUR: useCash ? 0 : amount, fundedByCash: useCash, entryPrice: entry, entryRate: rate,
        qty: computeQty(amount, entry, currency, md.rates), openedAt: new Date().toISOString(), status: 'open', rules: { ...DEFAULT_RULES },
      };
      await savePosition(p);
      if (useCash) await setCash(S.cashEUR - amount);
      await addJournal({ date: p.openedAt, type: 'ACHAT', symbol, name: p.name, qty: p.qty, price: entry, currency, amountEUR: amount, reason: useCash ? 'Achat simulé (liquidités fictives)' : 'Achat simulé (apport fictif)' });
      md.setSymbols(openPositions().map((x) => x.symbol)); syncBackend(); loadHistories();
      toast(`${symbol} ajouté (simulation)`, 'ok'); backHome(); renderPortfolio();
    },
  });
  $('#modal').querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', backHome));
}
function fullSymbol(raw, exKey) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return '';
  if (s.includes('.') || s.startsWith('^') || exKey === 'US') return s;
  return `${s}.${exKey}`;
}

// ======================= Journal =======================
function renderJournal() {
  const ops = [...S.journal].sort((a, b) => (b.date > a.date ? 1 : -1));
  const realized = S.journal.filter((j) => j.type === 'VENTE').reduce((s, j) => s + (j.pnlEUR || 0), 0);
  $('#view').innerHTML = `
    <div class="section-title"><h2>Journal des opérations simulées</h2></div>
    <div class="card row"><span>Résultat réalisé</span><strong class="${cls(realized)}">${signedEur(realized)}</strong></div>
    <div class="list">${ops.map((j) => `<div class="card op ${j.type.toLowerCase()}">
      <div class="row"><span class="tag ${j.type.toLowerCase()}">${esc(j.type)}</span><span class="muted small">${dateFr(j.date)}</span></div>
      <div class="row"><strong>${esc(j.name || '')} <span class="muted">${esc(j.symbol)}</span></strong>${j.amountEUR != null ? `<span>${eur(j.amountEUR)}</span>` : ''}</div>
      ${j.qty != null ? `<div class="small muted">${qtyf(j.qty)} × ${money(j.price, j.currency)}${j.pnlEUR != null ? ` · résultat <span class="${cls(j.pnlEUR)}">${signedEur(j.pnlEUR)}</span>` : ''}</div>` : ''}
      ${j.reason ? `<div class="small">${esc(j.reason)}</div>` : ''}</div>`).join('') || '<p class="muted center">Aucune opération.</p>'}</div>
    <div class="section-title"><h2>Alertes reçues</h2></div>
    <div class="list">${S.alertsLog.map((a) => `<div class="card op"><div class="row"><strong>${esc(a.title)}</strong><span class="muted small">${dateFr(a.at)}</span></div><div class="small">${esc(a.body)}</div><div class="small muted">via ${esc(a.via || 'serveur')}</div></div>`).join('') || '<p class="muted center">Aucune alerte pour l’instant.</p>'}</div>`;
}

// ======================= Bilans hebdomadaires =======================
function mondayOf(d = new Date()) {
  const x = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  return x.toISOString().slice(0, 10);
}
let reportBusy = false;
async function maybeWeeklyReport() {
  if (reportBusy) return;
  const now = new Date();
  if (now.toISOString().slice(0, 10) <= PORTFOLIO_OPENED) return; // premier bilan le lundi suivant l'ouverture
  const monday = mondayOf(now);
  if (S.reports.some((r) => r.id >= monday)) return;
  reportBusy = true;
  try {
    const r = await generateReport();
    if (S.settings.soundOn !== false) N.playSound('report');
    toast(`<strong>📊 Bilan hebdomadaire</strong><br>${esc(reportSummary(r))}`, 'info', 10000);
  } catch (e) { console.warn('bilan', e); } finally { reportBusy = false; }
}
async function generateReport() {
  let r;
  if (S.backend.ok && S.backend.kv) {
    await syncBackend();
    r = { ...(await api('/report/run', { method: 'POST' })), source: 'serveur' };
  } else {
    const now = new Date();
    const open = openPositions();
    const histories = {};
    for (const p of open) histories[p.symbol] = await md.history(p.symbol).catch(() => []);
    const spx = await md.history('SPY').catch(() => []), cac = await md.history('CAC.PA').catch(() => []);
    const start = new Date(now - 8 * 864e5).toISOString().slice(0, 10), end = new Date(now - 864e5).toISOString().slice(0, 10);
    const [fs, fe] = await Promise.all([fetchRates(start).catch(() => null), fetchRates(end).catch(() => null)]);
    r = computeWeeklyReport({ positions: open, histories, bench: { spx, cac }, fxStart: (fs || fe)?.rates || md.rates, fxEnd: (fe || fs)?.rates || md.rates, cashEUR: S.cashEUR, now });
    r.source = 'appli'; r.benchNote = 'Indices approchés par les ETF SPY et CAC (Lyxor CAC 40)';
  }
  S.reports = [r, ...S.reports.filter((x) => x.id !== r.id)];
  await db.put('reports', r);
  if (currentView() === 'reports') renderReports();
  return r;
}
function renderReports() {
  const list = [...S.reports].sort((a, b) => (b.id > a.id ? 1 : -1));
  $('#view').innerHTML = `
    <div class="section-title"><h2>Bilans hebdomadaires</h2><button class="btn small" id="gen">Générer maintenant</button></div>
    <p class="small muted">Généré automatiquement chaque lundi (par le serveur à 8 h, sinon à l’ouverture de l’appli) : semaine écoulée, comparée au S&P 500 et au CAC 40.</p>
    ${list.map((r) => `<div class="card report">
      <div class="row"><strong>Semaine du ${dateFr(r.period.start + 'T12:00:00', false)} au ${dateFr(r.period.end + 'T12:00:00', false)}</strong><span class="muted small">${esc(r.source || '')}</span></div>
      <div class="grid3">
        <div><div class="label">Portefeuille</div><div class="${cls(r.portfolio.pct)} big2">${fmtPct(r.portfolio.pct)}</div></div>
        <div><div class="label">S&P 500</div><div class="${cls(r.spx)} big2">${fmtPct(r.spx)}</div></div>
        <div><div class="label">CAC 40</div><div class="${cls(r.cac)} big2">${fmtPct(r.cac)}</div></div>
      </div>
      <div class="small">Écart : <span class="${cls(r.vsSpx)}">${fmtPct(r.vsSpx)}</span> vs S&P 500 · <span class="${cls(r.vsCac)}">${fmtPct(r.vsCac)}</span> vs CAC 40</div>
      <div class="small muted">${(r.lines || []).map((l) => `${esc(l.symbol)} ${fmtPct(l.pct)}`).join(' · ')}</div>
      ${r.benchNote ? `<div class="small muted">${esc(r.benchNote)}</div>` : ''}
    </div>`).join('') || '<p class="muted center">Aucun bilan pour le moment — le premier arrivera lundi prochain.</p>'}`;
  $('#gen').addEventListener('click', async (e) => {
    e.target.disabled = true; e.target.textContent = 'Calcul…';
    try { const r = await generateReport(); toast(esc(reportSummary(r)), 'ok'); } catch (err) { toast(`Bilan impossible : ${esc(err.message)}`, 'bad'); }
    renderReports();
  });
}

// ======================= Réglages =======================
function renderSettings() {
  const st = S.settings;
  const perm = N.permission();
  const iosHint = N.isIOS() && !N.isStandalone();
  const fx = S.entryFx || {};
  const keyField = (name, label, help) => `<label>${label}<div class="with-btn"><input type="password" name="${name}" value="${esc(st[name] || '')}" autocomplete="off" spellcheck="false"><button type="button" class="btn small ghost" data-show="${name}">👁</button></div><span class="small muted">${help}</span></label>`;
  $('#view').innerHTML = `
    <div class="section-title"><h2>Réglages</h2></div>
    <form class="card" id="keys">
      <h3>Clés API (stockées uniquement sur cet appareil)</h3>
      ${keyField('finnhubKey', 'Finnhub — prioritaire (temps réel US)', 'finnhub.io → « Get free API key »')}
      ${keyField('twelveKey', 'Twelve Data — secours (monde)', 'twelvedata.com → compte gratuit → API Keys')}
      ${keyField('alphaKey', 'Alpha Vantage — secours (25 req./jour)', 'alphavantage.co → « Get free API key »')}
      <button class="btn primary" type="submit">Enregistrer les clés</button>
    </form>

    <form class="card" id="server">
      <h3>Serveur de surveillance</h3>
      <p class="small">Statut : ${S.backend.ok ? `<span class="up">connecté</span>${S.backend.kv ? '' : ' (KV manquant)'}${S.backend.vapidPublicKey ? '' : ' · clés VAPID manquantes'}${S.backend.finnhub ? ' · Finnhub serveur ✓' : ' · Finnhub serveur ✗ (Yahoo en secours)'}` : '<span class="down">non joint</span> — les alertes ne fonctionnent que lorsque l’appli est ouverte.'}</p>
      <label>URL du Worker (vide = même adresse que l’appli)<input name="backendUrl" value="${esc(st.backendUrl || '')}" placeholder="https://tradingia.xxx.workers.dev" inputmode="url"></label>
      <button class="btn" type="submit">Tester & enregistrer</button>
    </form>

    <div class="card">
      <h3>Notifications</h3>
      ${iosHint ? '<p class="notice-sim small">Sur iPhone, ajoutez d’abord l’appli à l’écran d’accueil (Partager → « Sur l’écran d’accueil »), puis ouvrez-la depuis l’icône pour activer les notifications.</p>' : ''}
      <p class="small">Autorisation : <strong>${{ granted: 'accordée', denied: 'refusée', default: 'non demandée', unsupported: 'non prise en charge' }[perm]}</strong> · Push serveur : <strong>${S.backend.push ? 'actif' : 'inactif'}</strong></p>
      <div class="actions wrap">
        <button class="btn primary" id="enable-push">Activer les notifications</button>
        <button class="btn" id="test-push">Tester</button>
      </div>
      <label class="inline"><input type="checkbox" id="sound" ${st.soundOn !== false ? 'checked' : ''}> Son à chaque alerte (appli ouverte)</label>
      <label class="inline"><input type="checkbox" id="notifyOn" ${st.notifyOn !== false ? 'checked' : ''}> Recevoir les alertes</label>
    </div>

    <form class="card" id="fx">
      <h3>Taux d’entrée du 21/12/2026</h3>
      <p class="small">EUR/USD utilisé pour les quantités : <strong>${fx.rates?.USD ?? '—'}</strong> (${esc(fx.source || '—')}${fx.date ? `, cours du ${fx.date}` : ''})${fx.provisional ? ' — <span class="warn-text">provisoire</span>' : ''}</p>
      <label>EUR/USD (modifiable)<input name="usd" inputmode="decimal" value="${fx.rates?.USD ?? ''}"></label>
      <div class="actions wrap"><button class="btn" type="submit">Appliquer et recalculer</button><button class="btn ghost" type="button" id="refetch-fx">Récupérer via l’API</button></div>
    </form>

    <div class="card">
      <h3>Données</h3>
      <div class="actions wrap">
        <button class="btn" id="export">Exporter (JSON)</button>
        <label class="btn">Importer<input type="file" id="import" accept="application/json,.json" hidden></label>
        <button class="btn ghost danger-text" id="reset">Réinitialiser</button>
      </div>
      <p class="small muted">Identifiant de synchronisation : ${esc(st.syncId)}</p>
    </div>
    <p class="disclaimer">TradingIA est une simulation : aucune connexion à un courtier, aucun ordre réel. Rien ici ne constitue un conseil en investissement.</p>`;

  document.querySelectorAll('[data-show]').forEach((b) => b.addEventListener('click', () => { const i = $(`input[name="${b.dataset.show}"]`); i.type = i.type === 'password' ? 'text' : 'password'; }));
  $('#keys').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    for (const k of ['finnhubKey', 'twelveKey', 'alphaKey']) { S.settings[k] = String(fd.get(k) || '').trim(); await setSetting(k, S.settings[k]); }
    md.configure(mdSettings()); md.refreshQuotes(md.symbols, true); md.refreshRates(); loadHistories();
    toast('Clés enregistrées sur cet appareil', 'ok');
  });
  $('#server').addEventListener('submit', async (e) => {
    e.preventDefault();
    S.settings.backendUrl = String(new FormData(e.target).get('backendUrl') || '').trim();
    await setSetting('backendUrl', S.settings.backendUrl);
    const ok = await detectBackend();
    md.configure(mdSettings());
    if (ok) { await syncBackend(); await pullBackendState(); }
    toast(ok ? 'Serveur joint ✓' : 'Serveur injoignable', ok ? 'ok' : 'bad');
    renderSettings();
  });
  $('#enable-push').addEventListener('click', enableNotifications);
  $('#test-push').addEventListener('click', testNotification);
  $('#sound').addEventListener('change', async (e) => { S.settings.soundOn = e.target.checked; await setSetting('soundOn', e.target.checked); if (e.target.checked) { N.unlockAudio(); N.playSound(); } });
  $('#notifyOn').addEventListener('change', async (e) => { S.settings.notifyOn = e.target.checked; await setSetting('notifyOn', e.target.checked); syncBackend(); });
  $('#fx').addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = parseNum(new FormData(e.target).get('usd'));
    if (!(v > 0.5 && v < 3)) return toast('Taux invalide', 'bad');
    S.entryFx = { ...(S.entryFx || {}), rates: { ...(S.entryFx?.rates || {}), EUR: 1, USD: v }, source: 'saisie manuelle', provisional: false };
    await setSetting('entryFx', S.entryFx);
    await applyEntryRate(v, 'saisie manuelle');
    toast('Quantités recalculées', 'ok'); renderSettings();
  });
  $('#refetch-fx').addEventListener('click', async () => { await refreshEntryFx(false); renderSettings(); });
  $('#export').addEventListener('click', async () => {
    const data = await exportAll();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `tradingia-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.appendChild(a); a.click(); a.remove();
    toast('Export prêt (clés API exclues)', 'ok');
  });
  $('#import').addEventListener('change', async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { await importAll(JSON.parse(await f.text())); toast('Import réussi — rechargement…', 'ok'); setTimeout(() => location.reload(), 800); } catch (err) { toast(`Import impossible : ${esc(err.message)}`, 'bad'); }
  });
  $('#reset').addEventListener('click', async () => {
    if (!confirm('Effacer toutes les données locales et repartir du portefeuille de départ ? (Exportez d’abord si besoin.)')) return;
    for (const s of ['positions', 'journal', 'ticks', 'reports', 'history']) await db.clear(s);
    for (const k of ['initialized', 'cashEUR', 'entryFx', 'sentLocal', 'alertsLog']) await db.del('settings', k);
    location.hash = '#/'; location.reload();
  });
}

async function enableNotifications() {
  N.unlockAudio();
  if (N.isIOS() && !N.isStandalone()) return toast('Ajoutez d’abord l’appli à l’écran d’accueil, puis ouvrez-la depuis l’icône.', 'warn', 8000);
  if (!N.pushSupported()) return toast('Notifications non prises en charge par ce navigateur', 'bad');
  const perm = await N.requestPermission(); // doit rester dans le geste utilisateur (iOS)
  if (perm !== 'granted') return toast('Autorisation refusée — modifiable dans Réglages iOS › Notifications', 'bad', 8000);
  if (!S.backend.ok || !S.backend.vapidPublicKey) { toast('Notifications locales actives (appli ouverte). Déployez le serveur pour les recevoir appli fermée.', 'warn', 8000); return renderSettings(); }
  try {
    const subscription = await N.subscribePush(S.backend.vapidPublicKey);
    await syncBackend({ subscription });
    toast('Notifications push activées ✓', 'ok');
  } catch (e) { toast(`Abonnement push impossible : ${esc(e.message)}`, 'bad'); }
  renderSettings();
}
async function testNotification() {
  N.unlockAudio();
  if (S.settings.soundOn !== false) N.playSound();
  if (S.backend.ok && S.backend.push) {
    try { const r = await api('/test-push', { method: 'POST' }); toast(r.sent ? 'Push envoyé — il arrive dans quelques secondes' : `Échec du push (${esc(r.status || r.error || 'inconnu')})`, r.sent ? 'ok' : 'bad'); } catch (e) { toast(esc(e.message), 'bad'); }
  } else if (!(await N.localNotify({ title: '🔔 Test TradingIA', body: 'Notification locale (simulation).', tag: 'test', url: './' }))) {
    toast('Activez d’abord les notifications', 'warn');
  }
}

function onSwMessage(e) {
  const m = e.data || {};
  if (m.type === 'navigate' && m.url) { const h = new URL(m.url).hash; if (h) location.hash = h; }
  if (m.type === 'push' && m.data) {
    if (S.settings.soundOn !== false) N.playSound(m.data.kind === 'report' ? 'report' : /Vendre/.test(m.data.title) ? 'sell' : 'alert');
    toast(`<strong>${esc(m.data.title)}</strong><br>${esc(m.data.body)}`, 'info', 10000);
    if (m.data.kind === 'alert' || m.data.kind === 'report') pullBackendState();
  }
}

// Exposé pour les tests de bout en bout
window.__tradingia = { S, md, generateReport, checkRules, toEUR };
init().catch((e) => { console.error(e); toast(`Erreur au démarrage : ${esc(e.message)}`, 'bad', 15000); });
