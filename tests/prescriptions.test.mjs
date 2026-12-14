import assert from 'node:assert/strict';
import test from 'node:test';

import { optimizeBid } from '../lib/bid-optimizer.mjs';
import { buildPrescriptions, PRESCRIPTIONS_SCHEMA } from '../lib/prescriptions.mjs';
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
  { trade: 'Asphalt/Paving', description: 'HMAC surface course', unit: 'TON', qty: 3800, unit_price: 118, total: 448400 },
  { trade: 'Concrete', description: 'Curb and gutter', unit: 'LF', qty: 7400, unit_price: 24.5, total: 181300 },
  { trade: 'Utilities', description: 'Storm sewer RCP', unit: 'LF', qty: 2600, unit_price: 96, total: 249600 },
];
const BASE = LINES.reduce((s, l) => s + l.total, 0);

/** History that makes the curb line visibly under-priced against actuals. */
function observations() {
  const out = [];
  for (let i = 0; i < 20; i++) {
    out.push({
      workspaceId: 'ws', observationKind: 'actual_cost', trade: 'Concrete', itemKey: 'curb-and-gutter',
      unit: 'LF', quantity: 5000, unitCost: 28 + (i % 4) * 0.5, observedOn: '2026-05-15', confidence: 1,
    });
  }
  return out;
}

function indexSeries() {
  const mk = (b, drift, vol, seed) => {
    const r = rng(seed);
    const pts = [];
    let v = b;
    for (let i = 0; i < 36; i++) {
      v *= Math.exp(drift + vol * (r() - 0.5) * 3.46);
      pts.push({ period: new Date(Date.UTC(2024, i, 1)).toISOString().slice(0, 10), value: v });
    }
    return pts;
  };
  return {
    asphalt: mk(100, 0.005, 0.02, 11),
    aggregate: mk(100, 0.003, 0.01, 22),
    fuel: mk(3.9, 0.001, 0.03, 33),
    concrete: mk(100, 0.003, 0.008, 44),
  };
}

function bidHistory(n = 52) {
  const r = rng(5);
  const out = [];
  for (let i = 0; i < n; i++) {
    const cost = 1.3e6 * (0.4 + 1.5 * r());
    const ourBid = cost * (1.02 + 0.22 * r());
    const competitor = cost * Math.exp(0.15 + 0.1 * normal(r));
    out.push({ ourBid, awardedAmount: competitor > ourBid ? null : competitor, won: competitor > ourBid, referenceBid: cost });
  }
  return out;
}

const FINANCE = { discountRate: 0.12, retainagePct: 0.1, paymentLagDays: 45, retentionReleaseDays: 180 };

function build({ startDate = '2027-04-01', months = 6, obs = observations(), finance = FINANCE } = {}) {
  const curve = buildScurve({ total: BASE, durationMonths: months, shape: 'front', start: startDate });
  const reserveInput = {
    estimateId: 'EST-P-1', workspaceId: 'ws', lineItems: LINES, observations: obs,
    pointsByCategory: indexSeries(), scurvePoints: curve.points,
    bidDate: '2026-08-08', startDate, estimateClass: 'class2', draws: 20000,
  };
  const baselineReserve = runReserveModel(reserveInput);
  const price = BASE * 1.12;
  const optimizer = optimizeBid({
    referenceBid: price,
    costQuantileGrid: baselineReserve.distribution.quantileGrid,
    history: bidHistory(),
    scurvePoints: curve.points,
    startDate,
    discountRate: finance.discountRate,
    retainagePct: finance.retainagePct,
    paymentLagDays: finance.paymentLagDays,
    retentionReleaseDays: finance.retentionReleaseDays,
  });
  return buildPrescriptions({
    reserveInput, baselineReserve, optimizer, scurvePoints: curve.points,
    startDate, scheduleMonths: months, scheduleShape: 'front', currentPrice: price, finance,
  });
}

