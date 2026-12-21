import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holidays, marketStatus, easterSunday, parseSymbol } from '../../app/js/shared/market-hours.js';

test('Pâques', () => {
  assert.deepEqual(easterSunday(2026), [2026, 4, 5]);
  assert.deepEqual(easterSunday(2027), [2027, 3, 28]);
});

test('jours fériés NYSE 2026 et 2027', () => {
  const h26 = holidays('US', 2026).closed, h27 = holidays('US', 2027).closed;
  for (const d of ['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25']) assert.ok(h26.has(d), d);
  for (const d of ['2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24']) assert.ok(h27.has(d), d);
  assert.equal(holidays('US', 2026).early.get('2026-11-27'), '13:00');
  assert.equal(holidays('US', 2026).early.get('2026-12-24'), '13:00');
  assert.ok(!holidays('US', 2026).early.has('2026-07-03')); // fermé (Independence Day observé)
});

test('Nouvel An un samedi (2028) : pas de report NYSE au 31/12/2027', () => {
  assert.ok(!holidays('US', 2027).closed.has('2027-12-31'));
  assert.ok(!holidays('US', 2028).closed.has('2027-12-31'));
});

test('statut Wall Street', () => {
  assert.equal(marketStatus('NVDA', new Date('2026-12-21T15:00:00Z')).open, true); // 10:00 New York
  assert.equal(marketStatus('NVDA', new Date('2026-12-21T14:00:00Z')).reason, 'pre'); // 09:00
  assert.equal(marketStatus('NVDA', new Date('2026-12-21T21:30:00Z')).reason, 'post');
  assert.equal(marketStatus('NVDA', new Date('2026-12-25T16:00:00Z')).reason, 'holiday');
  assert.equal(marketStatus('NVDA', new Date('2026-12-26T16:00:00Z')).reason, 'weekend');
  assert.equal(marketStatus('NVDA', new Date('2026-12-24T19:00:00Z')).open, false); // 14:00 > clôture 13:00
  assert.equal(marketStatus('NVDA', new Date('2026-12-24T17:00:00Z')).reason, 'early');
  // heure d'été
  assert.equal(marketStatus('NVDA', new Date('2026-07-01T13:45:00Z')).open, true); // 09:45 EDT
});

test('places étrangères', () => {
  assert.equal(parseSymbol('AIR.PA').key, 'PA');
  assert.equal(parseSymbol('BRK.B').key, 'US');
  assert.equal(marketStatus('AIR.PA', new Date('2026-12-21T09:00:00Z')).open, true);
  assert.equal(marketStatus('AIR.PA', new Date('2026-12-26T10:00:00Z')).open, false);
  assert.equal(marketStatus('SAP.DE', new Date('2026-12-24T10:00:00Z')).reason, 'holiday');
  assert.equal(marketStatus('7203.T', new Date('2026-12-21T01:00:00Z')).open, true); // 10:00 Tokyo
});
