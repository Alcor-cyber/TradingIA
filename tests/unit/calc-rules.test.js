import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeQty, valuePosition, portfolioTotals, simulateSale, DEFAULT_POSITIONS, toEUR } from '../../app/js/shared/calc.js';
import { evaluateRules, pruneSent } from '../../app/js/shared/rules.js';
import { computeWeeklyReport, reportSummary } from '../../app/js/shared/report.js';

const OPEN = new Date('2026-12-22T16:00:00Z'); // mardi 11:00 New York
const fx = { EUR: 1, USD: 1.2, GBP: 0.85 };

test('quantités fractionnaires du portefeuille de départ', () => {
  const nvda = DEFAULT_POSITIONS[0];
  const q = computeQty(nvda.investedEUR, nvda.entryPrice, 'USD', fx);
  assert.ok(Math.abs(q - (100 * 1.2) / 136.10) < 1e-12);
  assert.equal(DEFAULT_POSITIONS.reduce((s, p) => s + p.investedEUR, 0), 250);
  assert.ok(Math.abs(toEUR(100, 'GBX', fx) - 100 / 85) < 1e-12);
});

const pos = (o = {}) => ({ id: 'nvda', symbol: 'NVDA', name: 'Nvidia', entryPrice: 100, qty: 1.2, investedEUR: 100, currency: 'USD', status: 'open', ...o });

test('valorisation et totaux', () => {
  const v = valuePosition(pos(), { price: 110, prevClose: 100 }, fx);
  assert.ok(Math.abs(v.valueEUR - 110) < 1e-9);
  assert.ok(Math.abs(v.pnlPct - 10) < 1e-9);
  assert.ok(Math.abs(v.dayChangePct - 10) < 1e-9);
  const t = portfolioTotals([pos({ initialInvestedEUR: 100 })], { NVDA: { price: 110 } }, fx, 5);
  assert.ok(Math.abs(t.totalEUR - 115) < 1e-9 && Math.abs(t.pnlTotalPct - 15) < 1e-9);
});

test('vente simulée de la moitié', () => {
  const s = simulateSale(pos(), 0.5, 130, fx, 'test');
  assert.ok(Math.abs(s.proceedsEUR - 65) < 1e-9);
  assert.equal(s.position.status, 'open');
  assert.ok(Math.abs(s.position.qty - 0.6) < 1e-12 && Math.abs(s.position.investedEUR - 50) < 1e-9);
  assert.ok(Math.abs(s.journal.pnlEUR - 15) < 1e-9);
  const all = simulateSale(pos(), 1, 80, fx, 'stop');
  assert.equal(all.position.status, 'closed');
  assert.equal(all.journal.simulated, true);
});

test('règles : stop-loss, prise de bénéfice, mouvement brutal', () => {
  let a = evaluateRules(pos(), { price: 84.9, prevClose: 86 }, {}, OPEN);
  assert.deepEqual(a.map((x) => x.type), ['STOP_LOSS']);
  assert.match(a[0].title, /Vendre/);
  a = evaluateRules(pos(), { price: 125, prevClose: 118 }, {}, OPEN);
  assert.deepEqual(a.map((x) => x.type), ['TAKE_PROFIT', 'MOVE_UP']);
  assert.match(a[0].title, /Encaisser la moitié/);
  a = evaluateRules(pos(), { price: 95, prevClose: 101 }, {}, OPEN);
  assert.deepEqual(a.map((x) => x.type), ['MOVE_DOWN']);
  a = evaluateRules(pos({ takeProfitTaken: true }), { price: 130, prevClose: 129 }, {}, OPEN);
  assert.equal(a.length, 0);
  a = evaluateRules(pos({ rules: { stopLossPct: -10 } }), { price: 89, prevClose: 89 }, {}, OPEN);
  assert.equal(a[0].type, 'STOP_LOSS');
  a = evaluateRules(pos({ rules: { stopLossOn: false } }), { price: 50, prevClose: 50 }, {}, OPEN);
  assert.equal(a.length, 0);
});

test('règles : dédoublonnage et Bourse fermée', () => {
  const first = evaluateRules(pos(), { price: 80, prevClose: 80 }, {}, OPEN);
  const sent = Object.fromEntries(first.map((x) => [x.key, true]));
  assert.equal(evaluateRules(pos(), { price: 79, prevClose: 80 }, sent, OPEN).length, 0);
  assert.equal(evaluateRules(pos(), { price: 80, prevClose: 80 }, {}, new Date('2026-12-25T16:00:00Z')).length, 0); // Noël
  assert.equal(evaluateRules(pos(), { price: 80, prevClose: 80 }, {}, new Date('2026-12-26T16:00:00Z')).length, 0); // samedi
  assert.equal(evaluateRules(pos(), { price: 80, prevClose: 80 }, {}, new Date('2026-12-22T22:00:00Z')).length, 0); // après clôture
  assert.deepEqual(Object.keys(pruneSent({ 'a:STOP_LOSS:2026-01-01': true, 'a:STOP_LOSS:2026-12-20': true }, OPEN)), ['a:STOP_LOSS:2026-12-20']);
});

test('bilan hebdomadaire vs indices', () => {
  const now = new Date('2026-12-28T07:00:00Z'); // lundi
  const series = (a, b) => [{ d: '2026-12-18', c: a }, { d: '2026-12-24', c: (a + b) / 2 }, { d: '2026-12-26', c: b }];
  const r = computeWeeklyReport({
    positions: [pos({ openedAt: '2026-12-01' })],
    histories: { NVDA: series(100, 110) },
    bench: { spx: series(6000, 6060), cac: series(8000, 7920) },
    fxStart: fx, fxEnd: fx, cashEUR: 0, now,
  });
  assert.deepEqual(r.period, { start: '2026-12-20', end: '2026-12-27' });
  assert.ok(Math.abs(r.portfolio.pct - 10) < 1e-9);
  assert.ok(Math.abs(r.spx - 1) < 1e-9 && Math.abs(r.cac + 1) < 1e-9);
  assert.ok(Math.abs(r.vsSpx - 9) < 1e-9);
  assert.match(reportSummary(r), /Portefeuille \+10,00 % · S&P 500 \+1,00 % · CAC 40 −?-?1,00 %/);
});
