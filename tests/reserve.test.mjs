import assert from 'node:assert/strict';
import test from 'node:test';

import { analyticMoments, calibrateIndex, ESTIMATE_CLASSES, reserveDrawdown, runReserveModel, scurveExposure } from '../lib/reserve.mjs';
import { pertMoments, resolveRiskRegister, expectedWeatherDays, REGIONAL_RISK_REGISTER } from '../lib/regional-risk.mjs';
import { buildScurve } from '../lib/scurve.mjs';

const LINES = [
  { trade: 'Earthwork', description: 'Mass excavation', unit: 'CY', qty: 18000, unit_price: 9.25, total: 166500 },
  { trade: 'Earthwork', description: 'Select fill', unit: 'CY', qty: 6000, unit_price: 22, total: 132000 },
  { trade: 'Asphalt/Paving', description: 'HMAC surface course', unit: 'TON', qty: 3800, unit_price: 118, total: 448400 },
  { trade: 'Concrete', description: 'Curb and gutter', unit: 'LF', qty: 7400, unit_price: 24.5, total: 181300 },
  { trade: 'Utilities', description: 'Storm sewer RCP', unit: 'LF', qty: 2600, unit_price: 96, total: 249600 },
];

const BASE_INPUT = {
  estimateId: 'EST-TEST-1',
  workspaceId: 'ws-1',
  lineItems: LINES,
  observations: [],
  pointsByCategory: {},
  scurvePoints: [],
  includeRegionalRisks: false,
  estimateClass: 'class2',
  draws: 40000,
};

test('Monte Carlo converges to the analytic correlated-lognormal moments', () => {
  // This is the load-bearing correctness test: the aggregate of correlated
  // lognormals has closed-form moments, so the simulation can be checked
  // against truth rather than merely against itself.
  const out = runReserveModel({ ...BASE_INPUT, draws: 150000 });
  assert.equal(out.status, 'ok');

  const analytic = analyticMoments(out.lines, out.inputs.correlation);
  const meanError = Math.abs(out.distribution.mean - analytic.mean) / analytic.mean;
  const sdError = Math.abs(out.distribution.sd - analytic.sd) / analytic.sd;

  assert.ok(meanError < 0.005, `mean off by ${(meanError * 100).toFixed(3)}%`);
  assert.ok(sdError < 0.02, `sd off by ${(sdError * 100).toFixed(2)}%`);
});

test('the same estimate always produces the same reserve', () => {
  // A contingency number that moved on every page load would be useless.
  const a = runReserveModel(BASE_INPUT);
  const b = runReserveModel(BASE_INPUT);
  assert.equal(a.reserves.p80.reserve, b.reserves.p80.reserve);
  assert.equal(a.distribution.mean, b.distribution.mean);

  // A different estimate id draws a different sample.
  const c = runReserveModel({ ...BASE_INPUT, estimateId: 'EST-TEST-2' });
  assert.notEqual(c.distribution.mean, a.distribution.mean);
});

test('percentiles are ordered and the reserve grows with confidence', () => {
  const out = runReserveModel(BASE_INPUT);
  const p = out.distribution.percentiles;
  assert.ok(p.p50 < p.p70 && p.p70 < p.p80 && p.p80 < p.p90 && p.p90 < p.p95);
  assert.ok(out.reserves.p50.reserve < out.reserves.p80.reserve);
  assert.ok(out.reserves.p80.reserve < out.reserves.p95.reserve);
});

test('correlation drives the aggregate spread', () => {
  // Independent lines diversify; correlated ones do not. Getting this wrong is
  // the classic way a contingency model reports a reserve far too small.
  const independent = runReserveModel({ ...BASE_INPUT, correlation: { project: 0, trade: 0 } });
  const correlated = runReserveModel({ ...BASE_INPUT, correlation: { project: 0.35, trade: 0.4 } });

  assert.ok(
    correlated.distribution.coefficientOfVariation > independent.distribution.coefficientOfVariation * 1.3,
    `correlated CV ${correlated.distribution.coefficientOfVariation} vs independent ${independent.distribution.coefficientOfVariation}`
  );
  assert.ok(correlated.reserves.p80.reservePct > independent.reserves.p80.reservePct);
});

