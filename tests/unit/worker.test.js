import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const ece = createRequire(import.meta.url)('http_ece');
import { encryptPayload, generateVapidKeys, vapidAuthorization, b64urlDecode, b64urlEncode, sendPush } from '../../worker/src/webpush.js';
import worker, { runMonitor, runWeekly } from '../../worker/src/index.js';

// Faux navigateur : clés d'abonnement push
function fakeSubscription() {
  const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
  const auth = crypto.randomBytes(16);
  return { ua, auth, sub: { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: b64urlEncode(ua.getPublicKey()), auth: b64urlEncode(auth) } } };
}

test('chiffrement aes128gcm déchiffrable par http_ece (RFC 8291)', async () => {
  const { ua, auth, sub } = fakeSubscription();
  const msg = JSON.stringify({ title: 'Vendre — NVDA', body: 'é à ✓' });
  const body = await encryptPayload(sub, msg);
  const plain = ece.decrypt(Buffer.from(body), { version: 'aes128gcm', privateKey: ua, authSecret: auth.toString('base64url') });
  assert.equal(plain.toString('utf8'), msg);
});

test('JWT VAPID ES256 valide', async () => {
  const { privateJwk, publicKey } = await generateVapidKeys();
  const h = await vapidAuthorization('https://web.push.apple.com/xyz', privateJwk, 'mailto:test@example.org');
  const [, t, k] = h.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, publicKey);
  const [hd, pl, sig] = t.split('.');
  const claims = JSON.parse(Buffer.from(pl, 'base64url'));
  assert.equal(claims.aud, 'https://web.push.apple.com');
  const pub = await crypto.webcrypto.subtle.importKey('raw', b64urlDecode(publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.ok(await crypto.webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64urlDecode(sig), new TextEncoder().encode(`${hd}.${pl}`)));
});

test('sendPush : en-têtes et abonnement expiré', async () => {
  const { privateJwk } = await generateVapidKeys();
  const { sub } = fakeSubscription();
  let seen;
  const r = await sendPush(sub, { title: 'x' }, { vapidPrivateJwk: privateJwk, subject: 'mailto:a@b.c', fetchImpl: async (url, init) => { seen = init; return new Response('', { status: 410 }); } });
  assert.equal(seen.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(seen.headers.TTL, '86400');
  assert.ok(r.gone);
});

// ---- Worker avec KV simulé ----
function fakeEnv(extra = {}) {
  const m = new Map();
  return {
    KV: {
      async get(k, type) { const v = m.get(k); return v == null ? null : type === 'json' ? JSON.parse(v) : v; },
      async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); },
    },
    _m: m, ...extra,
  };
}
const call = (env, path, init = {}) => worker.fetch(new Request(`https://tradingia.test/api${path}`, init), env);
const H = { 'Content-Type': 'application/json', 'X-Sync-Id': 'abcdef12-3456', 'X-Sync-Secret': 'secret-secret-secret-1234' };
const POS = [{ id: 'nvda', symbol: 'NVDA', name: 'Nvidia', qty: 0.88, entryPrice: 136.1, investedEUR: 100, currency: 'USD', rules: { stopLossPct: -15, stopLossOn: true, takeProfitPct: 25, takeProfitOn: true, movePct: 5, moveOn: true } }];

test('API : santé, synchro, authentification', async () => {
  const { privateJwk, publicKey } = await generateVapidKeys();
  const env = fakeEnv({ VAPID_PRIVATE_JWK: JSON.stringify(privateJwk) });
  const h = await (await call(env, '/health')).json();
  assert.equal(h.vapidPublicKey, publicKey);
  assert.equal(h.simulation, true);
  const { sub } = fakeSubscription();
  let r = await call(env, '/sync', { method: 'POST', headers: H, body: JSON.stringify({ positions: POS, cashEUR: 0, subscription: sub }) });
  assert.deepEqual(await r.json(), { ok: true, push: true });
  r = await call(env, '/state', { headers: { ...H, 'X-Sync-Secret': 'mauvais-secret-mauvais-secret' } });
  assert.equal(r.status, 403);
  r = await call(env, '/state', { headers: H });
  assert.equal((await r.json()).push, true);
  assert.equal((await call(env, '/state')).status, 401);
});

test('Cron : alerte stop-loss poussée une seule fois, rien Bourse fermée', async () => {
  const { privateJwk } = await generateVapidKeys();
  const env = fakeEnv({ VAPID_PRIVATE_JWK: JSON.stringify(privateJwk) });
  const { sub } = fakeSubscription();
  await call(env, '/sync', { method: 'POST', headers: H, body: JSON.stringify({ positions: POS, subscription: sub }) });
  const pushes = [];
  const deps = {
    getQuotes: async (syms) => Object.fromEntries(syms.map((s) => [s, { price: 110, prevClose: 118 }])), // −19 % et −6,8 % séance
    sendPush: async (s, payload) => { pushes.push(payload); return { ok: true, status: 201 }; },
  };
  let r = await runMonitor(env, new Date('2026-12-22T16:00:00Z'), deps);
  assert.equal(r.alerts, 2);
  assert.deepEqual(pushes.map((p) => p.alert.type), ['STOP_LOSS', 'MOVE_DOWN']);
  assert.match(pushes[0].title, /Vendre/);
  assert.equal(pushes[0].url, './#/sell/nvda/stop');
  r = await runMonitor(env, new Date('2026-12-22T16:05:00Z'), deps);
  assert.equal(r.alerts, 0, 'pas de doublon le même jour');
  r = await runMonitor(env, new Date('2026-12-25T16:00:00Z'), deps);
  assert.equal(r.checked, 0, 'Noël : aucune requête');
  const st = await (await call(env, '/state', { headers: H })).json();
  assert.equal(st.alerts.length, 2);
});

test('Cron du lundi : bilan vs S&P 500 et CAC 40', async () => {
  const env = fakeEnv({ VAPID_PRIVATE_JWK: JSON.stringify((await generateVapidKeys()).privateJwk) });
  const { sub } = fakeSubscription();
  await call(env, '/sync', { method: 'POST', headers: H, body: JSON.stringify({ positions: POS, subscription: sub }) });
  const s = (a, b) => [{ d: '2026-12-18', c: a }, { d: '2026-12-24', c: b }];
  const pushes = [];
  await runWeekly(env, new Date('2026-12-28T07:00:00Z'), {
    getHistory: async (sym) => ({ NVDA: s(136.1, 149.71), '^GSPC': s(6000, 6030), '^FCHI': s(8000, 8040) }[sym]),
    getRates: async () => ({ rates: { EUR: 1, USD: 1.17 } }),
    sendPush: async (x, p) => { pushes.push(p); return { ok: true }; },
  });
  assert.match(pushes[0].body, /Portefeuille \+10,00 % · S&P 500 \+0,50 % · CAC 40 \+0,50 %/);
  const st = await (await call(env, '/state', { headers: H })).json();
  assert.equal(st.reports[0].period.end, '2026-12-27');
});