test('produces ranked, costed actions', () => {
  const result = build();
  assert.equal(result.status, 'ok');
  assert.ok(result.prescriptions.length >= 3, `only ${result.prescriptions.length} prescriptions`);

  for (const p of result.prescriptions) {
    assert.ok(p.id && p.title && p.action, 'every prescription needs an id, title and action');
    assert.ok(['profit', 'cash', 'reserve'].includes(p.kind), `bad kind ${p.kind}`);
    assert.ok(Number.isFinite(p.impact), 'impact must be a number');
    assert.ok((p.netImpact ?? p.impact) > 0, 'only positive-value actions should be recommended');
    assert.ok(p.basis && p.basis.length > 30, `${p.id} must explain how the number was derived`);
    assert.ok(['low', 'medium', 'high'].includes(p.effort));
  }

  // Ranked by net value.
  for (let i = 1; i < result.prescriptions.length; i++) {
    const prev = result.prescriptions[i - 1];
    const cur = result.prescriptions[i];
    assert.ok((prev.netImpact ?? prev.impact) >= (cur.netImpact ?? cur.impact), 'must be ranked by value');
  }
});

test('the three kinds of value are never merged into one total', () => {
  // Adding freed contingency to expected profit would overstate the payoff;
  // they are different currencies and must stay separate.
  const result = build();
  assert.ok(Object.prototype.hasOwnProperty.call(result.totals, 'profit'));
  assert.ok(Object.prototype.hasOwnProperty.call(result.totals, 'cash'));
  assert.ok(Object.prototype.hasOwnProperty.call(result.totals, 'reserveRelease'));
  assert.ok(!('total' in result.totals), 'there must be no single combined total');

  const profitSum = result.prescriptions
    .filter((p) => p.kind === 'profit')
    .reduce((s, p) => s + (p.netImpact ?? p.impact), 0);
  assert.ok(Math.abs(result.totals.profit - profitSum) < 1);
});

test('a line priced below recorded actuals is surfaced with its shortfall', () => {
  const result = build();
  const reprice = result.prescriptions.find((p) => p.id === 'reprice_underpriced_lines');
  assert.ok(reprice, 'the under-priced curb line must be caught');
  // Curb is 7400 LF at 24.50 against a ~29 median: roughly 4.50/LF short.
  assert.ok(reprice.impact > 20000, `shortfall ${reprice.impact} looks too small`);
  assert.equal(reprice.kind, 'profit');
  assert.equal(reprice.confidence, 'high');
  assert.ok(reprice.evidence.lines.every((l) => l.shortfall > 0));
});

test('lines on a trade prior are never called under-priced', () => {
  // Without history there is no basis for claiming a price is wrong; a wide
  // prior means "unknown", not "too low".
  const result = build({ obs: [] });
  const reprice = result.prescriptions.find((p) => p.id === 'reprice_underpriced_lines');
  assert.equal(reprice, undefined, 'no evidence means no repricing claim');
});

test('better payment terms are valued as cash, not profit', () => {
  const result = build();
  const retainage = result.prescriptions.find((p) => p.id === 'reduce_retainage');
  const faster = result.prescriptions.find((p) => p.id === 'faster_payment');
  assert.ok(retainage, 'retainage lever should fire at 10%');
  assert.equal(retainage.kind, 'cash');
  assert.ok(retainage.impact > 0);
  if (faster) assert.equal(faster.kind, 'cash');
});

test('terms levers do not fire when the terms are already good', () => {
  const result = build({ finance: { discountRate: 0.12, retainagePct: 0.05, paymentLagDays: 30, retentionReleaseDays: 90 } });
  assert.equal(result.prescriptions.find((p) => p.id === 'reduce_retainage'), undefined);
  assert.equal(result.prescriptions.find((p) => p.id === 'faster_payment'), undefined);
});