test('a vaguer estimate class demands a bigger reserve', () => {
  let previous = 0;
  for (const key of ['class1', 'class2', 'class3', 'class4', 'class5']) {
    const out = runReserveModel({ ...BASE_INPUT, estimateClass: key });
    assert.ok(out.reserves.p80.reservePct > previous, `${key} should exceed the tighter class`);
    previous = out.reserves.p80.reservePct;
  }
  assert.ok(ESTIMATE_CLASSES.class5.quantityCv > ESTIMATE_CLASSES.class1.quantityCv);
});

test('variance contributions are an exact decomposition summing to 100%', () => {
  const curve = buildScurve({ total: 1_177_800, durationMonths: 6, shape: 'even', start: '2026-10-01' });
  const out = runReserveModel({
    ...BASE_INPUT,
    includeRegionalRisks: true,
    scurvePoints: curve.points,
    startDate: '2026-10-01',
    bidDate: '2026-08-08',
    draws: 60000,
  });
  const total = out.drivers.reduce((s, d) => s + (d.varianceSharePct ?? 0), 0);
  // Cov(X_s, T) summed over sources equals Var(T) exactly; only Monte Carlo
  // noise separates this from 100.
  assert.ok(Math.abs(total - 100) < 1, `variance shares sum to ${total}%`);
  assert.ok(out.drivers.length > 1);
});

test('lines with real evidence get a tighter reserve than lines without', () => {
  // Build a dense, tight price history for the excavation line.
  const observations = [];
  for (let i = 0; i < 24; i++) {
    observations.push({
      workspaceId: 'ws-1',
      observationKind: 'actual_cost',
      trade: 'Earthwork',
      itemKey: 'mass-excavation',
      unit: 'CY',
      unitCost: 9.2 + (i % 5) * 0.05, // very tight band
      observedOn: `2026-0${(i % 8) + 1}-15`,
      confidence: 1,
    });
  }
  const withEvidence = runReserveModel({ ...BASE_INPUT, observations });
  const withoutEvidence = runReserveModel(BASE_INPUT);

  const evidencedLine = withEvidence.lines.find((l) => l.description === 'Mass excavation');
  const priorLine = withoutEvidence.lines.find((l) => l.description === 'Mass excavation');

  assert.equal(evidencedLine.source, 'evidence_band');
  assert.equal(priorLine.source, 'trade_prior');
  assert.ok(evidencedLine.sigma < priorLine.sigma, 'real history must narrow the line');
  assert.ok(withEvidence.quality.evidenceCoveragePct > 0);
  assert.equal(withoutEvidence.quality.grade, 'assumption_only');
});

test('a line priced under the historical median carries a bias, not just spread', () => {
  const observations = [];
  for (let i = 0; i < 20; i++) {
    observations.push({
      workspaceId: 'ws-1',
      observationKind: 'actual_cost',
      trade: 'Concrete',
      itemKey: 'curb-and-gutter',
      unit: 'LF',
      unitCost: 30 + (i % 4), // history says ~31, the estimate says 24.50
      observedOn: '2026-05-15',
      confidence: 1,
    });
  }
  const out = runReserveModel({ ...BASE_INPUT, observations });
  const line = out.lines.find((l) => l.description === 'Curb and gutter');
  assert.ok(line.bias > 0.1, `expected an upward bias correction, got ${line.bias}`);
  // The expected cost of that line must exceed what was entered.
  assert.ok(line.p90 > line.base);
});

