import assert from 'node:assert/strict';
import test from 'node:test';

import { assembleCostIntel, hasRecommendationSignal } from '../lib/recommendations.mjs';

// 7 concrete-sidewalk observations across quantities: enough for a band AND a CER.
function history() {
  const qtys = [100, 250, 400, 600, 900, 1400, 2000];
  return qtys.map((qty, i) => ({
    workspaceId: 'ws-a',
    observationKind: 'actual_cost',
    trade: 'Concrete',
    itemKey: 'sidewalk-4-inch',
    unit: 'SF',
    quantity: qty,
    unitCost: 10,
    observedOn: `2026-06-${String(1 + i).padStart(2, '0')}`,
    confidence: 1,
  }));
}

test('assembles variance, escalation, and CER into one packet per line', () => {
  const packet = assembleCostIntel({
    workspaceId: 'ws-a',
    lineItems: [{ trade: 'Concrete', description: 'Sidewalk 4 inch', unit: 'SF', qty: 500, unit_price: 15 }],
    observations: history(),
    pointsByCategory: { concrete: [{ period: '2026-07-01', value: 100 }, { period: '2026-12-01', value: 108 }] },
    fromDate: '2026-07-15',
    toDate: '2026-12-15',
  });

  const line = packet.lines[0];
  // Price 15 vs median 10 -> flagged over.
  assert.equal(line.variance.severity, 'high');
  assert.equal(line.variance.direction, 'over');
  // CER fit present (7 points, varying qty).
  assert.ok(line.cer);
  assert.ok(line.cer.sampleSize >= 6);
  // Escalation applied (concrete rose 8%); concrete basket weight 0.8 -> factor > 1.
  assert.ok(line.escalation.factor > 1);
  assert.equal(packet.summary.variance.high, 1);
});

test('no toDate means escalation is simply absent, not fabricated', () => {
  const packet = assembleCostIntel({
    workspaceId: 'ws-a',
    lineItems: [{ trade: 'Concrete', description: 'Sidewalk 4 inch', unit: 'SF', qty: 500, unit_price: 10 }],
    observations: history(),
    pointsByCategory: {},
    fromDate: '2026-01-15',
    toDate: null,
  });
  assert.equal(packet.lines[0].escalation, null);
  assert.equal(packet.summary.escalation.anyData, false);
});

test('the model is only called when the packet has something to compare', () => {
  const lineItems = [{ trade: 'Concrete', description: 'Sidewalk 4 inch', unit: 'SF', qty: 500, unit_price: 15 }];
  const withHistory = assembleCostIntel({
    workspaceId: 'ws-a', lineItems, observations: history(), pointsByCategory: {}, fromDate: '2026-01-15', toDate: null,
  });
  assert.equal(hasRecommendationSignal(withHistory), true);

  const bare = assembleCostIntel({
    workspaceId: 'ws-a', lineItems, observations: [], pointsByCategory: {}, fromDate: '2026-01-15', toDate: null,
  });
  assert.equal(hasRecommendationSignal(bare), false);
  assert.equal(hasRecommendationSignal(null), false);
  assert.equal(hasRecommendationSignal({ summary: {}, lines: [] }), false);
});
