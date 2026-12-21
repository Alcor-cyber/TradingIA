// TradingIA — Cloudflare Worker : sert la PWA (Static Assets), surveille les cours (Cron) et envoie les Web Push.
// SIMULATION UNIQUEMENT : ce code ne contient aucune connexion à un courtier et ne passe aucun ordre.
import { evaluateRules, pruneSent } from '../../app/js/shared/rules.js';
import { marketStatus } from '../../app/js/shared/market-hours.js';
import { computeWeeklyReport, reportSummary, reportWindow } from '../../app/js/shared/report.js';
import { getQuotes, getHistory, getRates } from './market.js';
import { sendPush as realSendPush, vapidPublicFromJwk } from './webpush.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,X-Sync-Id,X-Sync-Secret',
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS } });
const err = (msg, status = 400) => json({ error: msg }, status);

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const vapidJwk = (env) => (env.VAPID_PRIVATE_JWK ? JSON.parse(env.VAPID_PRIVATE_JWK) : null);

// ---------- Stockage KV ----------
async function listUsers(env) { return (await env.KV.get('users', 'json')) || []; }
async function getUser(env, id) { return env.KV.get(`user:${id}`, 'json'); }
async function putUser(env, u) {
  await env.KV.put(`user:${u.id}`, JSON.stringify(u));
  const ids = await listUsers(env);
  if (!ids.includes(u.id)) await env.KV.put('users', JSON.stringify([...ids, u.id]));
}

async function auth(req, env) {
  const id = req.headers.get('X-Sync-Id'), secret = req.headers.get('X-Sync-Secret');
  if (!id || !secret || !/^[a-zA-Z0-9-]{8,64}$/.test(id) || secret.length < 16) return { error: err('identifiants de synchronisation manquants', 401) };
  const hash = await sha256(secret);
  const user = await getUser(env, id);
  if (user && user.secretHash !== hash) return { error: err('secret invalide', 403) };
  return { id, hash, user };
}

// ---------- Push ----------
async function notifyUser(env, user, payload, deps = {}) {
  const jwk = vapidJwk(env);
  if (!user.subscription || !jwk || user.notify === false) return { sent: false };
  const send = deps.sendPush || realSendPush;
  const subject = env.VAPID_SUBJECT || user.origin || 'mailto:simulation@tradingia.invalid';
  try {
    const r = await send(user.subscription, payload, { vapidPrivateJwk: jwk, subject });
    if (r.gone) { user.subscription = null; return { sent: false, gone: true }; }
    return { sent: r.ok, status: r.status, text: r.text };
  } catch (e) {
    return { sent: false, error: String(e) };
  }
}

// ---------- Surveillance (Cron chaque minute) ----------
export async function runMonitor(env, now = new Date(), deps = {}) {
  const fetchQuotes = deps.getQuotes || getQuotes;
  const ids = await listUsers(env);
  const report = { users: ids.length, checked: 0, alerts: 0 };
  for (const id of ids) {
    const user = await getUser(env, id);
    if (!user) continue;
    const open = (user.positions || []).filter((p) => p.status !== 'closed' && p.qty > 0 && marketStatus(p.symbol, now).open);
    if (!open.length) continue; // Bourse fermée : aucune requête, aucune alerte
    const quotes = await fetchQuotes(open.map((p) => p.symbol), env);
    report.checked += open.length;
    const alerts = [];
    for (const p of open) alerts.push(...evaluateRules(p, quotes[p.symbol], user.sent || {}, now));
    if (!alerts.length) continue;
    user.sent = pruneSent(user.sent, now);
    for (const a of alerts) {
      user.sent[a.key] = true;
      const q = quotes[a.symbol];
      const entry = { ...a, at: now.toISOString(), price: q?.price, prevClose: q?.prevClose };
      user.alerts = [entry, ...(user.alerts || [])].slice(0, 50);
      await notifyUser(env, user, { title: a.title, body: a.body, tag: a.key, url: a.url, kind: 'alert', alert: entry }, deps);
    }
    report.alerts += alerts.length;
    await putUser(env, user); // écriture KV uniquement quand il se passe quelque chose
  }
  return report;
}

// ---------- Bilan hebdomadaire (Cron du lundi) ----------
export async function buildReport(user, now = new Date(), deps = {}) {
  const hist = deps.getHistory || getHistory;
  const rates = deps.getRates || getRates;
  const w = reportWindow(now);
  const open = (user.positions || []).filter((p) => p.status !== 'closed' && p.qty > 0);
  const histories = {};
  await Promise.all(open.map(async (p) => { try { histories[p.symbol] = await hist(p.symbol); } catch { histories[p.symbol] = []; } }));
  const [spx, cac, fxStart, fxEnd] = await Promise.all([
    hist('^GSPC').catch(() => []), hist('^FCHI').catch(() => []),
    rates(w.start).catch(() => null), rates(w.end).catch(() => null),
  ]);
  const fallback = fxEnd || fxStart || { rates: { EUR: 1, USD: user.fxEntry || 1.1 } };
  return computeWeeklyReport({
    positions: open, histories, bench: { spx, cac },
    fxStart: (fxStart || fallback).rates, fxEnd: (fxEnd || fallback).rates,
    cashEUR: user.cashEUR || 0, now,
  });
}

