import assert from 'node:assert/strict';
import test from 'node:test';

import { empiricalWinCurve, optimizeBid } from '../lib/bid-optimizer.mjs';
import { runReserveModel } from '../lib/reserve.mjs';
import { buildScurve } from '../lib/scurve.mjs';

function rng(seed) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}
function normal(r) {
  const u1 = r() || 1e-9;
  const u2 = r();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

const LINES = [
  { trade: 'Earthwork', description: 'Mass excavation', unit: 'CY', qty: 18000, unit_price: 9.25, total: 166500 },
  { trade: 'Asphalt/Paving', description: 'HMAC surface', unit: 'TON', qty: 3800, unit_price: 118, total: 448400 },
  { trade: 'Concrete', description: 'Curb and gutter', unit: 'LF', qty: 7400, unit_price: 24.5, total: 181300 },
];

const CURVE = buildScurve({ total: 796_200, durationMonths: 6, shape: 'front', start: '2026-10-01' });

function costGrid() {
  const out = runReserveModel({
    estimateId: 'OPT-1',
    workspaceId: 'ws',
    lineItems: LINES,
    observations: [],
    pointsByCategory: {},
    scurvePoints: CURVE.points,
    includeRegionalRisks: false,
    estimateClass: 'class2',
    draws: 40000,
  });
  return out.distribution.quantileGrid;
}

/** Bid history where competitors price at cost * exp(0.14), spread 10%. */
function history(n = 70, seed = 5) {
  const r = rng(seed);
  const out = [];
  for (let i = 0; i < n; i++) {
    const cost = 1.2e6 * (0.5 + 1.4 * r());
    const ourBid = cost * (1.0 + 0.25 * r());
    const competitor = cost * Math.exp(0.14 + 0.1 * normal(r));
    out.push({ ourBid, awardedAmount: competitor > ourBid ? null : competitor, won: competitor > ourBid, referenceBid: cost });
  }
  return out;
}

test('produces a full price/probability/profit curve', () => {
  const result = optimizeBid({ referenceBid: 900000, costQuantileGrid: costGrid(), history: history() });
  assert.equal(result.status, 'ok');
  assert.ok(result.curve.length > 50);

  for (const point of result.curve) {
    assert.ok(point.winProbability >= 0 && point.winProbability <= 1);
    assert.ok(point.probabilityOfLoss >= 0 && point.probabilityOfLoss <= 1);
    assert.ok(Number.isFinite(point.expectedProfit));
  }
});

test('win probability falls and loss probability falls as price rises', () => {
  const result = optimizeBid({ referenceBid: 900000, costQuantileGrid: costGrid(), history: history() });
  for (let i = 1; i < result.curve.length; i++) {
    assert.ok(result.curve[i].winProbability <= result.curve[i - 1].winProbability + 1e-9, 'win probability must be non-increasing');
    assert.ok(result.curve[i].probabilityOfLoss <= result.curve[i - 1].probabilityOfLoss + 1e-9, 'loss probability must be non-increasing');
  }
});

test('expected profit has an interior maximum that beats bidding the reference', () => {
  // The whole point of the tool: the profit-maximising price is neither the
  // lowest nor the highest on the curve.
  const result = optimizeBid({ referenceBid: 900000, costQuantileGrid: costGrid(), history: history() });
  const best = result.optimum;
  assert.ok(best, 'an optimum must be found');

  const first = result.curve[0];
  const last = result.curve.at(-1);
  const key = result.optimum.basis === 'expected_npv_profit' ? 'expectedNpvProfit' : 'expectedProfit';
  assert.ok(best[key] > first[key], 'optimum must beat the cheapest price');
  assert.ok(best[key] > last[key], 'optimum must beat the dearest price');
  assert.ok(best.priceRatio > result.curve[0].priceRatio && best.priceRatio < last.priceRatio);
});

test('the optimum sits above the break-even price', () => {
  const result = optimizeBid({ referenceBid: 900000, costQuantileGrid: costGrid(), history: history() });
  assert.ok(result.breakEvenPrice !== null);
  assert.ok(result.optimum.price > result.breakEvenPrice, 'never optimal to bid at expected cost');
  assert.ok(result.optimum.marginPct > 0);
});

test('a tougher market pushes the optimal bid down', () => {
  const grid = costGrid();
  // Competitors at cost * 1.05 rather than cost * 1.15.
  const cheap = history(70, 5).map((h) => ({
    ...h,
    awardedAmount: h.awardedAmount === null ? null : h.referenceBid * 1.03,
    won: h.ourBid < h.referenceBid * 1.03,
  }));
  const soft = optimizeBid({ referenceBid: 900000, costQuantileGrid: grid, history: history() });
  const tough = optimizeBid({ referenceBid: 900000, costQuantileGrid: grid, history: cheap });
  assert.ok(
    tough.optimum.price < soft.optimum.price,
    `tough market optimum ${tough.optimum.price} should undercut soft market ${soft.optimum.price}`
  );
});

test('NPV terms discount the value of the same nominal bid', () => {
  const grid = costGrid();
  const nominal = optimizeBid({ referenceBid: 900000, costQuantileGrid: grid, history: history() });
  const discounted = optimizeBid({
    referenceBid: 900000,
    costQuantileGrid: grid,
    history: history(),
    scurvePoints: CURVE.points,
    startDate: '2026-10-01',
    discountRate: 0.12,
    retainagePct: 0.1,
    paymentLagDays: 45,
    retentionReleaseDays: 180,
  });

  assert.equal(nominal.npv.applicable, false);
  assert.equal(discounted.npv.applicable, true);
  assert.ok(discounted.npv.revenueFactor < 1, 'a dollar billed is worth less than a dollar');
  assert.ok(discounted.npv.revenueFactor < discounted.npv.costFactor, 'revenue arrives later than cost is incurred');

  // At the same price, the discounted profit must be lower.
  const samePrice = (r) => r.curve.find((p) => Math.abs(p.priceRatio - 1.1) < 0.01);
  assert.ok(samePrice(discounted).npvProfit < samePrice(nominal).nominalProfit);
});

test('probability of loss is read from the cost distribution', () => {
  const grid = costGrid();
  const result = optimizeBid({ referenceBid: 900000, costQuantileGrid: grid, history: history() });
  // At the cost P90 the chance of losing money must be about 10%.
  const atP90 = result.curve.reduce((best, p) => (Math.abs(p.price - result.costP90) < Math.abs(best.price - result.costP90) ? p : best));
  assert.ok(Math.abs(atP90.probabilityOfLoss - 0.1) < 0.05, `P(loss) at cost P90 was ${atP90.probabilityOfLoss}`);

  // Bidding at expected cost is roughly a coin flip.
  const atMean = result.curve.reduce((best, p) => (Math.abs(p.price - result.expectedCost) < Math.abs(best.price - result.expectedCost) ? p : best));
  assert.ok(atMean.probabilityOfLoss > 0.35 && atMean.probabilityOfLoss < 0.65);
});

test('no bid history means no optimizer output, not a fabricated one', () => {
  const result = optimizeBid({ referenceBid: 900000, costQuantileGrid: costGrid(), history: [] });
  assert.equal(result.status, 'no_competitive_model');
});

test('a thin history is flagged in the caveats', () => {
  const result = optimizeBid({ referenceBid: 900000, costQuantileGrid: costGrid(), history: history(4, 11) });
  assert.equal(result.status, 'ok');
  assert.ok(result.caveats.some((c) => c.includes('very little history') || c.includes('prior')));
});

test('the winner\'s curse limitation is always disclosed', () => {
  const result = optimizeBid({ referenceBid: 900000, costQuantileGrid: costGrid(), history: history() });
  assert.ok(result.caveats.some((c) => c.includes("winner's curse")));
});

test('invalid inputs are refused', () => {
  assert.equal(optimizeBid({ referenceBid: 0 }).status, 'invalid');
  assert.equal(optimizeBid({ referenceBid: 900000 }).status, 'invalid', 'needs a cost distribution');
});

/* ------------------------------------------------------------------ *
 * Empirical win curve
 * ------------------------------------------------------------------ */

test('empirical win curve smooths noise while keeping the downward trend', () => {
  const curve = empiricalWinCurve(history(70));
  assert.equal(curve.status, 'ok');
  assert.equal(curve.sampleSize, 70);

  const populated = curve.points.filter((p) => p.smoothedWinRate !== null);
  assert.ok(populated.length >= 5);

  // The smoothed curve should decline overall even though raw buckets bounce.
  assert.ok(
    populated[0].smoothedWinRate > populated.at(-1).smoothedWinRate,
    'aggressive pricing should win more often than expensive pricing'
  );

  // Smoothing must genuinely reduce jitter versus the raw rates.
  const jitter = (values) => {
    let s = 0;
    for (let i = 1; i < values.length; i++) s += Math.abs(values[i] - values[i - 1]);
    return s;
  };
  const raw = populated.map((p) => p.rawWinRate).filter((v) => v !== null);
  const smooth = populated.map((p) => p.smoothedWinRate);
  assert.ok(jitter(smooth) < jitter(raw), 'smoothed curve should be less jagged than the raw one');
});

test('bids with no linked estimate cannot produce a win curve', () => {
  // referenceBid must be a real cost basis. Falling back to ourBid would make
  // every ratio exactly 1.0 and draw a flat line that looks like evidence.
  const unlinked = history(40).map((h) => ({ ...h, referenceBid: undefined }));
  const curve = empiricalWinCurve(unlinked);
  assert.equal(curve.status, 'insufficient_history');
  assert.equal(curve.reason, 'bids_not_linked_to_estimates');
  assert.equal(curve.missingReference, 40);
});

test('empty buckets report null rather than an invented rate', () => {
  const curve = empiricalWinCurve(history(70));
  for (const point of curve.points) {
    if (point.bids === 0) assert.equal(point.rawWinRate, null);
    else assert.ok(point.rawWinRate !== null);
  }
});
