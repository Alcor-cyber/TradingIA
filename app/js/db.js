// Stockage local IndexedDB : réglages, lignes, journal, historique de cours, bilans.
const DB_NAME = 'tradingia';
const VERSION = 1;
export const STORES = ['settings', 'positions', 'journal', 'ticks', 'reports', 'history'];

let dbp;
function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings');
      if (!db.objectStoreNames.contains('positions')) db.createObjectStore('positions', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('journal')) db.createObjectStore('journal', { keyPath: 'id', autoIncrement: true });
      if (!db.objectStoreNames.contains('ticks')) db.createObjectStore('ticks', { keyPath: 'symbol' });
      if (!db.objectStoreNames.contains('reports')) db.createObjectStore('reports', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('history')) db.createObjectStore('history', { keyPath: 'symbol' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    Promise.resolve(fn(s)).then((r) => { result = r; });
    t.oncomplete = () => resolve(result instanceof IDBRequest ? result.result : result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const req2p = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const db = {
  get: (store, key) => tx(store, 'readonly', (s) => req2p(s.get(key))),
  put: (store, value, key) => tx(store, 'readwrite', (s) => { key === undefined ? s.put(value) : s.put(value, key); }),
  del: (store, key) => tx(store, 'readwrite', (s) => { s.delete(key); }),
  all: (store) => tx(store, 'readonly', (s) => req2p(s.getAll())),
  clear: (store) => tx(store, 'readwrite', (s) => { s.clear(); }),
  async entries(store) {
    const d = await open();
    return new Promise((resolve, reject) => {
      const out = [];
      const r = d.transaction(store).objectStore(store).openCursor();
      r.onsuccess = () => { const c = r.result; if (c) { out.push([c.key, c.value]); c.continue(); } else resolve(out); };
      r.onerror = () => reject(r.error);
    });
  },
};

export const getSetting = (k, def) => db.get('settings', k).then((v) => (v === undefined ? def : v));
export const setSetting = (k, v) => db.put('settings', v, k);

/** Export complet en JSON (les clés API sont exclues par défaut). */
export async function exportAll({ includeKeys = false } = {}) {
  const data = { app: 'TradingIA', simulation: true, version: VERSION, exportedAt: new Date().toISOString() };
  for (const s of STORES) data[s] = s === 'settings' ? Object.fromEntries(await db.entries('settings')) : await db.all(s);
  if (!includeKeys) for (const k of ['finnhubKey', 'twelveKey', 'alphaKey', 'syncSecret']) delete data.settings[k];
  return data;
}

/** Import JSON (remplace les données ; conserve les clés API existantes si absentes du fichier). */
export async function importAll(data) {
  if (!data || data.app !== 'TradingIA') throw new Error('Fichier non reconnu');
  const keep = {};
  for (const k of ['finnhubKey', 'twelveKey', 'alphaKey', 'syncId', 'syncSecret', 'backendUrl']) keep[k] = await getSetting(k);
  for (const s of STORES) {
    if (!(s in data)) continue;
    await db.clear(s);
    if (s === 'settings') {
      for (const [k, v] of Object.entries({ ...data.settings })) await db.put('settings', v, k);
    } else {
      for (const v of data[s]) await db.put(s, v);
    }
  }
  for (const [k, v] of Object.entries(keep)) if (v !== undefined && (data.settings?.[k] === undefined)) await setSetting(k, v);
}