export async function runWeekly(env, now = new Date(), deps = {}) {
  const ids = await listUsers(env);
  let n = 0;
  for (const id of ids) {
    const user = await getUser(env, id);
    if (!user || !(user.positions || []).length) continue;
    const r = await buildReport(user, now, deps);
    user.reports = [r, ...(user.reports || []).filter((x) => x.id !== r.id)].slice(0, 26);
    await notifyUser(env, user, { title: '📊 Bilan hebdomadaire (simulation)', body: reportSummary(r), tag: `report:${r.id}`, url: './#/reports', kind: 'report' }, deps);
    await putUser(env, user);
    n++;
  }
  return { reports: n };
}

// ---------- API HTTP ----------
async function handleApi(req, env, url) {
  const path = url.pathname.replace(/^\/api/, '');
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

  if (path === '/health') {
    const jwk = vapidJwk(env);
    return json({ ok: true, simulation: true, kv: !!env.KV, finnhub: !!env.FINNHUB_KEY, vapidPublicKey: jwk ? vapidPublicFromJwk(jwk) : null, time: new Date().toISOString() });
  }
  if (path === '/quote') {
    const symbols = (url.searchParams.get('symbols') || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, 25);
    if (!symbols.length) return err('symbols requis');
    return json(await getQuotes(symbols, env));
  }
  if (path === '/history') {
    const s = url.searchParams.get('symbol');
    if (!s) return err('symbol requis');
    try { return json({ symbol: s, series: await getHistory(s.toUpperCase(), url.searchParams.get('range') || '1mo') }); } catch (e) { return err(String(e.message || e), 502); }
  }
  if (path === '/rates') {
    try { return json(await getRates(url.searchParams.get('date') || 'latest')); } catch (e) { return err(String(e.message || e), 502); }
  }

  // --- Routes authentifiées (identifiant + secret générés par l'appli) ---
  if (!env.KV) return err('KV non configuré sur le Worker', 500);
  const a = await auth(req, env);
  if (a.error) return a.error;

  if (path === '/sync' && req.method === 'POST') {
    const body = await req.json().catch(() => null);
    if (!body || !Array.isArray(body.positions)) return err('corps invalide');
    const prev = a.user || { id: a.id, secretHash: a.hash, sent: {}, alerts: [], reports: [] };
    const user = {
      ...prev,
      origin: req.headers.get('Origin') || url.origin,
      positions: body.positions.slice(0, 100).map((p) => ({
        id: String(p.id), symbol: String(p.symbol).toUpperCase(), name: String(p.name || p.symbol).slice(0, 80),
        qty: +p.qty || 0, entryPrice: +p.entryPrice || 0, investedEUR: +p.investedEUR || 0, currency: p.currency || 'USD',
        status: p.status === 'closed' ? 'closed' : 'open', takeProfitTaken: !!p.takeProfitTaken, rules: p.rules || {}, openedAt: p.openedAt || null,
      })),
      cashEUR: +body.cashEUR || 0,
      fxEntry: +body.fxEntry || prev.fxEntry || null,
      notify: body.notify !== false,
      updatedAt: new Date().toISOString(),
    };
    if (body.subscription !== undefined) user.subscription = body.subscription && body.subscription.endpoint ? body.subscription : null;
    await putUser(env, user);
    return json({ ok: true, push: !!user.subscription });
  }
  if (path === '/state') {
    const u = a.user;
    return json({ alerts: u?.alerts || [], reports: u?.reports || [], push: !!u?.subscription, updatedAt: u?.updatedAt || null });
  }
  if (path === '/test-push' && req.method === 'POST') {
    if (!a.user) return err('synchronisez d’abord', 404);
    const r = await notifyUser(env, a.user, { title: '🔔 Test TradingIA', body: 'Les notifications fonctionnent. (Simulation — aucun ordre réel.)', tag: 'test', url: './', kind: 'test' });
    if (r.gone) await putUser(env, a.user);
    return json(r);
  }
  if (path === '/report/run' && req.method === 'POST') {
    if (!a.user) return err('synchronisez d’abord', 404);
    const r = await buildReport(a.user);
    a.user.reports = [r, ...(a.user.reports || []).filter((x) => x.id !== r.id)].slice(0, 26);
    await putUser(env, a.user);
    return json(r);
  }
  if (path === '/sync' && req.method === 'DELETE') {
    await env.KV.delete(`user:${a.id}`);
    await env.KV.put('users', JSON.stringify((await listUsers(env)).filter((x) => x !== a.id)));
    return json({ ok: true });
  }
  return err('route inconnue', 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      try { return await handleApi(req, env, url); } catch (e) { return err(String(e.message || e), 500); }
    }
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return new Response('TradingIA API', { headers: CORS });
  },
  async scheduled(event, env, ctx) {
    if (!env.KV) return;
    if (event.cron === env.WEEKLY_CRON || event.cron === '0 7 * * 1') ctx.waitUntil(runWeekly(env, new Date(event.scheduledTime)));
    else ctx.waitUntil(runMonitor(env, new Date(event.scheduledTime)));
  },
};
