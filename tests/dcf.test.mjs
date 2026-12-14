import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildProjectCashFlows,
  computeWacc,
  mirr,
  terminalValue,
  valuateProject,
  xirr,
  xnpv,
} from '../lib/dcf.mjs';
import { buildScurve } from '../lib/scurve.mjs';

test('xnpv matches the closed form', () => {
  const flows = [
    { date: '2026-01-01', amount: -1000 },
    { date: '2027-01-01', amount: 1100 },
  ];
  assert.ok(Math.abs(xnpv(0.1, flows)) < 1e-6, 'a 10% return discounts to zero at 10%');
  assert.ok(Math.abs(xnpv(0, flows) - 100) < 1e-9);
  // Discounting at a higher rate must reduce the present value.
  assert.ok(xnpv(0.2, flows) < xnpv(0.1, flows));
});

test('xirr recovers a known rate', () => {
  const simple = [{ date: '2026-01-01', amount: -1000 }, { date: '2027-01-01', amount: 1100 }];
  const r = xirr(simple);
  assert.equal(r.status, 'ok');
  assert.ok(Math.abs(r.irr - 0.1) < 1e-6, `irr ${r.irr}`);

  // Two-period case whose root solves 700x^2 + 500x - 1000 = 0, x = 1/(1+r).
  const twoPeriod = [
    { date: '2026-01-01', amount: -1000 },
    { date: '2027-01-01', amount: 500 },
    { date: '2028-01-01', amount: 700 },
  ];
  const exactX = (-500 + Math.sqrt(500 * 500 + 4 * 700 * 1000)) / (2 * 700);
  const exactRate = 1 / exactX - 1;
  const r2 = xirr(twoPeriod);
  assert.ok(Math.abs(r2.irr - exactRate) < 1e-6, `irr ${r2.irr} vs exact ${exactRate}`);
  // And the NPV at the returned IRR must be zero.
  assert.ok(Math.abs(xnpv(r2.irr, twoPeriod)) < 1e-4);
});

test('xirr refuses when there is no sign change instead of inventing a rate', () => {
  const allPositive = [{ date: '2026-01-01', amount: 100 }, { date: '2027-01-01', amount: 100 }];
  const result = xirr(allPositive);
  assert.equal(result.status, 'undefined');
  assert.equal(result.irr, null);

  const allNegative = [{ date: '2026-01-01', amount: -100 }, { date: '2027-01-01', amount: -100 }];
  assert.equal(xirr(allNegative).irr, null);
});

test('xirr flags a schedule where the rate may not be unique', () => {
  // Sign pattern - + - admits multiple roots; the result must say so.
  const flows = [
    { date: '2026-01-01', amount: -1000 },
    { date: '2027-01-01', amount: 2600 },
    { date: '2028-01-01', amount: -1650 },
  ];
  const result = xirr(flows);
  assert.ok(result.signChanges > 1);
  assert.equal(result.unique, false);
  assert.ok(result.note && result.note.includes('may not be unique'));
});

test('mirr differs from irr and avoids the reinvestment assumption', () => {
  const flows = [
    { date: '2026-01-01', amount: -1000 },
    { date: '2027-01-01', amount: 600 },
    { date: '2028-01-01', amount: 700 },
  ];
  const m = mirr(flows, { financeRate: 0.08, reinvestRate: 0.05 });
  const i = xirr(flows).irr;
  assert.ok(Number.isFinite(m));
  // Reinvesting below the IRR must yield a modified rate below the IRR.
  assert.ok(m < i, `mirr ${m} should sit below irr ${i}`);
});

test('WACC weights equity and after-tax debt correctly', () => {
  const w = computeWacc({
    equityValue: 70,
    debtValue: 30,
    riskFreeRate: 0.042,
    beta: 1.1,
    equityRiskPremium: 0.055,
    costOfDebt: 0.085,
    taxRate: 0.21,
  });
  assert.equal(w.status, 'ok');
  // CAPM: 0.042 + 1.1 * 0.055 = 0.1025
  assert.ok(Math.abs(w.costOfEquity - 0.1025) < 1e-9);
  // After-tax debt: 0.085 * 0.79 = 0.06715
  assert.ok(Math.abs(w.costOfDebtAfterTax - 0.06715) < 1e-9);
  // WACC: 0.7 * 0.1025 + 0.3 * 0.06715
  assert.ok(Math.abs(w.wacc - (0.7 * 0.1025 + 0.3 * 0.06715)) < 1e-9);
});

test('the Fisher relation converts nominal WACC to real', () => {
  const w = computeWacc({ equityValue: 1, debtValue: 0, costOfEquity: 0.1, inflationRate: 0.025 });
  const expected = 1.1 / 1.025 - 1;
  // Reported rates are rounded to six decimals.
  assert.ok(Math.abs(w.realWacc - expected) < 1e-6, `real ${w.realWacc} vs ${expected}`);
  assert.ok(w.realWacc < w.nominalWacc);
});

