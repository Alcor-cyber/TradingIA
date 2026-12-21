// Serveur local de test : sert app/ et exécute le Worker (API) avec un KV en mémoire.
// Les appels sortants du Worker (Finnhub/Yahoo/Frankfurter) sont simulés : aucun accès réseau requis.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../../worker/src/index.js';
import { generateVapidKeys } from '../../worker/src/webpush.js';

const ROOT = fileURLToPath(new URL('../../app/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };

export const MOCK_PRICES = { NVDA: { c: 141.2, pc: 139.5 }, RCAT: { c: 2.31, pc: 2.2 }, GOOG: { c: 281.4, pc: 279 }, 'AIR.PA': { c: 171.2, pc: 170 }, '^GSPC': { c: 6050, pc: 6000 }, '^FCHI': { c: 8100, pc: 8000 } };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = new URL(typeof url === 'string' ? url : url.url);
  const J = (o) => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });
  if (u.hostname === 'finnhub.io') { const p = MOCK_PRICES[u.searchParams.get('symbol')]; return J(p ? { ...p, o: p.pc, h: p.c, l: p.pc, t: 1766419200 } : { c: 0 }); }
  if (u.hostname.endsWith('yahoo.com')) {
    const sym = decodeURIComponent(u.pathname.split('/').pop()); const p = MOCK_PRICES[sym] || { c: 10, pc: 10 };
    const days = ['2026-12-11', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-21'];
    return J({ chart: { result: [{ meta: { regularMarketPrice: p.c, previousClose: p.pc, currency: sym.endsWith('.PA') ? 'EUR' : 'USD', regularMarketTime: 1766419200, gmtoffset: 0 }, timestamp: days.map((d) => Date.parse(d + 'T15:00:00Z') / 1000), indicators: { quote: [{ close: days.map((_, i) => p.pc * (0.95 + i * 0.01)) }] } }] } });
  }
  if (u.hostname.startsWith('api.frankfurter')) return J({ date: u.pathname.split('/').pop() === 'latest' ? '2026-12-22' : u.pathname.split('/').pop(), rates: { USD: 1.1712, GBP: 0.8721, CHF: 0.93, JPY: 182.1 } });
  if (u.hostname === 'stooq.com') return new Response('Date,Open,High,Low,Close\n', { status: 200 });
  return realFetch(url, init);
};

const kv = new Map();
const { privateJwk } = await generateVapidKeys();
const env = {
  VAPID_PRIVATE_JWK: JSON.stringify(privateJwk), FINNHUB_KEY: 'test-server-key',
  KV: { get: async (k, t) => { const v = kv.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, put: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); } },
  ASSETS: { async fetch(req) {
    let p = decodeURIComponent(new URL(req.url).pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = normalize(join(ROOT, p));
    if (!file.startsWith(ROOT)) return new Response('interdit', { status: 403 });
    try { return new Response(await readFile(file), { headers: { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' } }); } catch { return new Response('introuvable', { status: 404 }); }
  } },
};
export { env, kv };

export function start(port = 8787) {
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const r = await worker.fetch(new Request(`http://localhost:${port}${req.url}`, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) }), env);
    res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
  });
  return new Promise((ok) => server.listen(port, () => ok(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) { await start(+process.env.PORT || 8787); console.log('TradingIA (test) sur http://localhost:8787'); }