test('regional risks add tail, not median', () => {
  const curve = buildScurve({ total: 1_177_800, durationMonths: 6, shape: 'even', start: '2026-10-01' });
  const common = { ...BASE_INPUT, scurvePoints: curve.points, startDate: '2026-10-01', bidDate: '2026-08-08', draws: 60000 };
  const without = runReserveModel({ ...common, includeRegionalRisks: false });
  const withRisk = runReserveModel({ ...common, includeRegionalRisks: true });

  // Low-probability, high-impact events should widen the distribution.
  assert.ok(withRisk.distribution.sd > without.distribution.sd);
  assert.ok(withRisk.reserves.p90.reserve > without.reserves.p90.reserve);
  // And they should move P90 by more than they move P50 — that is what
  // "tail risk" means.
  const p50Shift = withRisk.distribution.percentiles.p50 - without.distribution.percentiles.p50;
  const p90Shift = withRisk.distribution.percentiles.p90 - without.distribution.percentiles.p90;
  assert.ok(p90Shift > p50Shift, `p90 shift ${p90Shift} should exceed p50 shift ${p50Shift}`);

  assert.ok(withRisk.regionalRisks.length > 0);
  assert.ok(withRisk.recommended.managementReserve > 0, 'discrete events belong in management reserve');
});

test('disabling a risk removes it from the model', () => {
  const curve = buildScurve({ total: 1_177_800, durationMonths: 6, shape: 'even', start: '2026-10-01' });
  const out = runReserveModel({
    ...BASE_INPUT,
    includeRegionalRisks: true,
    scurvePoints: curve.points,
    startDate: '2026-10-01',
    riskSettings: { disabled: ['shallow_rock', 'karst_void'] },
  });
  const ids = out.regionalRisks.map((r) => r.id);
  assert.ok(!ids.includes('shallow_rock'));
  assert.ok(!ids.includes('karst_void'));
  assert.ok(ids.length > 0, 'the rest of the register should remain');
});

test('escalation exposure follows the S-curve shape, not just the duration', () => {
  // Two jobs, same total and duration, different curve shapes. The
  // back-loaded one spends later and is exposed to more drift.
  const front = buildScurve({ total: 1_000_000, durationMonths: 12, shape: 'front' });
  const back = buildScurve({ total: 1_000_000, durationMonths: 12, shape: 'back' });

  const frontExposure = scurveExposure(front.points, 2);
  const backExposure = scurveExposure(back.points, 2);

  const weightedTime = (e) => e.reduce((s, p) => s + p.weight * p.timeMonths, 0);
  assert.ok(
    weightedTime(backExposure) > weightedTime(frontExposure) + 1,
    'a back-loaded job must carry materially more escalation exposure'
  );

  // Weights are a probability distribution.
  assert.ok(Math.abs(frontExposure.reduce((s, p) => s + p.weight, 0) - 1) < 1e-9);
});

test('index calibration recovers a known drift and refuses short series', () => {
  const points = [];
  let value = 100;
  for (let i = 0; i < 36; i++) {
    value *= Math.exp(0.004); // exactly 0.4% per month, no noise
    points.push({ period: new Date(Date.UTC(2023, i, 1)).toISOString().slice(0, 10), value });
  }
  const model = calibrateIndex(points);
  assert.ok(Math.abs(model.driftPerMonth - 0.004) < 1e-6, `drift ${model.driftPerMonth}`);
  assert.ok(model.volPerMonth < 1e-6, 'a noiseless series has no volatility');
  assert.ok(Math.abs(model.annualizedDriftPct - (Math.exp(0.048) - 1) * 100) < 0.01);

  assert.equal(calibrateIndex(points.slice(0, 3)), null, 'too short to calibrate');
  assert.equal(calibrateIndex([]), null);
});

test('PERT moments match the standard formulas', () => {
  const m = pertMoments(0.05, 0.18, 0.55);
  assert.ok(Math.abs(m.mean - (0.05 + 4 * 0.18 + 0.55) / 6) < 1e-12);
  assert.ok(Math.abs(m.sd - (0.55 - 0.05) / 6) < 1e-12);
  assert.equal(m.mode, 0.18);
  assert.ok(m.alpha > 1 && m.beta > 1);
  assert.equal(pertMoments(1, 2, 0), null, 'max below min is invalid');
});

