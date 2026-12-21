// Horaires de marché et jours fériés — module partagé (front + Worker).
// Aucune dépendance au DOM : fonctionne dans le navigateur, Node et Cloudflare Workers.

// Places gérées. La clé est le suffixe du ticker (convention Yahoo : AIR.PA, SAP.DE…).
// Pas de suffixe = marché américain (NYSE / Nasdaq).
export const EXCHANGES = {
  US: { name: 'NYSE / Nasdaq', tz: 'America/New_York', open: '09:30', close: '16:00', currency: 'USD', calendar: 'US', mic: 'XNAS', av: '' },
  PA: { name: 'Euronext Paris', tz: 'Europe/Paris', open: '09:00', close: '17:30', currency: 'EUR', calendar: 'EURONEXT', mic: 'XPAR', av: '.PAR' },
  AS: { name: 'Euronext Amsterdam', tz: 'Europe/Amsterdam', open: '09:00', close: '17:30', currency: 'EUR', calendar: 'EURONEXT', mic: 'XAMS', av: '.AMS' },
  BR: { name: 'Euronext Bruxelles', tz: 'Europe/Brussels', open: '09:00', close: '17:30', currency: 'EUR', calendar: 'EURONEXT', mic: 'XBRU', av: '.BRU' },
  LS: { name: 'Euronext Lisbonne', tz: 'Europe/Lisbon', open: '08:00', close: '16:30', currency: 'EUR', calendar: 'EURONEXT', mic: 'XLIS', av: '.LIS' },
  MI: { name: 'Borsa Italiana', tz: 'Europe/Rome', open: '09:00', close: '17:30', currency: 'EUR', calendar: 'EURONEXT', mic: 'XMIL', av: '.MIL' },
  MC: { name: 'Bourse de Madrid', tz: 'Europe/Madrid', open: '09:00', close: '17:30', currency: 'EUR', calendar: 'EURONEXT', mic: 'XMAD', av: '.MC' },
  DE: { name: 'Xetra (Francfort)', tz: 'Europe/Berlin', open: '09:00', close: '17:30', currency: 'EUR', calendar: 'XETRA', mic: 'XETR', av: '.DEX' },
  L: { name: 'London Stock Exchange', tz: 'Europe/London', open: '08:00', close: '16:30', currency: 'GBX', calendar: 'LSE', mic: 'XLON', av: '.LON' },
  SW: { name: 'SIX Swiss Exchange', tz: 'Europe/Zurich', open: '09:00', close: '17:30', currency: 'CHF', calendar: 'WEEKEND', mic: 'XSWX', av: '.SWX' },
  TO: { name: 'Toronto (TSX)', tz: 'America/Toronto', open: '09:30', close: '16:00', currency: 'CAD', calendar: 'WEEKEND', mic: 'XTSE', av: '.TRT' },
  T: { name: 'Tokyo (TSE)', tz: 'Asia/Tokyo', open: '09:00', close: '15:30', currency: 'JPY', calendar: 'WEEKEND', mic: 'XTKS', av: '.TYO' },
  HK: { name: 'Hong Kong (HKEX)', tz: 'Asia/Hong_Kong', open: '09:30', close: '16:00', currency: 'HKD', calendar: 'WEEKEND', mic: 'XHKG', av: '.HKG' },
  AX: { name: 'Australie (ASX)', tz: 'Australia/Sydney', open: '10:00', close: '16:00', currency: 'AUD', calendar: 'WEEKEND', mic: 'XASX', av: '.AUS' },
};

/** Découpe un ticker : "AIR.PA" → { base: "AIR", suffix: "PA", key: "PA", exchange } ; "NVDA" → US. */
export function parseSymbol(symbol) {
  const s = String(symbol || '').trim().toUpperCase();
  const m = s.match(/^(.+)\.([A-Z]{1,3})$/);
  if (m && EXCHANGES[m[2]]) return { symbol: s, base: m[1], key: m[2], exchange: EXCHANGES[m[2]] };
  return { symbol: s, base: s, key: 'US', exchange: EXCHANGES.US };
}

export const isUS = (symbol) => parseSymbol(symbol).key === 'US';

// ---------- Dates utilitaires (en UTC « calendaire ») ----------
const ymd = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const dow = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = dimanche
const addDays = (y, m, d, n) => {
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
};

/** Dimanche de Pâques (algorithme grégorien anonyme / Meeus). */
export function easterSunday(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return [y, month, day];
}
/** n-ième jour de semaine `wd` du mois (n = -1 : le dernier). */
function nthWeekday(y, m, wd, n) {
  if (n > 0) {
    const first = dow(y, m, 1);
    return [y, m, 1 + ((wd - first + 7) % 7) + (n - 1) * 7];
  }
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const last = dow(y, m, lastDay);
  return [y, m, lastDay - ((last - wd + 7) % 7)];
}
/** Report US : samedi → vendredi, dimanche → lundi. */
function observedUS(y, m, d) {
  const w = dow(y, m, d);
  if (w === 6) return addDays(y, m, d, -1);
  if (w === 0) return addDays(y, m, d, 1);
  return [y, m, d];
}
/** Report UK : week-end → lundi suivant (et mardi si le lundi est déjà pris). */
function observedUK(y, m, d, taken = new Set()) {
  let cur = [y, m, d];
  while (dow(...cur) === 0 || dow(...cur) === 6 || taken.has(ymd(...cur))) cur = addDays(...cur, 1);
  return cur;
}

