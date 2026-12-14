/**
 * Construction S-curve cash-flow forecasting (pure, dependency-free).
 *
 * Models the cumulative spend of a job over its duration with a Beta
 * distribution — the standard shape for construction progress/cost curves. The
 * cumulative fraction spent by time-fraction x is the regularized incomplete
 * beta function I_x(alpha, beta); different (alpha, beta) give front-, even-, or
 * back-loaded curves.
 *
 * This is a PLANNING forecast: given a total, a start, and a duration it
 * projects the month-by-month cash flow. It does not track actuals over time
 * (the platform has no post-award execution model yet), so it never claims to
 * compare planned vs actual — that would overstate what the data supports.
 */

// (alpha, beta) presets. Mean of Beta = alpha/(alpha+beta): < 0.5 spends early
// (front-loaded), > 0.5 spends late (back-loaded).
export const SCURVE_SHAPES = Object.freeze({
  linear:  { alpha: 1,   beta: 1,   label: 'Linear (even spend)' },
  even:    { alpha: 2.5, beta: 2.5, label: 'Standard S-curve (even)' },
  front:   { alpha: 2,   beta: 3.5, label: 'Front-loaded (mobilization/earthwork heavy)' },
  back:    { alpha: 3.5, beta: 2,   label: 'Back-loaded (paving/finish heavy)' },
});

function gammaln(x) {
  const c = [
    76.18009172947146, -86.50532032941677, 24.01409824083091,
    -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5,
  ];
  let y = x;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j++) ser += c[j] / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

function betacf(a, b, x) {
  const FPMIN = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 200; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 3e-11) break;
  }
  return h;
}

/** Regularized incomplete beta function I_x(a, b). */
export function regularizedIncompleteBeta(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    gammaln(a + b) - gammaln(a) - gammaln(b) + a * Math.log(x) + b * Math.log(1 - x)
  );
  if (x < (a + 1) / (a + b + 2)) return (bt * betacf(a, b, x)) / a;
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const scale = 10 ** digits;
  return Math.round((value + Number.EPSILON) * scale) / scale;
}

function addMonths(isoDate, months) {
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return null;
  const base = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  base.setUTCMonth(base.getUTCMonth() + months);
  return base.toISOString().slice(0, 10);
}

/**
 * Build a monthly cash-flow forecast.
 * @param {{ total: number, start?: string, durationMonths: number, shape?: keyof typeof SCURVE_SHAPES }} input
 */
export function buildScurve(input) {
  const total = Number(input?.total);
  const months = Math.max(1, Math.floor(Number(input?.durationMonths)));
  const shapeKey = input?.shape && SCURVE_SHAPES[input.shape] ? input.shape : 'even';
  const { alpha, beta, label } = SCURVE_SHAPES[shapeKey];

  if (!Number.isFinite(total) || total <= 0) {
    return { status: 'invalid', reason: 'total must be positive' };
  }

  const points = [];
  let prevCum = 0;
  // Month 0 = start baseline.
  points.push({
    month: 0,
    periodEnd: input?.start ? addMonths(input.start, 0) : null,
    fractionComplete: 0,
    cumulative: 0,
    period: 0,
  });

  for (let m = 1; m <= months; m++) {
    const x = m / months;
    const frac = regularizedIncompleteBeta(alpha, beta, x);
    const cumulative = total * frac;
    const period = cumulative - prevCum;
    prevCum = cumulative;
    points.push({
      month: m,
      periodEnd: input?.start ? addMonths(input.start, m) : null,
      fractionComplete: round(frac, 4),
      cumulative: round(cumulative),
      period: round(period),
    });
  }

  const peak = points.reduce((best, p) => (p.period > (best?.period ?? -1) ? p : best), null);
  return {
    status: 'ok',
    total: round(total),
    durationMonths: months,
    shape: shapeKey,
    shapeLabel: label,
    alpha,
    beta,
    peakMonth: peak ? peak.month : null,
    peakPeriod: peak ? peak.period : null,
    points,
  };
}
