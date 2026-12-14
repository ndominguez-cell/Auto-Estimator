import assert from 'node:assert/strict';
import test from 'node:test';

import { detectEstimateVariance } from '../lib/cost-variance.mjs';

const AS_OF = '2026-08-01T00:00:00.000Z';

// A tight cluster of comparables around $10/SF for concrete sidewalk.
function history() {
  const values = [9, 9.5, 10, 10, 10.5, 11];
  return values.map((v, i) => ({
    workspaceId: 'ws-a',
    observationKind: 'actual_cost',
    trade: 'Concrete',
    itemKey: 'sidewalk-4-inch',
    unit: 'SF',
    unitCost: v,
    observedOn: `2026-07-${String(10 + i).padStart(2, '0')}`,
    confidence: 1,
  }));
}

const opts = { workspaceId: 'ws-a', asOf: AS_OF };

test('a price inside the band is ok', () => {
  const { rows } = detectEstimateVariance(
    history(),
    [{ trade: 'Concrete', description: 'Sidewalk 4 inch', unit: 'SF', unit_price: 10, qty: 100 }],
    opts
  );
  assert.equal(rows[0].status, 'evaluated');
  assert.equal(rows[0].severity, 'ok');
  assert.equal(rows[0].direction, 'within');
});

test('a large overage is flagged high with a dollar impact', () => {
  const { rows, summary } = detectEstimateVariance(
    history(),
    [{ trade: 'Concrete', description: 'Sidewalk 4 inch', unit: 'SF', unit_price: 20, qty: 100 }],
    opts
  );
  assert.equal(rows[0].severity, 'high');
  assert.equal(rows[0].direction, 'over');
  assert.ok(rows[0].deviationPct >= 90);
  // Pulling $20 -> ~$10 median saves ~$1000 over 100 SF (sign negative).
  assert.ok(rows[0].suggestion.toMedianLineDelta < 0);
  assert.equal(summary.high, 1);
});

test('a line with no history returns no_baseline, never a guess', () => {
  const { rows } = detectEstimateVariance(
    history(),
    [{ trade: 'Earthwork', description: 'Mass excavation', unit: 'CY', unit_price: 8, qty: 500 }],
    opts
  );
  assert.equal(rows[0].status, 'no_baseline');
});

test('a line missing fields is not_comparable', () => {
  const { rows } = detectEstimateVariance(
    history(),
    [{ trade: 'Concrete', description: 'Sidewalk 4 inch', unit_price: 10 }],
    opts
  );
  assert.equal(rows[0].status, 'not_comparable');
});