test('buying information is valued as reserve release, net of its cost', () => {
  const result = build();
  const geotech = result.prescriptions.find((p) => p.id === 'geotech_borings');
  assert.ok(geotech, 'rock risk should make borings worth evaluating');
  assert.equal(geotech.kind, 'reserve', 'retiring uncertainty frees contingency; it does not earn profit');
  assert.ok(geotech.cost > 0, 'the boring has to be paid for');
  assert.ok(Math.abs(geotech.netImpact - (geotech.impact - geotech.cost)) < 0.01);
});

test('a lever that loses money is rejected, with the arithmetic shown', () => {
  // Starting in April runs through the May-June rain peak, so delaying looks
  // attractive on weather alone — but pushes spend further out on the
  // escalation clock. The engine must not recommend it, and must say why.
  const result = build({ startDate: '2027-04-01' });
  assert.equal(result.prescriptions.find((p) => p.id === 'shift_schedule'), undefined);

  const rejected = result.considered.find((c) => c.id === 'shift_schedule');
  assert.ok(rejected, 'the rejected lever must still be reported');
  assert.equal(rejected.rejected, true);
  assert.ok(rejected.evidence.escalationCostAdded > rejected.evidence.weatherCostSaved);
  assert.ok(rejected.reason.includes('escalation'));
});

test('counterfactuals reuse the baseline seed so differences are paired', () => {
  // Two runs of the same build must give identical impacts. If the engine were
  // drawing fresh randomness per counterfactual, Monte Carlo noise would make
  // small levers jitter between page loads.
  const a = build();
  const b = build();
  assert.equal(a.prescriptions.length, b.prescriptions.length);
  for (let i = 0; i < a.prescriptions.length; i++) {
    assert.equal(a.prescriptions[i].id, b.prescriptions[i].id);
    assert.equal(a.prescriptions[i].impact, b.prescriptions[i].impact);
  }
});

test('the evidence-gap lever fires only when coverage is genuinely thin', () => {
  const thin = build({ obs: [] });
  const gap = thin.prescriptions.find((p) => p.id === 'import_cost_history');
  assert.ok(gap, 'with no history at all this must be raised');
  assert.equal(gap.kind, 'reserve');
  assert.equal(gap.confidence, 'low', 'it is an indicative bound, not a promise');
  assert.ok(gap.basis.includes('Indicative'));
});

test('a missing baseline is reported rather than guessed around', () => {
  const result = buildPrescriptions({ baselineReserve: { status: 'no_line_items' } });
  assert.equal(result.status, 'no_baseline');
  assert.deepEqual(result.prescriptions, []);
});

test('no bid history means no pricing prescription', () => {
  const curve = buildScurve({ total: BASE, durationMonths: 6, shape: 'front', start: '2027-04-01' });
  const reserveInput = {
    estimateId: 'EST-P-2', workspaceId: 'ws', lineItems: LINES, observations: observations(),
    pointsByCategory: indexSeries(), scurvePoints: curve.points,
    bidDate: '2026-08-08', startDate: '2027-04-01', estimateClass: 'class2', draws: 20000,
  };
  const baselineReserve = runReserveModel(reserveInput);
  const result = buildPrescriptions({
    reserveInput, baselineReserve,
    optimizer: { status: 'no_competitive_model' },
    scurvePoints: curve.points, startDate: '2027-04-01', scheduleMonths: 6,
    scheduleShape: 'front', currentPrice: BASE * 1.12, finance: FINANCE,
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.prescriptions.find((p) => p.id === 'bid_at_optimum'), undefined);
  // The cost-side levers still work without any bid history.
  assert.ok(result.prescriptions.length > 0);
});

test('the AI schema forbids inventing or reclassifying value', () => {
  const action = PRESCRIPTIONS_SCHEMA.properties.actions.items;
  assert.equal(action.additionalProperties, false, 'the model must not add fields');
  assert.deepEqual(action.properties.value_kind.enum, ['profit', 'cash', 'reserve']);
  for (const required of ['id', 'title', 'why', 'do_this', 'value_kind', 'value_usd']) {
    assert.ok(action.required.includes(required), `${required} must be required`);
  }
});
