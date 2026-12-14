import { buildProjectCashFlows, xnpv } from './dcf.mjs';
import { fitCompetitiveModel, winProbability } from './mle.mjs';
import { clamp, round } from './numerics.mjs';
import { crankNicolsonSmooth } from './pde-smooth.mjs';

/**
 * Bid optimizer (pure, dependency-free).
 *
 * THE DECISION THIS SUPPORTS
 * --------------------------
 * Every other number in this platform is an input to one question: what do we
 * put on the bid form? An estimator answers it today by taking the cost, adding
 * a markup that feels right, and hoping. That method has no way to see the two
 * things that actually decide whether the year is profitable:
 *
 *   - Bidding higher earns more per job and wins fewer of them.
 *   - Bidding lower wins more and can win jobs that lose money.
 *
 * Both effects are quantifiable from data this platform already holds, so the
 * trade-off can be shown instead of guessed at.
 *
 *     Expected profit(p) = P(win | p) * ( p - E[cost] )
 *
 * That function has an interior maximum. Its location is the optimal bid, and
 * it is essentially never the price the markup rule produces.
 *
 * WHERE EACH PIECE COMES FROM
 * ---------------------------
 *   P(win | p)   censored-MLE competitive model fitted to the workspace's own
 *                won/lost history (lib/mle.mjs) — see that module for why the
 *                censoring matters so much.
 *   E[cost],
 *   P(cost > p)  the Monte Carlo cost distribution from lib/reserve.mjs,
 *                carried here as an inverse-CDF grid. This is what makes
 *                "chance this job loses money" a real number rather than a
 *                feeling: it is P(final cost exceeds the price we bid).
 *   NPV          lib/dcf.mjs, so the profit being maximised is cash actually
 *                received after retainage and payment lag, not billed revenue.
 *
 * WHAT THIS DELIBERATELY DOES NOT MODEL
 * -------------------------------------
 * The winner's curse. In a common-value auction the jobs you win are
 * disproportionately the ones you underpriced, so E[cost | won] exceeds
 * E[cost]. Modelling it properly needs a correlation between our own cost
 * error and competitors' prices that this data cannot identify. The effect
 * pushes the true optimum slightly HIGHER than the one reported here, so the
 * bias is toward bidding too low — which is stated in the output rather than
 * quietly ignored.
 */

const DEFAULT_GRID_POINTS = 121;

/* ------------------------------------------------------------------ *
 * Cost distribution helpers
 * ------------------------------------------------------------------ */

/**
 * Wrap a quantile grid ([[q, value], ...], ascending in q) as an interpolable
 * distribution: F(x), the inverse F^-1(q), and the mean.
 */
function costDistribution(quantileGrid, fallbackMean) {
  const grid = (Array.isArray(quantileGrid) ? quantileGrid : [])
    .map(([q, v]) => [Number(q), Number(v)])
    .filter(([q, v]) => Number.isFinite(q) && Number.isFinite(v))
    .sort((a, b) => a[0] - b[0]);

  if (grid.length < 3) {
    const m = Number(fallbackMean);
    if (!Number.isFinite(m)) return null;
    // Degenerate: a point mass. Honest, if uninformative.
    return { mean: m, cdf: (x) => (x >= m ? 1 : 0), quantile: () => m, degenerate: true };
  }

  const qs = grid.map((g) => g[0]);
  const vs = grid.map((g) => g[1]);

  // Mean by trapezoid over the inverse CDF: E[X] = integral_0^1 F^-1(q) dq.
  // The tails outside the grid are extended flat, which slightly understates
  // an extreme right tail; with a 199-point grid the error is negligible
  // against Monte Carlo noise.
  let m = 0;
  let prevQ = 0;
  let prevV = vs[0];
  for (let i = 0; i < grid.length; i++) {
    m += ((vs[i] + prevV) / 2) * (qs[i] - prevQ);
    prevQ = qs[i];
    prevV = vs[i];
  }
  m += prevV * (1 - prevQ);

  const cdf = (x) => {
    if (x <= vs[0]) return 0;
    if (x >= vs[vs.length - 1]) return 1;
    let lo = 0;
    let hi = vs.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (vs[mid] <= x) lo = mid;
      else hi = mid;
    }
    const span = vs[hi] - vs[lo];
    const t = span > 0 ? (x - vs[lo]) / span : 0;
    return clamp(qs[lo] + t * (qs[hi] - qs[lo]), 0, 1);
  };

  const quantile = (q) => {
    const target = clamp(q, 0, 1);
    if (target <= qs[0]) return vs[0];
    if (target >= qs[qs.length - 1]) return vs[vs.length - 1];
    let lo = 0;
    let hi = qs.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (qs[mid] <= target) lo = mid;
      else hi = mid;
    }
    const span = qs[hi] - qs[lo];
    const t = span > 0 ? (target - qs[lo]) / span : 0;
    return vs[lo] + t * (vs[hi] - vs[lo]);
  };

  return { mean: m, cdf, quantile, degenerate: false };
}

