import { round } from './numerics.mjs';

/**
 * Discounted cash-flow valuation for construction work (pure, dependency-free).
 *
 * WHY A SUBCONTRACTOR NEEDS THIS
 * ------------------------------
 * A site work subcontractor does not get paid when the work is done. Pay
 * applications go in monthly, the GC pays on net-30 to net-60, and 5-10% is
 * held as retainage until the whole job closes out — often months after NGU's
 * scope finished. Meanwhile payroll, fuel, and material are cash out the door
 * in the week they are incurred.
 *
 * The result is that a bid's headline margin is not its economics. A 9% margin
 * job with 10% retainage released nine months late, financed at a 12% cost of
 * capital, can net less than a 7% margin job that pays on time. Nothing else
 * in this platform can see that; the estimate sheet shows both as a percentage.
 * This module turns a bid into a dated cash-flow schedule and values it.
 *
 * WHAT IS COMPUTED
 * ----------------
 *   - WACC from the capital structure, with CAPM cost of equity, and the
 *     Fisher conversion to a real rate when cash flows are in today's dollars.
 *   - XNPV on dated flows (actual/365 day count), not period-index NPV, so
 *     retainage released on a specific date is discounted by the real elapsed
 *     time rather than a rounded number of periods.
 *   - IRR by Newton-Raphson with a bisection fallback and bracketing. IRR is
 *     ill-defined for flows that change sign more than once; that case is
 *     detected and reported rather than returning whichever root converged.
 *   - MIRR, which unlike IRR does not assume interim cash is reinvested at the
 *     IRR itself — the standard fix for IRR's reinvestment fiction.
 *   - Discounted payback, peak cash exposure, and the financing carry.
 *   - Terminal value by Gordon growth, exit multiple, or flat perpetuity —
 *     used for valuing a recurring relationship (an annual paving contract, a
 *     GC that feeds steady work), not a single job.
 */

const DAYS_PER_YEAR = 365;

function toDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') return new Date(value);
  if (typeof value !== 'string' || !value) return null;
  const d = new Date(value.length <= 10 ? `${value}T00:00:00Z` : value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function yearFraction(from, to) {
  return (to.getTime() - from.getTime()) / (86_400_000 * DAYS_PER_YEAR);
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 86_400_000);
}

function addMonthsUtc(date, months) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

/* ------------------------------------------------------------------ *
 * Cost of capital
 * ------------------------------------------------------------------ */

/**
 * Weighted average cost of capital.
 *
 *   Re   = rf + beta * ERP                (CAPM, when not supplied directly)
 *   WACC = E/V * Re + D/V * Rd * (1 - t)
 *
 * The debt term is after-tax because interest is deductible; equity is not.
 *
 * @param {{
 *   equityValue?: number, debtValue?: number,
 *   costOfEquity?: number, riskFreeRate?: number, beta?: number, equityRiskPremium?: number,
 *   costOfDebt?: number, taxRate?: number, inflationRate?: number,
 * }} input
 */
export function computeWacc(input = {}) {
  const equity = Math.max(0, Number(input.equityValue ?? 1));
  const debt = Math.max(0, Number(input.debtValue ?? 0));
  const v = equity + debt;
  if (!(v > 0)) return { status: 'invalid', reason: 'capital_structure_must_be_positive' };

  let costOfEquity = Number(input.costOfEquity);
  let equityMethod = 'supplied';
  if (!Number.isFinite(costOfEquity)) {
    const rf = Number(input.riskFreeRate);
    const beta = Number(input.beta);
    const erp = Number(input.equityRiskPremium);
    if (![rf, beta, erp].every(Number.isFinite)) {
      return { status: 'invalid', reason: 'need_costOfEquity_or_capm_inputs' };
    }
    costOfEquity = rf + beta * erp;
    equityMethod = 'capm';
  }

  const costOfDebt = Number(input.costOfDebt ?? 0);
  const taxRate = Math.min(0.99, Math.max(0, Number(input.taxRate ?? 0)));
  if (!Number.isFinite(costOfDebt)) return { status: 'invalid', reason: 'costOfDebt_must_be_numeric' };

  const we = equity / v;
  const wd = debt / v;
  const afterTaxDebt = costOfDebt * (1 - taxRate);
  const nominal = we * costOfEquity + wd * afterTaxDebt;

  // Fisher: a real rate for cash flows expressed in today's dollars.
  const inflation = Number(input.inflationRate);
  const real = Number.isFinite(inflation) && inflation > -1
    ? (1 + nominal) / (1 + inflation) - 1
    : null;

  return {
    status: 'ok',
    wacc: round(nominal, 6),
    nominalWacc: round(nominal, 6),
    realWacc: real === null ? null : round(real, 6),
    costOfEquity: round(costOfEquity, 6),
    costOfDebtAfterTax: round(afterTaxDebt, 6),
    equityWeight: round(we, 4),
    debtWeight: round(wd, 4),
    taxRate: round(taxRate, 4),
    equityMethod,
    inflationRate: Number.isFinite(inflation) ? round(inflation, 6) : null,
  };
}