test('the risk register scales its impact to the trades actually present', () => {
  const baseByTrade = { Earthwork: 300000, 'Asphalt/Paving': 400000 };
  const resolved = resolveRiskRegister(baseByTrade, 700000, {});
  const rock = resolved.find((r) => r.id === 'shallow_rock');
  // Rock is measured against excavation trades only, so Asphalt is excluded.
  assert.equal(rock.base, 300000);

  const permitting = resolved.find((r) => r.id === 'edwards_recharge_permitting');
  assert.equal(permitting.base, 700000, 'aquifer permitting applies to the whole job');

  // A job with no excavation at all should not carry rock risk.
  const pavingOnly = resolveRiskRegister({ 'Asphalt/Paving': 400000 }, 400000, {});
  assert.ok(!pavingOnly.some((r) => r.id === 'shallow_rock'));
});

test('every register entry is internally consistent', () => {
  for (const entry of REGIONAL_RISK_REGISTER) {
    assert.ok(entry.id && entry.label, 'needs an id and a label');
    assert.ok(entry.probability > 0 && entry.probability <= 1, `${entry.id} probability`);
    assert.ok(entry.min <= entry.mode && entry.mode <= entry.max, `${entry.id} impact range must be ordered`);
    assert.ok(entry.rationale && entry.rationale.length > 40, `${entry.id} must explain itself`);
  }
});

test('weather exposure tracks the season the work actually happens in', () => {
  const curve = buildScurve({ total: 1_000_000, durationMonths: 4, shape: 'even' });
  // Starting in April runs through the May/June rainfall peak; starting in
  // June runs through the dry midsummer.
  const spring = expectedWeatherDays(curve.points, '2027-04-01', 1);
  const summer = expectedWeatherDays(curve.points, '2027-06-01', 1);
  assert.equal(spring.status, 'ok');
  assert.ok(spring.expectedDays > summer.expectedDays, `spring ${spring.expectedDays} vs summer ${summer.expectedDays}`);
  assert.equal(expectedWeatherDays([], '2027-04-01', 1).status, 'no_schedule');
});

test('reserve drawdown releases contingency as the job completes', () => {
  const curve = buildScurve({ total: 1_000_000, durationMonths: 6, shape: 'even', start: '2026-10-01' });
  const drawdown = reserveDrawdown(curve.points, 120000);
  assert.equal(drawdown[0].reserveRemaining, 120000);
  assert.ok(Math.abs(drawdown.at(-1).reserveRemaining) < 1);
  for (let i = 1; i < drawdown.length; i++) {
    assert.ok(drawdown[i].reserveRemaining <= drawdown[i - 1].reserveRemaining + 1e-6, 'must be non-increasing');
  }
});

test('degenerate estimates are refused', () => {
  assert.equal(runReserveModel({ lineItems: [] }).status, 'no_line_items');
  assert.equal(
    runReserveModel({ ...BASE_INPUT, lineItems: [{ trade: 'Concrete', description: 'x', unit: 'LF', qty: 0, unit_price: 0, total: 0 }] }).status,
    'no_priced_lines'
  );
});

test('the quantile grid reconstructs the distribution', () => {
  const out = runReserveModel(BASE_INPUT);
  const grid = out.distribution.quantileGrid;
  assert.ok(grid.length > 100);
  // Monotone in q, and consistent with the separately reported percentiles.
  for (let i = 1; i < grid.length; i++) assert.ok(grid[i][1] >= grid[i - 1][1]);
  const nearest = (q) => grid.reduce((best, g) => (Math.abs(g[0] - q) < Math.abs(best[0] - q) ? g : best));
  assert.ok(Math.abs(nearest(0.8)[1] - out.distribution.percentiles.p80) / out.distribution.percentiles.p80 < 0.005);
});
