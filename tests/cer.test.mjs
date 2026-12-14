import assert from 'node:assert/strict';
import test from 'node:test';

import { fitAllCers, fitCer, predictFromCer } from '../lib/cer.mjs';

// Synthetic power law: total = 2 * qty^0.9 (economies of scale).
function powerLawObs(qtys, a = 2, b = 0.9) {
  return qtys.map((qty) => {
    const total = a * qty ** b;
    return { trade: 'Earthwork', itemKey: 'mass-excavation', unit: 'CY', quantity: qty, unitCost: total / qty };
  });
}

const target = { trade: 'Earthwork', itemKey: 'Mass excavation', unit: 'cy' };

test('recovers the coefficient and exponent of a clean power law', () => {
  const obs = powerLawObs([10, 50, 100, 200, 500, 1000, 2000]);
  const model = fitCer(obs, target);
  assert.equal(model.status, 'model');
  assert.ok(Math.abs(model.a - 2) < 0.05, `a=${model.a}`);
  assert.ok(Math.abs(model.b - 0.9) < 0.02, `b=${model.b}`);
  assert.ok(model.r2 > 0.99);
  assert.equal(model.scaleEffect, 'economies_of_scale');
});

test('refuses to fit with too few points', () => {
  const model = fitCer(powerLawObs([10, 100, 1000]), target);
  assert.equal(model.status, 'insufficient');
});

test('refuses to fit when quantity does not vary', () => {
  const obs = powerLawObs([100, 100, 100, 100, 100, 100]);
  const model = fitCer(obs, target);
  assert.equal(model.status, 'insufficient');
  assert.equal(model.reason, 'no_quantity_variation');
});

test('predicts total and flags extrapolation outside the observed range', () => {
  const model = fitCer(powerLawObs([10, 50, 100, 200, 500, 1000, 2000]), target);
  const inside = predictFromCer(model, 300);
  assert.ok(inside.withinRange);
  assert.ok(Math.abs(inside.total - 2 * 300 ** 0.9) / (2 * 300 ** 0.9) < 0.02);
  const outside = predictFromCer(model, 100000);
  assert.equal(outside.withinRange, false);
});

test('fitAllCers returns only groups with usable models', () => {
  const obs = [
    ...powerLawObs([10, 50, 100, 200, 500, 1000, 2000]),
    // A second group with too little data should be dropped.
    { trade: 'Concrete', itemKey: 'curb', unit: 'LF', quantity: 100, unitCost: 22 },
  ];
  const models = fitAllCers(obs);
  assert.equal(models.length, 1);
  assert.equal(models[0].itemKey, 'mass-excavation');
});