/* ------------------------------------------------------------------ *
 * Empirical win rate (the reality check on the fitted curve)
 * ------------------------------------------------------------------ */

/**
 * Bucket the bid history by how aggressively each bid was priced and compute
 * the raw win rate in each bucket.
 *
 * With a few dozen bids these buckets are extremely noisy — a bucket holding
 * three jobs reports a win rate of 0%, 33%, 67% or 100% and nothing between.
 * Crank-Nicolson diffusion regularises the curve so the underlying shape is
 * visible, while peak-aware diffusivity keeps a genuine cliff (the price above
 * which this market simply stops awarding work) from being smeared away.
 *
 * This is shown NEXT TO the parametric curve, not merged into it. If the two
 * disagree badly, the parametric model's assumptions do not fit this
 * workspace's market and the user should see that rather than have it hidden.
 */
export function empiricalWinCurve(history, { buckets = 9, smoothing = 1.2 } = {}) {
  // `referenceBid` is the cost basis we priced that job off — in practice the
  // linked estimate's total. It is REQUIRED, with no fallback to ourBid: a
  // bid divided by itself is 1.0 for every record, which would pile the whole
  // history into a single bucket and draw a flat line that looks like evidence
  // and is not. Records without a linked estimate still feed the censored MLE
  // (which needs only the bid and the award); they just cannot say anything
  // about how price affected the outcome.
  const records = [];
  let missingReference = 0;
  for (const rec of Array.isArray(history) ? history : []) {
    const ourBid = Number(rec?.ourBid);
    const reference = Number(rec?.referenceBid);
    if (!Number.isFinite(ourBid) || ourBid <= 0) continue;
    if (!Number.isFinite(reference) || reference <= 0) {
      missingReference++;
      continue;
    }
    records.push({ ratio: Math.log(ourBid / reference), won: Boolean(rec?.won) });
  }

  if (records.length < 6) {
    return {
      status: 'insufficient_history',
      reason: missingReference > 0 ? 'bids_not_linked_to_estimates' : 'too_few_bids',
      sampleSize: records.length,
      missingReference,
      points: [],
    };
  }

  const ratios = records.map((r) => r.ratio);
  const lo = Math.min(...ratios);
  const hi = Math.max(...ratios);
  if (!(hi > lo)) {
    return { status: 'no_price_variation', sampleSize: records.length, missingReference, points: [] };
  }
  const width = (hi - lo) / buckets;

  const counts = new Array(buckets).fill(0);
  const wins = new Array(buckets).fill(0);
  for (const r of records) {
    const i = Math.min(buckets - 1, Math.max(0, Math.floor((r.ratio - lo) / width)));
    counts[i]++;
    if (r.won) wins[i]++;
  }

  // Smooth only across the populated span. Diffusing through empty buckets
  // would manufacture a curve out of nothing; those buckets report null.
  const populated = counts.map((c, i) => (c > 0 ? i : -1)).filter((i) => i >= 0);
  const first = populated[0];
  const last = populated.at(-1);
  const window = [];
  for (let i = first; i <= last; i++) {
    // Laplace smoothing keeps a 0-of-2 bucket from reading as a hard zero.
    window.push((wins[i] + 1) / (counts[i] + 2));
  }
  const smoothed = crankNicolsonSmooth(window, { strength: smoothing, mode: 'peak_aware' });
  const smoothedValues = smoothed.status === 'ok' ? smoothed.values : window;

  return {
    status: 'ok',
    sampleSize: records.length,
    missingReference,
    populatedBuckets: populated.length,
    smoothing: smoothed.status === 'ok' ? smoothed.diagnostics : null,
    points: counts.map((count, i) => ({
      priceRatio: round(Math.exp(lo + (i + 0.5) * width), 4),
      bids: count,
      wins: wins[i],
      rawWinRate: count > 0 ? round(wins[i] / count, 4) : null,
      smoothedWinRate:
        i >= first && i <= last ? round(clamp(smoothedValues[i - first], 0, 1), 4) : null,
    })),
  };
}