/* ------------------------------------------------------------------ *
 * NPV / IRR on dated flows
 * ------------------------------------------------------------------ */

function normalizeFlows(flows) {
  const list = [];
  for (const f of Array.isArray(flows) ? flows : []) {
    const date = toDate(f?.date);
    const amount = Number(f?.amount);
    if (!date || !Number.isFinite(amount)) continue;
    list.push({ date, amount, label: f?.label ?? null });
  }
  list.sort((a, b) => a.date.getTime() - b.date.getTime());
  return list;
}

/**
 * Present value of dated flows at an annual rate, discounted actual/365.
 *
 * `anchorDate` sets the date the value is expressed as of. It defaults to the
 * first flow, which is the usual convention, but MUST be given explicitly when
 * comparing or combining two schedules that begin on different dates —
 * otherwise each is discounted from its own origin and the two present values
 * are denominated at different points in time, which makes adding them
 * meaningless.
 */
export function xnpv(rate, flows, { anchorDate } = {}) {
  const list = normalizeFlows(flows);
  if (list.length === 0) return null;
  if (!Number.isFinite(rate) || rate <= -1) return null;
  const t0 = anchorDate ? toDate(anchorDate) : list[0].date;
  if (!t0) return null;
  let pv = 0;
  for (const f of list) {
    pv += f.amount / (1 + rate) ** yearFraction(t0, f.date);
  }
  return pv;
}

/** Derivative of xnpv with respect to the rate — used by Newton-Raphson. */
function dxnpv(rate, list, t0) {
  let d = 0;
  for (const f of list) {
    const t = yearFraction(t0, f.date);
    if (t === 0) continue;
    d += (-t * f.amount) / (1 + rate) ** (t + 1);
  }
  return d;
}

/**
 * Internal rate of return on dated flows.
 *
 * Newton-Raphson converges fast but can run off to a nonsense root on the
 * irregular, sign-flipping schedules construction produces, so: the sign
 * changes are counted first, the root is bracketed by scan, and bisection
 * takes over whenever Newton leaves the bracket. When there is no sign change
 * at all — a job that never goes cash-negative, or never goes positive — there
 * is no IRR and null is returned with a reason instead of a fabricated number.
 */