const cache = new Map();
/** Jours fériés (fermeture complète) + séances écourtées d'un calendrier pour une année. */
export function holidays(calendar, y) {
  const ck = `${calendar}:${y}`;
  if (cache.has(ck)) return cache.get(ck);
  const closed = new Map(); // 'YYYY-MM-DD' → libellé
  const early = new Map(); // 'YYYY-MM-DD' → heure de clôture 'HH:MM'
  const add = (arr, label) => closed.set(ymd(...arr), label);
  const easter = easterSunday(y);
  const goodFriday = addDays(...easter, -2), easterMonday = addDays(...easter, 1);

  if (calendar === 'US') {
    // Règle NYSE : le 1er janvier tombant un samedi n'est pas reporté au vendredi.
    if (dow(y, 1, 1) !== 6) add(observedUS(y, 1, 1), 'Jour de l’an');
    add(nthWeekday(y, 1, 1, 3), 'Martin Luther King Day');
    add(nthWeekday(y, 2, 1, 3), 'Presidents’ Day');
    add(goodFriday, 'Vendredi saint');
    add(nthWeekday(y, 5, 1, -1), 'Memorial Day');
    if (y >= 2022) add(observedUS(y, 6, 19), 'Juneteenth');
    add(observedUS(y, 7, 4), 'Independence Day');
    add(nthWeekday(y, 9, 1, 1), 'Labor Day');
    const thanks = nthWeekday(y, 11, 4, 4);
    add(thanks, 'Thanksgiving');
    add(observedUS(y, 12, 25), 'Noël');
    // Séances écourtées (13 h, heure de New York)
    const blackFriday = addDays(...thanks, 1);
    early.set(ymd(...blackFriday), '13:00');
    const w3 = dow(y, 7, 3);
    if (w3 >= 1 && w3 <= 4 && !closed.has(ymd(y, 7, 3))) early.set(ymd(y, 7, 3), '13:00');
    const w24 = dow(y, 12, 24);
    if (w24 >= 1 && w24 <= 5 && !closed.has(ymd(y, 12, 24))) early.set(ymd(y, 12, 24), '13:00');
  } else if (calendar === 'EURONEXT') {
    add([y, 1, 1], 'Jour de l’an'); add(goodFriday, 'Vendredi saint'); add(easterMonday, 'Lundi de Pâques');
    add([y, 5, 1], 'Fête du travail'); add([y, 12, 25], 'Noël'); add([y, 12, 26], 'Lendemain de Noël');
    early.set(ymd(y, 12, 24), '14:05'); early.set(ymd(y, 12, 31), '14:05');
  } else if (calendar === 'XETRA') {
    add([y, 1, 1], 'Neujahr'); add(goodFriday, 'Karfreitag'); add(easterMonday, 'Ostermontag');
    add([y, 5, 1], 'Tag der Arbeit'); add([y, 12, 24], 'Heiligabend'); add([y, 12, 25], 'Weihnachten');
    add([y, 12, 26], '2. Weihnachtstag'); add([y, 12, 31], 'Silvester');
  } else if (calendar === 'LSE') {
    const taken = new Set();
    const put = (arr, label) => { add(arr, label); taken.add(ymd(...arr)); };
    put(observedUK(y, 1, 1), 'New Year'); put(goodFriday, 'Good Friday'); put(easterMonday, 'Easter Monday');
    put(nthWeekday(y, 5, 1, 1), 'Early May'); put(nthWeekday(y, 5, 1, -1), 'Spring bank holiday');
    put(nthWeekday(y, 8, 1, -1), 'Summer bank holiday');
    put(observedUK(y, 12, 25, taken), 'Christmas'); put(observedUK(y, 12, 26, taken), 'Boxing Day');
    early.set(ymd(y, 12, 24), '12:30'); early.set(ymd(y, 12, 31), '12:30');
  }
  const res = { closed, early };
  cache.set(ck, res);
  return res;
}

/** Date/heure locales d'un fuseau via Intl (fiable dans Workers et navigateurs). */
export function zonedParts(date, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  const wd = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[p.weekday];
  return { y: +p.year, m: +p.month, d: +p.day, hh: +p.hour, mm: +p.minute, wd, date: `${p.year}-${p.month}-${p.day}` };
}
const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

/**
 * Statut d'une place à un instant donné.
 * @returns {{open:boolean, reason:string, label:string, localDate:string, holiday?:string}}
 */
export function marketStatus(symbolOrKey, date = new Date()) {
  const ex = EXCHANGES[symbolOrKey] || parseSymbol(symbolOrKey).exchange;
  const p = zonedParts(date, ex.tz);
  const base = { localDate: p.date, exchange: ex.name };
  if (p.wd === 0 || p.wd === 6) return { ...base, open: false, reason: 'weekend', label: 'Fermé (week-end)' };
  const { closed, early } = holidays(ex.calendar, p.y);
  if (closed.has(p.date)) return { ...base, open: false, reason: 'holiday', holiday: closed.get(p.date), label: `Fermé (${closed.get(p.date)})` };
  const now = p.hh * 60 + p.mm;
  const closeAt = early.get(p.date) || ex.close;
  if (now < toMin(ex.open)) return { ...base, open: false, reason: 'pre', label: `Ouvre à ${ex.open} (${ex.tz.split('/')[1].replace('_', ' ')})` };
  if (now >= toMin(closeAt)) return { ...base, open: false, reason: 'post', label: 'Fermé (après clôture)' };
  return { ...base, open: true, reason: early.has(p.date) ? 'early' : 'open', label: early.has(p.date) ? `Ouvert (clôture anticipée ${closeAt})` : 'Ouvert' };
}

export const isMarketOpen = (symbol, date = new Date()) => marketStatus(symbol, date).open;
