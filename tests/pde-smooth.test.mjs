import assert from 'node:assert/strict';
import test from 'node:test';

import { crankNicolsonSmooth, smoothSeries } from '../lib/pde-smooth.mjs';

const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;

test('zero-flux boundaries conserve the series mean exactly', () => {
  // This is the defining property of the discretisation: the spatial operator
  // rows sum to zero, so no dollars are created or destroyed by smoothing.
  const raw = [10, 40, 15, 8, 33, 21, 19, 27, 12, 30];
  for (const mode of ['constant', 'peak_aware']) {
    for (const strength of [0.2, 1, 5, 50]) {
      const out = crankNicolsonSmooth(raw, { strength, mode });
      assert.equal(out.status, 'ok');
      // Conservation is exact in the solver; the reported values are rounded
      // to 8 decimals, so compare against that rounding, not against zero.
      assert.ok(
        Math.abs(mean(out.values) - mean(raw)) < 1e-7,
        `mode=${mode} strength=${strength} drifted to ${mean(out.values)}`
      );
      // The un-rounded diagnostic is the real conservation check.
      assert.ok(
        Math.abs(out.diagnostics.meanDriftPct) < 1e-9,
        `mode=${mode} strength=${strength} drift ${out.diagnostics.meanDriftPct}%`
      );
    }
  }
});

test('smoothing reduces curvature and never increases it', () => {
  const raw = [5, 25, 6, 24, 7, 23, 8, 22, 9, 21];
  const out = crankNicolsonSmooth(raw, { strength: 2, mode: 'constant' });
  assert.ok(out.diagnostics.roughnessAfter < out.diagnostics.roughnessBefore);
  assert.ok(out.diagnostics.roughnessReductionPct > 50);
});

test('unconditional stability: a huge diffusion number does not blow up', () => {
  // An explicit scheme diverges for r > 1/2. Crank-Nicolson must not, at any r.
  // Note it is A-stable but NOT L-stable, so it does not preserve a discrete
  // maximum principle at large per-step r — it can ring. What must always hold
  // is that the solution stays bounded and converges to the conserved mean.
  const raw = [0, 100, 0, 100, 0, 100, 0, 100];
  const out = crankNicolsonSmooth(raw, { strength: 5000, steps: 4, mode: 'constant' });
  assert.equal(out.status, 'ok');
  for (const v of out.values) assert.ok(Number.isFinite(v), 'value diverged');
  assert.ok(Math.abs(mean(out.values) - 50) < 1e-6, 'mean must still be conserved');
  // Long diffusion time flattens everything to the mean.
  for (const v of out.values) assert.ok(Math.abs(v - 50) < 1, `value ${v} did not flatten`);
});

test('step count is raised automatically to keep large strengths from ringing', () => {
  // Requesting 4 steps at strength 5000 would put r = 1250 per step, where the
  // amplification factor approaches -1 and high-frequency content oscillates
  // instead of decaying. The solver must override the request.
  const out = crankNicolsonSmooth([0, 100, 0, 100, 0, 100, 0, 100], { strength: 5000, steps: 4 });
  assert.ok(out.diagnostics.steps > 4, 'steps should have been raised');
  assert.ok(out.diagnostics.diffusionNumberPerStep <= 1.5 + 1e-9, 'per-step diffusion number must be capped');
});

test('peak-aware diffusion preserves a genuine spike that constant diffusion destroys', () => {
  const raw = [10, 12, 11, 13, 12, 60, 13, 12, 14, 13, 12, 11];
  const constant = crankNicolsonSmooth(raw, { strength: 2, mode: 'constant' });
  const peak = crankNicolsonSmooth(raw, { strength: 2, mode: 'peak_aware' });

  const peakHeight = (v) => Math.max(...v);
  assert.ok(peakHeight(constant.values) < 35, 'constant diffusion should smear the spike');
  assert.ok(peakHeight(peak.values) > 50, 'peak-aware diffusion should keep the spike');

  // Away from the spike, peak-aware still smooths the noise floor.
  const floorRoughness = (v) => {
    const seg = v.slice(0, 5);
    let s = 0;
    for (let i = 1; i < seg.length - 1; i++) s += (seg[i + 1] - 2 * seg[i] + seg[i - 1]) ** 2;
    return s;
  };
  assert.ok(floorRoughness(peak.values) < floorRoughness(raw), 'noise floor should still be smoothed');
});

test('a straight line is unchanged away from the boundaries', () => {
  // The Laplacian of a ramp is zero, so the interior does not move. The ENDS
  // do: a zero-flux boundary forces the gradient to zero there, so the ramp
  // flattens at each end and that influence spreads inward over a diffusion
  // length of sqrt(2*strength) samples. With strength 0.5 that is one sample,
  // so a long grid's middle must stay put.
  const raw = Array.from({ length: 24 }, (_, i) => i + 1);
  const out = crankNicolsonSmooth(raw, { strength: 0.5, mode: 'constant' });
  // The boundary's influence decays like a Gaussian tail, so it is small but
  // not zero a few samples in; require it to be negligible in the middle half.
  for (let i = 6; i < raw.length - 6; i++) {
    assert.ok(Math.abs(out.values[i] - raw[i]) < 1e-6, `interior node ${i} moved to ${out.values[i]}`);
  }
  // Even at the quarter points the distortion is well under a tenth of a step.
  for (let i = 3; i < raw.length - 3; i++) {
    assert.ok(Math.abs(out.values[i] - raw[i]) < 0.01, `node ${i} moved to ${out.values[i]}`);
  }
  assert.ok(Math.abs(mean(out.values) - mean(raw)) < 1e-7);
});

test('zero strength is an exact no-op', () => {
  const raw = [3, 1, 4, 1, 5];
  const out = crankNicolsonSmooth(raw, { strength: 0 });
  assert.deepEqual(out.values, raw);
  assert.equal(out.diagnostics.applied, false);
});

test('degenerate inputs are refused rather than guessed at', () => {
  assert.equal(crankNicolsonSmooth([]).status, 'invalid');
  assert.equal(crankNicolsonSmooth([1, NaN, 3]).status, 'invalid');
  assert.equal(crankNicolsonSmooth([1, 2, 3], { strength: -1 }).status, 'invalid');
  // Too short to have curvature: returned untouched, not errored.
  const short = crankNicolsonSmooth([1, 2]);
  assert.equal(short.status, 'ok');
  assert.equal(short.diagnostics.applied, false);
});

test('reported bandwidth matches the diffusion identity', () => {
  // Linear diffusion of total r is a Gaussian blur of sd sqrt(2r) samples.
  const out = crankNicolsonSmooth([1, 2, 3, 4, 5], { strength: 8, mode: 'constant' });
  assert.ok(Math.abs(out.diagnostics.equivalentGaussianBandwidthSamples - 4) < 1e-6);
});

test('smoothSeries keeps period labels and exposes the raw value', () => {
  const points = [
    { period: '2026-01-01', value: 100 },
    { period: '2026-02-01', value: 130 },
    { period: '2026-03-01', value: 105 },
    { period: '2026-04-01', value: 125 },
  ];
  const out = smoothSeries(points, { strength: 1 });
  assert.equal(out.status, 'ok');
  assert.equal(out.points.length, 4);
  assert.equal(out.points[0].period, '2026-01-01');
  assert.equal(out.points[1].raw, 130);
  assert.ok(Math.abs(mean(out.points.map((p) => p.value)) - mean(points.map((p) => p.value))) < 1e-9);
});