export function xirr(flows, { guess = 0.1, tolerance = 1e-9, maxIterations = 100 } = {}) {
  const list = normalizeFlows(flows);
  if (list.length < 2) return { status: 'invalid', reason: 'need_at_least_two_flows', irr: null };

  const hasPositive = list.some((f) => f.amount > 0);
  const hasNegative = list.some((f) => f.amount < 0);
  if (!hasPositive || !hasNegative) {
    return { status: 'undefined', reason: 'no_sign_change_in_cash_flows', irr: null };
  }

  // Descartes' rule: more than one sign change means possibly multiple roots.
  let signChanges = 0;
  let lastSign = 0;
  for (const f of list) {
    const s = Math.sign(f.amount);
    if (s === 0) continue;
    if (lastSign !== 0 && s !== lastSign) signChanges++;
    lastSign = s;
  }

  const t0 = list[0].date;
  const f = (r) => {
    let pv = 0;
    for (const flow of list) pv += flow.amount / (1 + r) ** yearFraction(t0, flow.date);
    return pv;
  };

  // Bracket by scanning a wide range of plausible rates.
  let lo = null;
  let hi = null;
  let prevRate = -0.9999;
  let prevValue = f(prevRate);
  for (let r = -0.99; r <= 100; r = r < 1 ? r + 0.01 : r * 1.5) {
    const v = f(r);
    if (Number.isFinite(v) && Number.isFinite(prevValue) && v * prevValue < 0) {
      lo = prevRate;
      hi = r;
      break;
    }
    prevRate = r;
    prevValue = v;
  }
  if (lo === null) return { status: 'not_bracketed', reason: 'no_root_in_scanned_range', irr: null, signChanges };

  let rate = Number.isFinite(guess) && guess > lo && guess < hi ? guess : (lo + hi) / 2;
  let fLo = f(lo);

  for (let i = 0; i < maxIterations; i++) {
    const value = f(rate);
    if (Math.abs(value) < tolerance) {
      return {
        status: 'ok',
        irr: round(rate, 8),
        iterations: i,
        signChanges,
        unique: signChanges <= 1,
        note: signChanges > 1 ? 'multiple sign changes — IRR may not be unique; prefer NPV or MIRR' : null,
      };
    }
    // Maintain the bracket.
    if (value * fLo < 0) hi = rate;
    else { lo = rate; fLo = value; }

    const slope = dxnpv(rate, list, t0);
    let next = Number.isFinite(slope) && slope !== 0 ? rate - value / slope : NaN;
    // Fall back to bisection whenever Newton leaves the bracket.
    if (!Number.isFinite(next) || next <= lo || next >= hi) next = (lo + hi) / 2;
    if (Math.abs(next - rate) < tolerance) rate = next;
    rate = next;
  }

  return {
    status: 'ok',
    irr: round(rate, 8),
    iterations: maxIterations,
    signChanges,
    unique: signChanges <= 1,
    converged: false,
    note: 'hit iteration cap; value is the best bracketed estimate',
  };
}

/**
 * Modified IRR: negatives financed at `financeRate`, positives reinvested at
 * `reinvestRate`. Avoids IRR's assumption that interim cash earns the IRR.
 */
export function mirr(flows, { financeRate, reinvestRate }) {
  const list = normalizeFlows(flows);
  if (list.length < 2) return null;
  const fr = Number(financeRate);
  const rr = Number(reinvestRate);
  if (!Number.isFinite(fr) || !Number.isFinite(rr)) return null;

  const t0 = list[0].date;
  const tn = list[list.length - 1].date;
  const horizon = yearFraction(t0, tn);
  if (!(horizon > 0)) return null;

  let pvNegative = 0;
  let fvPositive = 0;
  for (const f of list) {
    const t = yearFraction(t0, f.date);
    if (f.amount < 0) pvNegative += f.amount / (1 + fr) ** t;
    else fvPositive += f.amount * (1 + rr) ** (horizon - t);
  }
  if (pvNegative === 0) return null;
  return round((fvPositive / -pvNegative) ** (1 / horizon) - 1, 8);
}

/* ------------------------------------------------------------------ *
 * Terminal value
 * ------------------------------------------------------------------ */

/**
 * Value of cash flows beyond the explicit forecast.
 *
 * @param {{
 *   method?: 'gordon'|'exit_multiple'|'perpetuity',
 *   finalCashFlow?: number, growthRate?: number, discountRate?: number,
 *   metric?: number, multiple?: number,
 * }} input
 */
export function terminalValue(input = {}) {
  const method = input.method ?? 'gordon';

  if (method === 'exit_multiple') {
    const metric = Number(input.metric);
    const multiple = Number(input.multiple);
    if (!Number.isFinite(metric) || !Number.isFinite(multiple)) {
      return { status: 'invalid', reason: 'exit_multiple_needs_metric_and_multiple' };
    }
    return { status: 'ok', method, value: round(metric * multiple, 2), metric: round(metric, 2), multiple: round(multiple, 4) };
  }

  const cf = Number(input.finalCashFlow);
  const r = Number(input.discountRate);
  if (!Number.isFinite(cf) || !Number.isFinite(r)) {
    return { status: 'invalid', reason: 'need_finalCashFlow_and_discountRate' };
  }

  if (method === 'perpetuity') {
    if (!(r > 0)) return { status: 'invalid', reason: 'discount_rate_must_be_positive' };
    return { status: 'ok', method, value: round(cf / r, 2), impliedGrowth: 0 };
  }

  // Gordon growth: TV = CF * (1 + g) / (r - g), valid only when g < r.
  const g = Number(input.growthRate ?? 0);
  if (!Number.isFinite(g)) return { status: 'invalid', reason: 'growthRate_must_be_numeric' };
  if (g >= r) {
    return {
      status: 'invalid',
      reason: 'growth_must_be_below_discount_rate',
      detail: 'A perpetual growth rate at or above the discount rate implies infinite value.',
      growthRate: round(g, 6),
      discountRate: round(r, 6),
    };
  }
  return {
    status: 'ok',
    method: 'gordon',
    value: round((cf * (1 + g)) / (r - g), 2),
    growthRate: round(g, 6),
    discountRate: round(r, 6),
  };
}

