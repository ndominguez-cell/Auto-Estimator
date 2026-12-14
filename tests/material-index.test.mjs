import assert from 'node:assert/strict';
import test from 'node:test';

import {
  basketForTrade,
  escalateLineItems,
  escalationForTrade,
  pctChange,
  seriesFactor,
  valueAsOf,
} from '../lib/material-index.mjs';

// A simple rising asphalt series: 100 -> 110 across the window.
const asphalt = [
  { period: '2026-01-01', value: 100 },
  { period: '2026-04-01', value: 105 },
  { period: '2026-07-01', value: 110 },
];

test('valueAsOf returns the most recent point on or before the date', () => {
  assert.equal(valueAsOf(asphalt, '2026-05-15'), 105);
  assert.equal(valueAsOf(asphalt, '2026-07-01'), 110);
  assert.equal(valueAsOf(asphalt, '2026-08-01'), 110);
});

test('valueAsOf returns null before the series starts', () => {
  assert.equal(valueAsOf(asphalt, '2025-12-01'), null);
  assert.equal(valueAsOf([], '2026-01-01'), null);
});

test('seriesFactor computes the ratio across the window', () => {
  const r = seriesFactor(asphalt, '2026-01-01', '2026-07-01');
  assert.equal(r.status, 'ok');
  assert.equal(r.factor, 1.1);
});

test('seriesFactor is neutral when data is missing', () => {
  const r = seriesFactor(asphalt, '2025-01-01', '2026-07-01');
  assert.equal(r.status, 'no_data');
  assert.equal(r.factor, 1);
});

test('basketForTrade resolves aliases and weights sum to <= 1', () => {
  const basket = basketForTrade('paving');
  assert.ok(basket.length > 0);
  const total = basket.reduce((s, b) => s + b.weight, 0);
  assert.ok(total <= 1 + 1e-9);
});

test('escalationForTrade blends only covered categories; missing stay neutral', () => {
  // Only asphalt has data. Paving basket is asphalt 0.6 / aggregate 0.2 / fuel 0.2.
  // asphalt moves 1.1; the uncovered 0.4 stays at 1.0 -> 0.6*1.1 + 0.4*1.0 = 1.06.
  const esc = escalationForTrade('Asphalt/Paving', '2026-01-01', '2026-07-01', { asphalt });
  assert.equal(esc.status, 'partial');
  assert.equal(esc.coverage, 0.6);
  assert.equal(esc.factor, 1.06);
  assert.equal(esc.missing.length, 2);
});

test('escalationForTrade is a no-op for a non-forward window', () => {
  const esc = escalationForTrade('Asphalt/Paving', '2026-07-01', '2026-01-01', { asphalt });
  assert.equal(esc.status, 'not_forward');
  assert.equal(esc.factor, 1);
});

test('escalationForTrade is a no-op for an unknown trade', () => {
  const esc = escalationForTrade('Plumbing Fixtures', '2026-01-01', '2026-07-01', { asphalt });
  assert.equal(esc.status, 'no_model');
  assert.equal(esc.factor, 1);
});

test('escalateLineItems applies the factor and rolls up the delta', () => {
  const result = escalateLineItems(
    [{ trade: 'Asphalt/Paving', unit: 'TON', qty: 100, unit_price: 100 }],
    { fromDate: '2026-01-01', toDate: '2026-07-01', pointsByCategory: { asphalt } }
  );
  const row = result.rows[0];
  assert.equal(row.factor, 1.06);
  assert.equal(row.baseUnitPrice, 100);
  assert.equal(row.escalatedUnitPrice, 106);
  assert.equal(row.lineDelta, 600);
  assert.equal(result.totalDelta, 600);
  assert.equal(result.blendedFactor, 1.06);
  assert.equal(result.anyData, true);
});

test('pctChange reports the percentage move', () => {
  assert.equal(pctChange(asphalt, '2026-01-01', '2026-07-01'), 10);
  assert.equal(pctChange(asphalt, '2025-01-01', '2026-07-01'), null);
});
