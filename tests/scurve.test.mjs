import assert from 'node:assert/strict';
import test from 'node:test';

import { buildScurve, regularizedIncompleteBeta } from '../lib/scurve.mjs';

test('regularizedIncompleteBeta matches known values', () => {
  // Symmetric beta is 0.5 at the midpoint.
  assert.ok(Math.abs(regularizedIncompleteBeta(2.5, 2.5, 0.5) - 0.5) < 1e-6);
  // I_x(1,1) is the identity (uniform).
  assert.ok(Math.abs(regularizedIncompleteBeta(1, 1, 0.3) - 0.3) < 1e-9);
  assert.equal(regularizedIncompleteBeta(2, 3, 0), 0);
  assert.equal(regularizedIncompleteBeta(2, 3, 1), 1);
});

test('cumulative runs from 0 to the full total and is monotonic', () => {
  const curve = buildScurve({ total: 1_000_000, durationMonths: 10, shape: 'even', start: '2026-09-01' });
  assert.equal(curve.status, 'ok');
  assert.equal(curve.points[0].cumulative, 0);
  assert.ok(Math.abs(curve.points.at(-1).cumulative - 1_000_000) < 1);
  for (let i = 1; i < curve.points.length; i++) {
    assert.ok(curve.points[i].cumulative >= curve.points[i - 1].cumulative);
    assert.ok(curve.points[i].period >= -0.01);
  }
});

test('period cash flows sum to the total', () => {
  const curve = buildScurve({ total: 500_000, durationMonths: 8, shape: 'front' });
  const sum = curve.points.reduce((s, p) => s + p.period, 0);
  assert.ok(Math.abs(sum - 500_000) < 1);
});

test('front-loaded spends more than half by the midpoint; back-loaded less', () => {
  const front = buildScurve({ total: 100, durationMonths: 12, shape: 'front' });
  const back = buildScurve({ total: 100, durationMonths: 12, shape: 'back' });
  const mid = 6;
  assert.ok(front.points[mid].cumulative > 50);
  assert.ok(back.points[mid].cumulative < 50);
});

test('month dates advance from the start', () => {
  const curve = buildScurve({ total: 100, durationMonths: 3, shape: 'even', start: '2026-09-15' });
  assert.equal(curve.points[0].periodEnd, '2026-09-01');
  assert.equal(curve.points[1].periodEnd, '2026-10-01');
  assert.equal(curve.points[3].periodEnd, '2026-12-01');
});

test('rejects a non-positive total', () => {
  assert.equal(buildScurve({ total: 0, durationMonths: 5 }).status, 'invalid');
});
