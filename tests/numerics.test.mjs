import assert from 'node:assert/strict';
import test from 'node:test';

import {
  chiSquareCdf,
  chiSquarePValue,
  createRng,
  erf,
  gaussianLogLikelihood,
  normalCdf,
  normalQuantile,
  ols,
  quantileSorted,
  solveNormalEquations,
  thomasSolve,
} from '../lib/numerics.mjs';

test('erf matches known values', () => {
  assert.ok(Math.abs(erf(0)) < 1e-12);
  assert.ok(Math.abs(erf(1) - 0.8427007929497149) < 1e-9);
  assert.ok(Math.abs(erf(2) - 0.9953222650189527) < 1e-9);
  assert.ok(Math.abs(erf(-1) + 0.8427007929497149) < 1e-9);
});

test('normalCdf matches the standard table', () => {
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-12);
  assert.ok(Math.abs(normalCdf(1.96) - 0.9750021048517795) < 1e-9);
  assert.ok(Math.abs(normalCdf(-1.6448536269514722) - 0.05) < 1e-9);
});

test('normalQuantile inverts normalCdf', () => {
  for (const p of [0.001, 0.025, 0.1, 0.5, 0.8, 0.975, 0.999]) {
    const z = normalQuantile(p);
    assert.ok(Math.abs(normalCdf(z) - p) < 1e-10, `p=${p} round trip`);
  }
  assert.ok(Math.abs(normalQuantile(0.975) - 1.959963984540054) < 1e-9);
  assert.equal(normalQuantile(0), null);
  assert.equal(normalQuantile(1), null);
});

test('chi-square CDF and p-values match known values', () => {
  // Median of chi-square with 1 df is 0.4549; P(X <= 3.841) = 0.95 at df=1.
  assert.ok(Math.abs(chiSquareCdf(3.841458820694124, 1) - 0.95) < 1e-6);
  assert.ok(Math.abs(chiSquareCdf(5.991464547107979, 2) - 0.95) < 1e-6);
  assert.ok(Math.abs(chiSquarePValue(3.841458820694124, 1) - 0.05) < 1e-6);
  // A zero statistic never rejects.
  assert.equal(chiSquarePValue(0, 3), 1);
});

test('seeded RNG is reproducible and unbiased', () => {
  const a = createRng('estimate-42');
  const b = createRng('estimate-42');
  for (let i = 0; i < 50; i++) assert.equal(a.uniform(), b.uniform());

  const c = createRng('estimate-43');
  assert.notEqual(createRng('estimate-42').uniform(), c.uniform());

  // Normals should have roughly the right first two moments.
  const rng = createRng('moments');
  const draws = [];
  for (let i = 0; i < 200000; i++) draws.push(rng.normal());
  const mu = draws.reduce((s, v) => s + v, 0) / draws.length;
  const sd = Math.sqrt(draws.reduce((s, v) => s + (v - mu) ** 2, 0) / (draws.length - 1));
  assert.ok(Math.abs(mu) < 0.01, `mean ${mu}`);
  assert.ok(Math.abs(sd - 1) < 0.01, `sd ${sd}`);
});

test('thomasSolve solves a tridiagonal system', () => {
  // [ 2 -1  0 ] [x]   [1]
  // [-1  2 -1 ] [y] = [2]
  // [ 0 -1  2 ] [z]   [3]
  const x = thomasSolve([0, -1, -1], [2, 2, 2], [-1, -1, 0], [1, 2, 3]);
  // Exact solution: (2.5, 4, 3.5)
  assert.ok(Math.abs(x[0] - 2.5) < 1e-12);
  assert.ok(Math.abs(x[1] - 4) < 1e-12);
  assert.ok(Math.abs(x[2] - 3.5) < 1e-12);
});

test('thomasSolve rejects a singular system', () => {
  assert.equal(thomasSolve([0, 0], [0, 0], [0, 0], [1, 1]), null);
});

test('ols recovers known coefficients', () => {
  // y = 3 + 2*x1 - 1*x2, exactly.
  const X = [];
  const y = [];
  for (let i = 0; i < 20; i++) {
    const x1 = i;
    const x2 = (i * 7) % 5;
    X.push([1, x1, x2]);
    y.push(3 + 2 * x1 - x2);
  }
  const fit = ols(X, y);
  // Tolerance reflects the tiny Tikhonov term the solver adds for
  // conditioning; it biases coefficients by roughly the ridge scale.
  assert.ok(Math.abs(fit.beta[0] - 3) < 1e-6, `intercept ${fit.beta[0]}`);
  assert.ok(Math.abs(fit.beta[1] - 2) < 1e-6, `b1 ${fit.beta[1]}`);
  assert.ok(Math.abs(fit.beta[2] + 1) < 1e-6, `b2 ${fit.beta[2]}`);
  assert.ok(fit.r2 > 0.9999);
  assert.equal(fit.rank, 3);
});

test('rank-deficient designs drop the aliased column instead of failing', () => {
  // Third column is an exact copy of the second.
  const X = [];
  const y = [];
  for (let i = 0; i < 12; i++) {
    X.push([1, i, i]);
    y.push(5 + 2 * i);
  }
  const fit = ols(X, y);
  assert.equal(fit.rank, 2, 'one column must be detected as aliased');
  assert.equal(fit.dropped.length, 1);
  // Fitted values are still correct despite the redundancy.
  for (let i = 0; i < 12; i++) assert.ok(Math.abs(fit.fitted[i] - (5 + 2 * i)) < 1e-6);
});

test('solveNormalEquations reports rank on a singular matrix', () => {
  const result = solveNormalEquations([[1, 1], [1, 1]], [2, 2]);
  assert.equal(result.rank, 1);
  assert.equal(result.dropped.length, 1);
});

test('gaussianLogLikelihood is finite for a perfect fit', () => {
  const ll = gaussianLogLikelihood(0, 10);
  assert.ok(Number.isFinite(ll));
  // More residual means lower likelihood.
  assert.ok(gaussianLogLikelihood(1, 10) > gaussianLogLikelihood(100, 10));
});

test('quantileSorted interpolates like the standard definition', () => {
  const s = [1, 2, 3, 4];
  assert.equal(quantileSorted(s, 0), 1);
  assert.equal(quantileSorted(s, 1), 4);
  assert.ok(Math.abs(quantileSorted(s, 0.5) - 2.5) < 1e-12);
  assert.equal(quantileSorted([], 0.5), null);
});
