import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  reconcileLineItems,
  computeEstimateTotals,
  adjustmentDelta,
  money,
  toNumber,
} from '../lib/estimate-math.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (rel) => readFile(path.join(ROOT, rel), 'utf8');

// The defect this suite exists for: a real takeoff produced these rows, where
// the roof system carried $25,000 of pricing but qty 0, so it added nothing to
// the bid. Added-on trades appeared priced and totalled zero.
const REGRESSION_ITEMS = [
  { trade: 'Demolition', description: 'Asbestos flashing abatement', qty: 700, unit: 'LF', unit_price: 42, total: 29400 },
  { trade: 'Roofing', description: 'New membrane roof — no area given', qty: 0, unit: 'SF', unit_price: 25000, total: 0 },
  { trade: 'Roofing', description: 'Recessed gutters / downspouts', qty: 0, unit: 'LF', unit_price: 15000, total: 0 },
  { trade: 'Sitework', description: 'General site improvements', qty: 0, unit: 'LS', unit_price: 25000, total: 0 },
  { trade: 'Painting & Coatings', description: 'Out of scope per documents', qty: 0, unit: 'SF', unit_price: 0, total: 0 },
];

test('priced-but-unquantified scope is counted as a lump-sum allowance', () => {
  const { items, adjustments } = reconcileLineItems(REGRESSION_ITEMS);

  const allowances = adjustments.filter(a => a.kind === 'allowance');
  assert.equal(allowances.length, 3, 'three priced lines had no quantity');

  // Each becomes 1 x LS at the parked price, so the money lands in the total.
  for (const item of items.filter(i => i.unit === 'LS' && i.unit_price > 0)) {
    assert.equal(item.qty, 1);
    assert.equal(item.total, item.unit_price);
    assert.match(item.basis, /lump-sum allowance/);
  }

  // The genuinely-zero line stays at zero — no money invented.
  const outOfScope = items.find(i => i.trade === 'Painting & Coatings');
  assert.equal(outOfScope.total, 0);
  assert.equal(outOfScope.unit_price, 0);

  assert.equal(adjustmentDelta(adjustments), 65000);
});

test('the regression case now reaches the bid total instead of vanishing', () => {
  const before = computeEstimateTotals(REGRESSION_ITEMS, 15, 8);
  const { items } = reconcileLineItems(REGRESSION_ITEMS);
  const after = computeEstimateTotals(items, 15, 8);

  assert.equal(before.subtotal, 29400, 'old behavior dropped $65k of priced scope');
  assert.equal(after.subtotal, 94400);
  assert.ok(after.grandTotal > before.grandTotal);
});

test('total always equals qty x unit_price, even when the model does the math wrong', () => {
  const { items, adjustments } = reconcileLineItems([
    { trade: 'Concrete', description: 'Flatwork', qty: 5000, unit: 'SF', unit_price: 8.5, total: 41000 },
  ]);

  assert.equal(items[0].total, 42500);
  assert.equal(adjustments[0].kind, 'total_corrected');
  assert.equal(adjustments[0].was, 41000);
  assert.equal(adjustments[0].now, 42500);
});

test('string, negative and missing numbers are coerced rather than poisoning the total', () => {
  const { items } = reconcileLineItems([
    { trade: 'Earthwork', description: 'Cut/fill', qty: '1,200', unit: 'CY', unit_price: '$12.50', total: 'bogus' },
    { trade: 'Utilities', description: 'Negative qty', qty: -5, unit: 'LF', unit_price: 10, total: -50 },
    { trade: 'Striping', description: 'No numbers at all' },
    'not an object',
    null,
  ]);

  assert.equal(items.length, 3, 'non-objects are dropped');
  assert.equal(items[0].total, 15000);
  // Negative qty clamps to zero, which leaves a price with no quantity — so it
  // lands in the allowance path as 1 x LS rather than as negative money.
  assert.equal(items[1].qty, 1);
  assert.equal(items[1].unit, 'LS');
  assert.equal(items[1].total, 10);
  assert.equal(items[2].total, 0);
  assert.ok(Number.isFinite(computeEstimateTotals(items, 10, 8).grandTotal));
});

test('markup then margin compound in that order and keep cents', () => {
  const totals = computeEstimateTotals([{ total: 100000 }], 10, 8);

  assert.equal(totals.subtotal, 100000);
  assert.equal(totals.markupAmount, 10000);
  assert.equal(totals.subtotalWithMarkup, 110000);
  assert.equal(totals.marginAmount, 8800);
  assert.equal(totals.grandTotal, 118800);
});

test('empty and malformed inputs produce a zero estimate, not NaN', () => {
  for (const input of [null, undefined, [], 'nope', 42]) {
    const { items } = reconcileLineItems(input);
    assert.deepEqual(items, []);
    assert.equal(computeEstimateTotals(items, 10, 8).grandTotal, 0);
  }
  assert.equal(toNumber(undefined), 0);
  assert.equal(money(1.005), 1.01);
});

test('every estimate write path runs items through the reconciler', async () => {
  const paths = [
    // Estimate creation and re-analysis both live in the background-job runner.
    'lib/estimator-runner.ts',
    'app/api/estimates/[id]/route.ts',
    'app/api/estimates/[id]/csv/route.ts',
    'app/(app)/estimates/[id]/print/page.tsx',
  ];
  for (const rel of paths) {
    const code = await source(rel);
    assert.match(code, /reconcileLineItems\(/, `${rel} must reconcile line items`);
    assert.match(code, /computeEstimateTotals\(/, `${rel} must use the shared totals helper`);
  }
});

test('the TS and mjs copies of the math stay in step', async () => {
  const ts = await source('lib/estimate-math.ts');
  const mjs = await source('lib/estimate-math.mjs');

  for (const marker of [
    'ALLOWANCE_NOTE',
    'qty === 0 && unitPrice > 0',
    "kind: 'allowance'",
    "kind: 'total_corrected'",
    'Math.abs(total - statedTotal) >= 0.01',
    'Math.round((n + Number.EPSILON) * 100) / 100',
  ]) {
    assert.ok(ts.includes(marker), `estimate-math.ts must contain ${marker}`);
    assert.ok(mjs.includes(marker), `estimate-math.mjs must contain ${marker}`);
  }
});

test('the estimator prompt forbids emitting a price with no quantity', async () => {
  const estimator = await source('lib/estimator.ts');

  assert.match(estimator, /QUANTITY \/ PRICE CONTRACT/);
  assert.match(estimator, /total MUST equal qty x unit_price/);
  assert.match(estimator, /NEVER emit a line with qty 0 and a non-zero unit_price/);
});