/* ------------------------------------------------------------------ *
 * The optimizer
 * ------------------------------------------------------------------ */

/**
 * Sweep bid price and value every outcome.
 *
 * @param {{
 *   referenceBid: number,
 *   costQuantileGrid?: Array<[number, number]>,
 *   expectedCost?: number,
 *   history?: Array<{ourBid:number, awardedAmount?:number|null, won:boolean, referenceBid?:number}>,
 *   competitiveModel?: object,
 *   scurvePoints?: Array<{month:number, period:number}>,
 *   startDate?: string,
 *   discountRate?: number,
 *   retainagePct?: number,
 *   paymentLagDays?: number,
 *   retentionReleaseDays?: number,
 *   priceRange?: [number, number],
 *   gridPoints?: number,
 * }} input
 */
export function optimizeBid(input) {
  const reference = Number(input?.referenceBid);
  if (!Number.isFinite(reference) || reference <= 0) {
    return { status: 'invalid', reason: 'referenceBid must be positive' };
  }

  const cost = costDistribution(input?.costQuantileGrid, input?.expectedCost);
  if (!cost) return { status: 'invalid', reason: 'need a cost distribution or an expected cost' };

  // ---- competitive model ----
  const competitive = input?.competitiveModel?.status === 'ok'
    ? input.competitiveModel
    : fitCompetitiveModel(input?.history ?? []);
  if (competitive.status !== 'ok') {
    return { status: 'no_competitive_model', reason: competitive.reason ?? competitive.status, competitive };
  }

  // ---- NPV factors ----
  // buildProjectCashFlows is linear in the revenue total and in the cost
  // total separately, so the present value of any (price, cost) pair is
  //     NPV = price * revenueFactor - cost * costFactor
  // Computing the two factors once turns the whole sweep into arithmetic
  // instead of hundreds of cash-flow rebuilds.
  let revenueFactor = 1;
  let costFactor = 1;
  let npvApplicable = false;
  const discountRate = Number(input?.discountRate);

  if (Array.isArray(input?.scurvePoints) && input.scurvePoints.length && input?.startDate && Number.isFinite(discountRate)) {
    const probe = buildProjectCashFlows({
      scurvePoints: input.scurvePoints,
      total: 1,
      costTotal: 0,
      start: input.startDate,
      retainagePct: input?.retainagePct,
      paymentLagDays: input?.paymentLagDays,
      retentionReleaseDays: input?.retentionReleaseDays,
    });
    const costProbe = buildProjectCashFlows({
      scurvePoints: input.scurvePoints,
      total: 1e-9, // a hair of revenue keeps the schedule's date span identical
      costTotal: 1,
      start: input.startDate,
      retainagePct: input?.retainagePct,
      paymentLagDays: input?.paymentLagDays,
      retentionReleaseDays: input?.retentionReleaseDays,
    });
    if (probe.status === 'ok' && costProbe.status === 'ok') {
      // Both probes MUST be anchored to the same date. The revenue schedule's
      // first flow is the first payment (a month or two into the job) while
      // the cost schedule's first flow is the first month of work, so letting
      // each anchor to its own first flow would discount them from different
      // origins and make `price * revenueFactor - cost * costFactor` an
      // apples-to-oranges subtraction.
      const anchorDate = input.startDate;
      const revPv = xnpv(discountRate, probe.flows, { anchorDate });
      const costPv = xnpv(discountRate, costProbe.flows, { anchorDate });
      if (Number.isFinite(revPv) && Number.isFinite(costPv)) {
        revenueFactor = revPv;
        // costPv is negative (cash out) plus the 1e-9 revenue; take magnitude.
        costFactor = Math.abs(costPv + 1e-9 * revPv);
        npvApplicable = true;
      }
    }
  }

  // ---- sweep ----
  const [loMult, hiMult] = Array.isArray(input?.priceRange) && input.priceRange.length === 2
    ? input.priceRange
    : [0.85, 1.35];
  const gridPoints = Math.min(601, Math.max(21, Math.floor(Number(input?.gridPoints ?? DEFAULT_GRID_POINTS))));

  const expectedCost = cost.mean;
  const curve = [];

  for (let i = 0; i < gridPoints; i++) {
    const price = reference * (loMult + ((hiMult - loMult) * i) / (gridPoints - 1));
    const pWin = winProbability(competitive, price, reference) ?? 0;

    const nominalProfit = price - expectedCost;
    const expectedProfit = pWin * nominalProfit;

    // P(this job loses money | we win it) = P(final cost > price).
    const pLossGivenWin = 1 - cost.cdf(price);

    const npvProfit = npvApplicable ? price * revenueFactor - expectedCost * costFactor : nominalProfit;
    const expectedNpvProfit = pWin * npvProfit;

    curve.push({
      price: round(price, 2),
      priceRatio: round(price / reference, 4),
      marginPct: price > 0 ? round(((price - expectedCost) / price) * 100, 2) : null,
      winProbability: round(pWin, 4),
      nominalProfit: round(nominalProfit, 2),
      expectedProfit: round(expectedProfit, 2),
      npvProfit: round(npvProfit, 2),
      expectedNpvProfit: round(expectedNpvProfit, 2),
      probabilityOfLoss: round(pLossGivenWin, 4),
      // Joint risk: we take the job AND it loses money.
      probabilityWinAndLose: round(pWin * pLossGivenWin, 4),
    });
  }

  const pickMax = (key) => curve.reduce((best, p) => (p[key] > (best?.[key] ?? -Infinity) ? p : best), null);
  const optimum = pickMax(npvApplicable ? 'expectedNpvProfit' : 'expectedProfit');
  const nominalOptimum = pickMax('expectedProfit');

  // Break-even: the lowest price at which the expected job is not a loss.
  const breakEven = curve.find((p) => p.nominalProfit >= 0) ?? null;
  // The price at which there is a 1-in-10 chance of losing money.
  const tenPctLossPrice = curve.find((p) => p.probabilityOfLoss <= 0.1) ?? null;

  const empirical = empiricalWinCurve(input?.history ?? []);

  return {
    status: 'ok',
    referenceBid: round(reference, 2),
    expectedCost: round(expectedCost, 2),
    costP50: round(cost.quantile(0.5), 2),
    costP80: round(cost.quantile(0.8), 2),
    costP90: round(cost.quantile(0.9), 2),

    competitive: {
      medianCompetitorRatio: competitive.medianCompetitorRatio,
      spreadPct: competitive.spreadPct,
      sampleSize: competitive.sampleSize,
      exactObservations: competitive.exactObservations,
      wins: competitive.wins,
      priorWeight: competitive.priorWeight,
      strength: competitive.strength,
    },

    npv: {
      applicable: npvApplicable,
      discountRate: npvApplicable ? round(discountRate, 6) : null,
      // Cents on the dollar: what a dollar billed is actually worth once
      // retainage and the payment lag are discounted.
      revenueFactor: round(revenueFactor, 6),
      costFactor: round(costFactor, 6),
    },

    optimum: optimum
      ? {
          ...optimum,
          basis: npvApplicable ? 'expected_npv_profit' : 'expected_nominal_profit',
          // How much better than simply bidding the reference number.
          upliftVsReference: round(
            (optimum[npvApplicable ? 'expectedNpvProfit' : 'expectedProfit'] ?? 0) -
              (curve.find((p) => Math.abs(p.priceRatio - 1) < 1e-9)?.[npvApplicable ? 'expectedNpvProfit' : 'expectedProfit'] ?? 0),
            2
          ),
        }
      : null,
    nominalOptimum: nominalOptimum ? { price: nominalOptimum.price, priceRatio: nominalOptimum.priceRatio } : null,

    atReference: curve.reduce(
      (best, p) => (Math.abs(p.priceRatio - 1) < Math.abs((best?.priceRatio ?? 99) - 1) ? p : best),
      null
    ),

    breakEvenPrice: breakEven ? breakEven.price : null,
    tenPercentLossPrice: tenPctLossPrice ? tenPctLossPrice.price : null,

    curve,
    empiricalWinCurve: empirical,

    caveats: [
      competitive.strength === 'low'
        ? 'The competitive model rests on very little history — the win-probability curve is mostly the prior, not your market. Record awarded amounts on lost bids to sharpen it.'
        : null,
      competitive.priorWeight > 0.4
        ? `About ${Math.round(competitive.priorWeight * 100)}% of the competitive fit still comes from the default prior rather than your own bids.`
        : null,
      'The winner\'s curse is not modelled: jobs you win are slightly more likely to be ones you underpriced, so the true optimum sits a little above the price shown.',
      !npvApplicable
        ? 'No schedule or discount rate supplied, so profit is nominal — retainage and payment lag are not reflected.'
        : null,
    ].filter(Boolean),
  };
}