/* ------------------------------------------------------------------ *
 * Project cash-flow construction
 * ------------------------------------------------------------------ */

/**
 * Turn an S-curve into the cash flows a subcontractor actually experiences.
 *
 * Costs land in the month the work happens (payroll and fuel do not wait).
 * Revenue is a pay application for that month's work, billed at month end,
 * paid `paymentLagDays` later, less `retainagePct` withheld. The accumulated
 * retainage is released `retentionReleaseDays` after the final billing.
 *
 * This gap — cost now, revenue in 30-60 days, retainage in 6-12 months — is
 * the entire reason a profitable subcontractor can still run out of money.
 *
 * @param {{
 *   scurvePoints: Array<{month:number, period:number, cumulative:number}>,
 *   total: number,
 *   costTotal: number,
 *   start: string|Date,
 *   retainagePct?: number,
 *   paymentLagDays?: number,
 *   retentionReleaseDays?: number,
 *   mobilizationCost?: number,
 * }} input
 */
export function buildProjectCashFlows(input) {
  const points = Array.isArray(input?.scurvePoints) ? input.scurvePoints.filter((p) => p.month > 0) : [];
  const revenueTotal = Number(input?.total);
  const costTotal = Number(input?.costTotal);
  const start = toDate(input?.start);

  if (!points.length) return { status: 'invalid', reason: 'no_scurve_points' };
  if (!Number.isFinite(revenueTotal) || revenueTotal <= 0) return { status: 'invalid', reason: 'total_must_be_positive' };
  if (!Number.isFinite(costTotal) || costTotal < 0) return { status: 'invalid', reason: 'costTotal_must_be_non_negative' };
  if (!start) return { status: 'invalid', reason: 'start_date_required' };

  const retainage = Math.min(0.5, Math.max(0, Number(input?.retainagePct ?? 0.1)));
  const lagDays = Math.max(0, Math.floor(Number(input?.paymentLagDays ?? 45)));
  const releaseDays = Math.max(0, Math.floor(Number(input?.retentionReleaseDays ?? 180)));
  const mobilization = Math.max(0, Number(input?.mobilizationCost ?? 0));

  const curveTotal = points.reduce((s, p) => s + (Number(p.period) || 0), 0);
  if (!(curveTotal > 0)) return { status: 'invalid', reason: 'scurve_has_no_spend' };

  const flows = [];
  if (mobilization > 0) flows.push({ date: start, amount: -mobilization, label: 'Mobilization', kind: 'cost' });

  let retainageHeld = 0;
  let lastBilling = start;

  for (const p of points) {
    const fraction = (Number(p.period) || 0) / curveTotal;
    const monthEnd = addMonthsUtc(start, Number(p.month));

    // Cost is incurred as the work is performed.
    const cost = costTotal * fraction;
    if (cost > 0) {
      flows.push({ date: monthEnd, amount: -round(cost, 2), label: `Month ${p.month} cost`, kind: 'cost' });
    }

    // Billing for that month, less retainage, received after the payment lag.
    const billed = revenueTotal * fraction;
    const withheld = billed * retainage;
    retainageHeld += withheld;
    const received = billed - withheld;
    const paidOn = addDays(monthEnd, lagDays);
    if (received > 0) {
      flows.push({ date: paidOn, amount: round(received, 2), label: `Month ${p.month} payment`, kind: 'revenue' });
    }
    lastBilling = monthEnd;
  }

  if (retainageHeld > 0) {
    flows.push({
      date: addDays(lastBilling, releaseDays),
      amount: round(retainageHeld, 2),
      label: 'Retainage release',
      kind: 'retainage',
    });
  }

  flows.sort((a, b) => a.date.getTime() - b.date.getTime());

  // Running balance -> peak exposure (the most cash the job ever ties up).
  let balance = 0;
  let peakExposure = 0;
  let peakDate = null;
  const schedule = flows.map((f) => {
    balance += f.amount;
    if (balance < peakExposure) {
      peakExposure = balance;
      peakDate = f.date;
    }
    return {
      date: f.date.toISOString().slice(0, 10),
      amount: round(f.amount, 2),
      label: f.label,
      kind: f.kind,
      balance: round(balance, 2),
    };
  });

  return {
    status: 'ok',
    flows: flows.map((f) => ({ date: f.date, amount: f.amount, label: f.label, kind: f.kind })),
    schedule,
    revenueTotal: round(revenueTotal, 2),
    costTotal: round(costTotal + mobilization, 2),
    nominalProfit: round(revenueTotal - costTotal - mobilization, 2),
    retainageHeld: round(retainageHeld, 2),
    retainagePct: round(retainage, 4),
    paymentLagDays: lagDays,
    retentionReleaseDays: releaseDays,
    peakCashExposure: round(peakExposure, 2),
    peakExposureDate: peakDate ? peakDate.toISOString().slice(0, 10) : null,
    firstFlow: schedule[0]?.date ?? null,
    lastFlow: schedule.at(-1)?.date ?? null,
  };
}