test('WACC rejects an impossible capital structure', () => {
  assert.equal(computeWacc({ equityValue: 0, debtValue: 0, costOfEquity: 0.1 }).status, 'invalid');
  assert.equal(computeWacc({ equityValue: 1 }).status, 'invalid', 'needs cost of equity or CAPM inputs');
});

test('terminal value matches Gordon growth and refuses g >= r', () => {
  const tv = terminalValue({ method: 'gordon', finalCashFlow: 100, growthRate: 0.02, discountRate: 0.1 });
  // 100 * 1.02 / 0.08 = 1275
  assert.ok(Math.abs(tv.value - 1275) < 1e-6);

  const bad = terminalValue({ method: 'gordon', finalCashFlow: 100, growthRate: 0.12, discountRate: 0.1 });
  assert.equal(bad.status, 'invalid', 'growth at or above the discount rate implies infinite value');

  const perp = terminalValue({ method: 'perpetuity', finalCashFlow: 100, discountRate: 0.1 });
  assert.ok(Math.abs(perp.value - 1000) < 1e-9);

  const exit = terminalValue({ method: 'exit_multiple', metric: 250, multiple: 6 });
  assert.ok(Math.abs(exit.value - 1500) < 1e-9);
});

/* ------------------------------------------------------------------ *
 * Project cash flows
 * ------------------------------------------------------------------ */

function demoCashFlows(overrides = {}) {
  const curve = buildScurve({ total: 2_400_000, durationMonths: 7, shape: 'front', start: '2026-09-01' });
  return buildProjectCashFlows({
    scurvePoints: curve.points,
    total: 2_400_000,
    costTotal: 2_400_000 * 0.91,
    start: '2026-09-01',
    retainagePct: 0.1,
    paymentLagDays: 45,
    retentionReleaseDays: 180,
    ...overrides,
  });
}

test('project cash flows balance and hold the right retainage', () => {
  const cf = demoCashFlows();
  assert.equal(cf.status, 'ok');

  const revenue = cf.schedule.filter((f) => f.kind !== 'cost').reduce((s, f) => s + f.amount, 0);
  assert.ok(Math.abs(revenue - 2_400_000) < 1, `revenue collected ${revenue}`);
  assert.ok(Math.abs(cf.retainageHeld - 240_000) < 1, `retainage ${cf.retainageHeld}`);
  assert.ok(Math.abs(cf.nominalProfit - 2_400_000 * 0.09) < 1);

  // Cash goes out before it comes in, so exposure must be negative.
  assert.ok(cf.peakCashExposure < 0);
  assert.ok(cf.peakExposureDate);
});

test('retainage is released after the last billing, not with it', () => {
  const cf = demoCashFlows();
  const release = cf.schedule.find((f) => f.kind === 'retainage');
  const lastCost = cf.schedule.filter((f) => f.kind === 'cost').at(-1);
  assert.ok(release, 'a retainage release flow must exist');
  assert.ok(new Date(release.date) > new Date(lastCost.date));
});

test('carry cost is the profit lost to waiting for payment', () => {
  const cf = demoCashFlows();
  const v = valuateProject(cf, { discountRate: 0.12 });
  assert.equal(v.status, 'ok');

  // NPV must be below nominal profit, because every dollar arrives late.
  assert.ok(v.npv < v.nominalProfit);
  assert.ok(Math.abs(v.carryCost - (v.nominalProfit - v.npv)) < 0.01);
  assert.ok(v.carryCost > 0);
  assert.ok(v.npvMarginPct < v.nominalMarginPct);
});

test('worse payment terms strictly reduce the value of the same job', () => {
  const fast = valuateProject(demoCashFlows({ retainagePct: 0.05, paymentLagDays: 30, retentionReleaseDays: 60 }), { discountRate: 0.12 });
  const slow = valuateProject(demoCashFlows({ retainagePct: 0.1, paymentLagDays: 60, retentionReleaseDays: 365 }), { discountRate: 0.12 });

  assert.ok(slow.npv < fast.npv, 'slower terms must be worth less');
  assert.ok(slow.carryCost > fast.carryCost);
  // Same nominal profit either way — that is the entire point of the analysis.
  assert.ok(Math.abs(slow.nominalProfit - fast.nominalProfit) < 1);
});

test('a zero discount rate leaves nominal profit intact', () => {
  const v = valuateProject(demoCashFlows(), { discountRate: 0 });
  // Individual flows are rounded to the cent, so a few cents accumulate.
  assert.ok(Math.abs(v.npv - v.nominalProfit) < 0.05, `npv ${v.npv} vs ${v.nominalProfit}`);
  assert.ok(Math.abs(v.carryCost) < 0.05);
});

test('invalid cash-flow inputs are rejected', () => {
  assert.equal(buildProjectCashFlows({ scurvePoints: [], total: 100, costTotal: 90, start: '2026-01-01' }).status, 'invalid');
  assert.equal(demoCashFlows({ total: 0 }).status, 'invalid');
  assert.equal(demoCashFlows({ start: 'not-a-date' }).status, 'invalid');
  assert.equal(valuateProject(demoCashFlows(), {}).status, 'invalid');
});