/**
 * Full valuation of a project cash-flow schedule.
 *
 * The headline number is `carryCostPct`: how much of the nominal margin is
 * consumed purely by waiting to be paid. That is the figure that changes
 * behaviour — it turns "we made 9%" into "we made 9% and financing gave 1.8%
 * of it back".
 */
export function valuateProject(cashFlows, { discountRate, financeRate, reinvestRate } = {}) {
  if (!cashFlows || cashFlows.status !== 'ok') {
    return { status: 'invalid', reason: cashFlows?.reason ?? 'invalid_cash_flows' };
  }
  const rate = Number(discountRate);
  if (!Number.isFinite(rate) || rate <= -1) return { status: 'invalid', reason: 'discount_rate_required' };

  const flows = cashFlows.flows;
  const npv = xnpv(rate, flows);
  const irrResult = xirr(flows);
  const modified = mirr(flows, {
    financeRate: Number.isFinite(Number(financeRate)) ? Number(financeRate) : rate,
    reinvestRate: Number.isFinite(Number(reinvestRate)) ? Number(reinvestRate) : rate,
  });

  // Discounted payback: when cumulative discounted cash first turns positive.
  const t0 = flows[0]?.date;
  let cumulative = 0;
  let paybackDate = null;
  for (const f of flows) {
    cumulative += f.amount / (1 + rate) ** yearFraction(t0, f.date);
    if (cumulative >= 0 && !paybackDate) paybackDate = f.date;
  }

  const nominalProfit = cashFlows.nominalProfit;
  const carryCost = nominalProfit - (npv ?? 0);

  return {
    status: 'ok',
    discountRate: round(rate, 6),
    npv: round(npv, 2),
    irr: irrResult.irr,
    irrStatus: irrResult.status,
    irrUnique: irrResult.unique ?? null,
    irrNote: irrResult.note ?? null,
    mirr: modified,
    nominalProfit: round(nominalProfit, 2),
    nominalMarginPct: cashFlows.revenueTotal > 0 ? round((nominalProfit / cashFlows.revenueTotal) * 100, 2) : null,
    npvMarginPct: cashFlows.revenueTotal > 0 ? round(((npv ?? 0) / cashFlows.revenueTotal) * 100, 2) : null,
    // What waiting to get paid costs, in dollars and as a share of the margin.
    carryCost: round(carryCost, 2),
    carryCostPct: nominalProfit > 0 ? round((carryCost / nominalProfit) * 100, 2) : null,
    peakCashExposure: cashFlows.peakCashExposure,
    peakExposureDate: cashFlows.peakExposureDate,
    discountedPaybackDate: paybackDate ? paybackDate.toISOString().slice(0, 10) : null,
    retainageHeld: cashFlows.retainageHeld,
  };
}
