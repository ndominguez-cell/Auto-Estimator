import { fitCer } from './cer.mjs';
import { normalizeItemKey, normalizeTrade, normalizeUnit, suggestUnitCost } from './cost-observations.mjs';
import { basketForTrade } from './material-index.mjs';
import {
  createRng,
  clamp,
  mean,
  normalQuantile,
  quantileSorted,
  round,
  variance,
} from './numerics.mjs';
import { smoothSeries } from './pde-smooth.mjs';
import {
  blendedWeatherExposure,
  expectedWeatherDays,
  resolveRiskRegister,
} from './regional-risk.mjs';

/**
 * Probabilistic cost reserve (pure, dependency-free).
 *
 * THE QUESTION THIS ANSWERS
 * -------------------------
 * "How much contingency do I carry, and how sure am I?" A single percentage
 * pulled from habit — five percent, ten percent — is the same number whether
 * the job is a repeat parking lot priced off forty comparable lines or a
 * first-of-its-kind utility job with two data points and shallow limestone.
 * Those two jobs do not deserve the same reserve.
 *
 * The model produces the full distribution of final cost, from which the
 * reserve at any confidence level falls out:
 *
 *     Reserve(alpha) = P_alpha(total cost) - base estimate
 *
 * P50 is the coin flip. P80 is the number most owners and sureties think of as
 * "funded". P90 is what you carry when losing the job would hurt.
 *
 * HOW THE DISTRIBUTION IS BUILT
 * -----------------------------
 * Four independent sources of uncertainty, each calibrated from data already
 * in the platform rather than assumed:
 *
 *  1. PRICE DISPERSION — from the workspace's own cost evidence. The weighted
 *     inter-quartile band from suggestUnitCost implies a lognormal spread:
 *     for a lognormal, ln(P75/P25) = 2 * 0.6745 * sigma, so
 *     sigma = ln(high/low) / 1.349. Inflated by sqrt(1 + 1/n) because we are
 *     predicting a NEW observation, not estimating a mean — the predictive
 *     variance always exceeds the sampling variance, and with n=4 that
 *     difference is 12%.
 *
 *  2. QUANTITY / TAKEOFF ERROR — from the AACE estimate class. How complete
 *     the drawings are governs how wrong the takeoff can be, and that is a
 *     property of the documents, not of the prices.
 *
 *  3. ESCALATION — modelled as geometric Brownian motion on each material
 *     index, with drift and volatility estimated from the index history in the
 *     database. Critically, the exposure is integrated along the S-CURVE, not
 *     taken at the start date: money spent in month nine is exposed to nine
 *     months of drift, money spent in month one is not. A back-loaded paving
 *     job carries materially more escalation risk than a front-loaded
 *     earthwork job of the same value and duration.
 *
 *  4. DISCRETE REGIONAL EVENTS — rock, karst, aquifer permitting, weather,
 *     utility conflicts. Bernoulli events with PERT impacts, from
 *     regional-risk.mjs.
 *
 * CORRELATION IS THE PART THAT MATTERS MOST
 * -----------------------------------------
 * Treating lines as independent is the single biggest error in naive
 * contingency modelling. With forty independent lines the aggregate
 * coefficient of variation collapses roughly as 1/sqrt(40) and the model
 * cheerfully reports that a 3% reserve covers P90 — which is nonsense, because
 * the things that go wrong on a job go wrong together. A wet spring hits every
 * earthwork line at once. A tight aggregate market moves every base course
 * line at once. Bad supervision costs money everywhere.
 *
 * So line uncertainty is decomposed into three nested factors:
 *
 *     ln(cost_i) = ln(base_i) + mu_i + sigma_i * (
 *                      sqrt(lambda_P) * Z_project
 *                    + sqrt(lambda_T) * Z_trade(i)
 *                    + sqrt(1 - lambda_P - lambda_T) * Z_i )
 *
 * which implies correlation lambda_P between any two lines, and
 * lambda_P + lambda_T between two lines in the same trade. Because the
 * structure is built from independent factors rather than an assumed
 * correlation matrix, it is positive semi-definite by construction — there is
 * no way to specify an impossible correlation.
 *
 * CONTINGENCY vs MANAGEMENT RESERVE
 * ---------------------------------
 * Reported separately, because they are governed differently. Contingency
 * covers known-unknowns — the continuous scatter in prices, quantities and
 * escalation — and belongs inside the estimator's number. Management reserve
 * covers the discrete events, which either happen or do not; that money is
 * held above the line and released by a decision, not drawn down gradually.
 *
 * DETERMINISM
 * -----------
 * The Monte Carlo seed is derived from the estimate id, so opening the same
 * estimate twice gives the same reserve to the cent. A contingency number that
 * moved every time the page reloaded would be worthless.
 */

/* ------------------------------------------------------------------ *
 * Calibration constants
 * ------------------------------------------------------------------ */

/** For a lognormal, IQR in log space spans 2 * z(0.75) = 1.34898 sigma. */
const IQR_TO_SIGMA = 1 / (2 * 0.6744897501960817);

/**
 * AACE International estimate classes. `quantityCv` is the coefficient of
 * variation of the takeoff at that level of design completeness; `label`
 * describes the documents that put a job in that class.
 *
 * These bracket the AACE 18R-97 accuracy ranges for the process/construction
 * industries, expressed as a quantity CV rather than a total-estimate range,
 * because price dispersion is modelled separately here and double counting it
 * would inflate the reserve.
 */
export const ESTIMATE_CLASSES = Object.freeze({
  class5: { key: 'class5', label: 'Class 5 — concept / order of magnitude (0-2% design)', quantityCv: 0.35 },
  class4: { key: 'class4', label: 'Class 4 — study / feasibility (1-15% design)', quantityCv: 0.22 },
  class3: { key: 'class3', label: 'Class 3 — budget authorization (10-40% design)', quantityCv: 0.14 },
  class2: { key: 'class2', label: 'Class 2 — control / hard bid (30-75% design)', quantityCv: 0.08 },
  class1: { key: 'class1', label: 'Class 1 — check estimate / IFC drawings (65-100% design)', quantityCv: 0.05 },
});

/**
 * Fallback price dispersion when a line has no comparable history at all.
 * Deliberately WIDE: not knowing is itself a risk, and a line the platform has
 * never seen priced should widen the reserve, not quietly assume the estimator
 * is right. Values are log-sigma.
 */
export const TRADE_PRIOR_SIGMA = Object.freeze({
  'Earthwork': 0.24,        // production against unknown ground is the least predictable
  'Utilities': 0.22,
  'Drainage': 0.20,
  'Sitework': 0.20,
  'Asphalt/Paving': 0.16,   // commodity-driven but well understood
  'Concrete': 0.15,
  'Masonry': 0.17,
  'Structural Steel': 0.18,
  'Striping': 0.12,         // small, repetitive, predictable
  _default: 0.20,
});

/** Default hierarchical correlation loadings. */
export const DEFAULT_CORRELATION = Object.freeze({
  project: 0.25, // every line on the job shares this much
  trade: 0.30,   // lines in the same trade share this much again
});

const DEFAULT_DRAWS = 20000;

/* ------------------------------------------------------------------ *
 * Per-line uncertainty calibration
 * ------------------------------------------------------------------ */

/**
 * Work out the log-scale uncertainty of one line, preferring the strongest
 * evidence available and recording WHICH source was used so the UI can show
 * the estimator why a line is wide.
 */
function calibrateLine(line, index, context) {
  const { observations, workspaceId, asOf, quantityCv } = context;

  const qty = Number(line?.qty);
  const unitPrice = Number(line?.unit_price);
  const explicitTotal = Number(line?.total);
  const base = Number.isFinite(explicitTotal) && explicitTotal > 0
    ? explicitTotal
    : (Number.isFinite(qty) && Number.isFinite(unitPrice) ? qty * unitPrice : 0);

  const tradeRaw = line?.trade ?? null;
  const trade = normalizeTrade(tradeRaw) ?? 'Sitework';
  const itemKey = normalizeItemKey(line?.description);
  const unit = normalizeUnit(line?.unit);

  const result = {
    line: index + 1,
    description: typeof line?.description === 'string' ? line.description : '',
    trade,
    tradeRaw,
    unit: line?.unit ?? null,
    qty: Number.isFinite(qty) ? qty : null,
    unitPrice: Number.isFinite(unitPrice) ? round(unitPrice, 2) : null,
    base: round(base, 2),
  };

  if (!(base > 0)) {
    return { ...result, included: false, reason: 'no_cost', sigma: 0, bias: 0 };
  }

  // ---- 1. price dispersion ----
  let priceSigma = null;
  let source = 'trade_prior';
  let sampleSize = 0;
  let bias = 0;

  if (itemKey && unit && workspaceId) {
    const suggestion = suggestUnitCost(observations, { workspaceId, trade, itemKey, unit, asOf });
    if (suggestion.status === 'suggestion' && suggestion.low > 0 && suggestion.high > suggestion.low) {
      const raw = Math.log(suggestion.high / suggestion.low) * IQR_TO_SIGMA;
      // Predictive (not sampling) spread: we forecast the NEXT job, not the mean.
      priceSigma = raw * Math.sqrt(1 + 1 / Math.max(1, suggestion.sampleSize));
      source = 'evidence_band';
      sampleSize = suggestion.sampleSize;

      // A KNOWN bias is not uncertainty. If the line is priced below what the
      // workspace has historically paid, the expected cost is the median, and
      // that gap belongs in the mean rather than being absorbed into spread.
      if (Number.isFinite(unitPrice) && unitPrice > 0 && suggestion.suggestedUnitCost > 0) {
        bias = Math.log(suggestion.suggestedUnitCost / unitPrice);
        // Cap the correction so one odd comparable cannot dominate a line.
        bias = clamp(bias, -0.35, 0.35);
      }
    }
  }

  // ---- 2. fall back to the parametric model's residual spread ----
  if (priceSigma === null && itemKey && unit) {
    const model = fitCer(observations, { trade, itemKey, unit });
    if (model.status === 'model' && model.logResidualStdError > 0) {
      // OLS prediction interval, including the leverage term for how far this
      // quantity sits from the centre of the fitted data.
      const leverage = model.sxx > 0 && Number.isFinite(qty) && qty > 0
        ? (Math.log(qty) - model.meanLogQty) ** 2 / model.sxx
        : 0;
      priceSigma = model.logResidualStdError * Math.sqrt(1 + 1 / model.sampleSize + leverage);
      source = 'cer_prediction_interval';
      sampleSize = model.sampleSize;
    }
  }

  // ---- 3. no history: use the trade prior, widened ----
  if (priceSigma === null) {
    priceSigma = TRADE_PRIOR_SIGMA[trade] ?? TRADE_PRIOR_SIGMA._default;
    source = 'trade_prior';
  }

  // ---- 4. quantity / takeoff uncertainty ----
  // A lognormal with the same CV has log-sigma sqrt(ln(1 + CV^2)).
  const qtySigma = Math.sqrt(Math.log(1 + quantityCv * quantityCv));

  // A lump-sum line has no takeoff quantity to get wrong; its risk is all
  // price. Charging it quantity error would double-count.
  const isLumpSum = unit === 'LS';
  const effectiveQtySigma = isLumpSum ? qtySigma * 0.4 : qtySigma;

  // Independent sources add in variance.
  const sigma = Math.sqrt(priceSigma * priceSigma + effectiveQtySigma * effectiveQtySigma);

  return {
    ...result,
    included: true,
    sigma: round(sigma, 6),
    priceSigma: round(priceSigma, 6),
    quantitySigma: round(effectiveQtySigma, 6),
    bias: round(bias, 6),
    source,
    sampleSize,
    // Readable: the +/- 1 sigma band on this line in dollars.
    p10: round(base * Math.exp(bias - 1.2815515655446004 * sigma), 2),
    p90: round(base * Math.exp(bias + 1.2815515655446004 * sigma), 2),
  };
}

/* ------------------------------------------------------------------ *
 * Escalation calibration from index history
 * ------------------------------------------------------------------ */

/**
 * Estimate monthly log-drift and log-volatility of an index from its history.
 *
 * Returns null when there is too little history to say anything — in which
 * case that category simply does not contribute escalation risk, rather than
 * contributing an invented one.
 */
export function calibrateIndex(points) {
  const series = (Array.isArray(points) ? points : [])
    .map((p) => ({ period: new Date(p?.period), value: Number(p?.value) }))
    .filter((p) => !Number.isNaN(p.period.getTime()) && Number.isFinite(p.value) && p.value > 0)
    .sort((a, b) => a.period - b.period);

  if (series.length < 6) return null;

  const logReturns = [];
  for (let i = 1; i < series.length; i++) {
    const months = Math.max(
      1,
      Math.round(
        (series[i].period.getUTCFullYear() - series[i - 1].period.getUTCFullYear()) * 12 +
          (series[i].period.getUTCMonth() - series[i - 1].period.getUTCMonth())
      )
    );
    // Normalise to a per-month return so irregular publication gaps do not
    // masquerade as volatility.
    logReturns.push(Math.log(series[i].value / series[i - 1].value) / months);
  }

  const drift = mean(logReturns);
  const v = variance(logReturns);
  if (drift === null || v === null) return null;

  return {
    driftPerMonth: round(drift, 8),
    volPerMonth: round(Math.sqrt(v), 8),
    observations: series.length,
    annualizedDriftPct: round((Math.exp(drift * 12) - 1) * 100, 3),
    annualizedVolPct: round(Math.sqrt(v * 12) * 100, 3),
  };
}

/**
 * Spend-weighted exposure times from the S-curve: for each period, the share
 * of the job's money and the months elapsed from the bid date to that spend.
 *
 * This is what couples the S-curve to escalation risk. Two jobs with identical
 * totals and durations but different curve shapes have genuinely different
 * escalation exposure, and only a time-weighted integral sees it.
 */
export function scurveExposure(scurvePoints, monthsBidToStart = 0) {
  const points = (Array.isArray(scurvePoints) ? scurvePoints : []).filter((p) => Number(p?.month) > 0);
  const total = points.reduce((s, p) => s + (Number(p.period) || 0), 0);
  if (!(total > 0)) return [];
  return points.map((p) => ({
    month: Number(p.month),
    weight: (Number(p.period) || 0) / total,
    // Spend is treated as occurring at the middle of its month.
    timeMonths: monthsBidToStart + Number(p.month) - 0.5,
  }));
}

/* ------------------------------------------------------------------ *
 * The model
 * ------------------------------------------------------------------ */

/**
 * Run the probabilistic reserve model.
 *
 * @param {{
 *   estimateId?: string,
 *   workspaceId?: string,
 *   lineItems: Array<object>,
 *   observations?: Array<object>,
 *   pointsByCategory?: Record<string, Array<{period:string, value:number}>>,
 *   scurvePoints?: Array<{month:number, period:number}>,
 *   bidDate?: string,
 *   startDate?: string,
 *   estimateClass?: keyof typeof ESTIMATE_CLASSES,
 *   correlation?: {project:number, trade:number},
 *   riskSettings?: {disabled?:string[], overrides?:Record<string,object>, extra?:object[]},
 *   confidenceLevels?: number[],
 *   draws?: number,
 *   dailyOverhead?: number,
 *   includeRegionalRisks?: boolean,
 *   seed?: string,
 * }} input
 */
export function runReserveModel(input) {
  const lineItems = Array.isArray(input?.lineItems) ? input.lineItems : [];
  if (lineItems.length === 0) {
    return { status: 'no_line_items', reason: 'the estimate has no line items to model' };
  }

  const estimateClassKey = ESTIMATE_CLASSES[input?.estimateClass] ? input.estimateClass : 'class2';
  const estimateClass = ESTIMATE_CLASSES[estimateClassKey];
  const correlation = {
    project: clamp(Number(input?.correlation?.project ?? DEFAULT_CORRELATION.project), 0, 0.9),
    trade: clamp(Number(input?.correlation?.trade ?? DEFAULT_CORRELATION.trade), 0, 0.9),
  };
  // The two loadings share a variance budget; leave at least a little
  // idiosyncratic variance so lines are never perfectly correlated.
  if (correlation.project + correlation.trade > 0.95) {
    const scale = 0.95 / (correlation.project + correlation.trade);
    correlation.project *= scale;
    correlation.trade *= scale;
  }

  const draws = Math.min(200000, Math.max(2000, Math.floor(Number(input?.draws ?? DEFAULT_DRAWS))));
  const confidenceLevels = (Array.isArray(input?.confidenceLevels) && input.confidenceLevels.length
    ? input.confidenceLevels
    : [0.5, 0.7, 0.8, 0.9, 0.95]
  ).map(Number).filter((c) => c > 0 && c < 1).sort((a, b) => a - b);

  // ---- calibrate every line ----
  const context = {
    observations: input?.observations ?? [],
    workspaceId: input?.workspaceId,
    asOf: input?.bidDate,
    quantityCv: estimateClass.quantityCv,
  };
  const lines = lineItems.map((line, i) => calibrateLine(line, i, context));
  const active = lines.filter((l) => l.included && l.base > 0);

  if (active.length === 0) {
    return { status: 'no_priced_lines', reason: 'no line item carries a positive cost' };
  }

  const baseTotal = active.reduce((s, l) => s + l.base, 0);

  // Base cost and index basket by trade.
  const baseByTrade = {};
  for (const l of active) baseByTrade[l.trade] = (baseByTrade[l.trade] ?? 0) + l.base;
  const trades = Object.keys(baseByTrade);
  const tradeIndex = new Map(trades.map((t, i) => [t, i]));

  // ---- escalation setup ----
  const pointsByCategory = input?.pointsByCategory ?? {};
  const indexModels = {};
  const smoothingReport = [];

  // Published index series carry survey and revision noise on top of the real
  // price signal. Because volatility is estimated from period-to-period log
  // returns, that noise inflates the volatility estimate directly, and an
  // over-stated volatility inflates the escalation tail and the reserve with it.
  // Crank-Nicolson smoothing with peak-aware diffusivity attenuates the noise
  // while keeping genuine price moves (a real asphalt spike is exactly the
  // signal we must not erase).
  //
  // This is OFF by default and the effect is MEASURED, never asserted: the
  // report below records the volatility before and after for this workspace's
  // actual series, so any claim about how much it helps is a number from the
  // data rather than a slogan.
  const smoothIndices = input?.smoothIndices === true;

  for (const [category, points] of Object.entries(pointsByCategory)) {
    const raw = calibrateIndex(points);
    if (!raw) continue;

    if (!smoothIndices) {
      indexModels[category] = raw;
      continue;
    }

    const smoothed = smoothSeries(points, { strength: 0.6, mode: 'peak_aware' });
    const smoothedModel = smoothed.status === 'ok' ? calibrateIndex(smoothed.points) : null;
    indexModels[category] = smoothedModel ?? raw;

    if (smoothedModel) {
      smoothingReport.push({
        category,
        rawVolPerMonth: raw.volPerMonth,
        smoothedVolPerMonth: smoothedModel.volPerMonth,
        volReductionPct: raw.volPerMonth > 0
          ? round((1 - smoothedModel.volPerMonth / raw.volPerMonth) * 100, 2)
          : null,
        rawDriftPerMonth: raw.driftPerMonth,
        smoothedDriftPerMonth: smoothedModel.driftPerMonth,
        observations: raw.observations,
      });
    }
  }
  const categories = Object.keys(indexModels);
  const categoryIndex = new Map(categories.map((c, i) => [c, i]));

  const bidDate = input?.bidDate ? new Date(input.bidDate) : null;
  const startDate = input?.startDate ? new Date(input.startDate) : null;
  const monthsBidToStart = bidDate && startDate && !Number.isNaN(bidDate.getTime()) && !Number.isNaN(startDate.getTime())
    ? Math.max(0, (startDate.getTime() - bidDate.getTime()) / (86_400_000 * 30.4375))
    : 0;

  const exposure = scurveExposure(input?.scurvePoints, monthsBidToStart);
  const escalationApplicable = exposure.length > 0 && categories.length > 0;

  // Trade -> [{categoryIdx, weight}], only for categories we can actually model.
  const tradeBaskets = trades.map((trade) => {
    const basket = basketForTrade(trade);
    return basket
      .filter((b) => categoryIndex.has(b.category))
      .map((b) => ({ idx: categoryIndex.get(b.category), weight: b.weight, category: b.category }));
  });

  // ---- regional risk events ----
  const includeRegional = input?.includeRegionalRisks !== false;
  const risks = includeRegional ? resolveRiskRegister(baseByTrade, baseTotal, input?.riskSettings ?? {}) : [];

  // ---- weather ----
  const tradeWeights = {};
  for (const [trade, base] of Object.entries(baseByTrade)) tradeWeights[trade] = base / baseTotal;
  const weatherExposureFactor = blendedWeatherExposure(tradeWeights);
  const weather = input?.scurvePoints && startDate
    ? expectedWeatherDays(input.scurvePoints, startDate, weatherExposureFactor)
    : { status: 'no_schedule', expectedDays: 0, byMonth: [] };
  // Daily cost of a lost day: extended general conditions plus idle crew and
  // iron. Defaults to a small fraction of the job's daily burn when not given.
  const scheduleMonths = Math.max(1, (input?.scurvePoints ?? []).filter((p) => p.month > 0).length);
  const dailyOverhead = Number.isFinite(Number(input?.dailyOverhead)) && Number(input.dailyOverhead) > 0
    ? Number(input.dailyOverhead)
    : (baseTotal / (scheduleMonths * 21)) * 0.35;

  // ------------------------------------------------------------------ *
  // Monte Carlo
  // ------------------------------------------------------------------ *
  const rng = createRng(input?.seed ?? input?.estimateId ?? 'ngu-reserve');
  const idioLoading = Math.sqrt(Math.max(0, 1 - correlation.project - correlation.trade));
  const projLoading = Math.sqrt(correlation.project);
  const tradeLoading = Math.sqrt(correlation.trade);

  const totals = new Float64Array(draws);

  // Per-draw contribution of each variance source, so the tornado can be an
  // exact decomposition rather than a sensitivity guess.
  const sourceNames = [
    ...trades.map((t) => `trade:${t}`),
    ...(escalationApplicable ? ['escalation'] : []),
    ...risks.map((r) => `risk:${r.id}`),
    ...(weather.status === 'ok' && weather.expectedDays > 0 ? ['weather'] : []),
  ];
  const sourceIdx = new Map(sourceNames.map((n, i) => [n, i]));
  const sourceDraws = sourceNames.map(() => new Float64Array(draws));

  for (let d = 0; d < draws; d++) {
    const zProject = rng.normal();
    const zTrade = trades.map(() => rng.normal());

    // --- escalation: one Brownian path per index category, shared by trades ---
    // Sampling the path (not just the endpoint) is what makes escalation at
    // month 2 and month 9 correlated the way a real price series is.
    let escalationFactorByTrade = null;
    if (escalationApplicable) {
      const pathByCategory = categories.map((c) => {
        const m = indexModels[c];
        let w = 0;
        let prevT = 0;
        const values = [];
        for (const e of exposure) {
          const dt = Math.max(0, e.timeMonths - prevT);
          w += Math.sqrt(dt) * rng.normal();
          prevT = e.timeMonths;
          values.push(Math.exp(m.driftPerMonth * e.timeMonths + m.volPerMonth * w));
        }
        return values;
      });

      escalationFactorByTrade = tradeBaskets.map((basket) => {
        if (!basket.length) return 1;
        // Spend-weighted average over the S-curve of the basket factor.
        let factor = 0;
        for (let k = 0; k < exposure.length; k++) {
          let basketFactor = 0;
          let coverage = 0;
          for (const { idx, weight } of basket) {
            basketFactor += weight * pathByCategory[idx][k];
            coverage += weight;
          }
          // Unmodelled share of the basket stays un-escalated.
          basketFactor += 1 - coverage;
          factor += exposure[k].weight * basketFactor;
        }
        return factor;
      });
    }

    // --- continuous line costs ---
    let total = 0;
    const tradeTotals = new Float64Array(trades.length);
    for (const l of active) {
      const ti = tradeIndex.get(l.trade);
      const z = projLoading * zProject + tradeLoading * zTrade[ti] + idioLoading * rng.normal();
      const cost = l.base * Math.exp(l.bias + l.sigma * z);
      tradeTotals[ti] += cost;
    }

    let escalationDelta = 0;
    for (let t = 0; t < trades.length; t++) {
      const escalated = escalationApplicable
        ? tradeTotals[t] * escalationFactorByTrade[t]
        : tradeTotals[t];
      escalationDelta += escalated - tradeTotals[t];
      total += escalated;
      // Attribute the trade's own scatter (escalation is booked separately).
      sourceDraws[sourceIdx.get(`trade:${trades[t]}`)][d] = tradeTotals[t];
    }
    if (escalationApplicable) sourceDraws[sourceIdx.get('escalation')][d] = escalationDelta;

    // --- discrete regional events ---
    for (const r of risks) {
      let amount = 0;
      if (rng.bernoulli(r.probability)) {
        // Draw the PERT impact via its Beta shape.
        const impact = r.impact.min + (r.impact.max - r.impact.min) * betaSample(rng, r.impact.alpha, r.impact.beta);
        amount = r.base * impact;
      }
      sourceDraws[sourceIdx.get(`risk:${r.id}`)][d] = amount;
      total += amount;
    }

    // --- weather ---
    if (sourceIdx.has('weather')) {
      // Lost days as an over-dispersed count around the seasonal expectation.
      const lambda = weather.expectedDays;
      const drawnDays = Math.max(0, lambda * Math.exp(0.45 * rng.normal() - 0.101));
      const cost = drawnDays * dailyOverhead;
      sourceDraws[sourceIdx.get('weather')][d] = cost;
      total += cost;
    }

    totals[d] = total;
  }

  // ------------------------------------------------------------------ *
  // Summarise
  // ------------------------------------------------------------------ *
  const sorted = Float64Array.from(totals).sort();
  const asArray = Array.from(sorted);
  const meanTotal = mean(Array.from(totals));
  const varTotal = variance(Array.from(totals)) ?? 0;
  const sdTotal = Math.sqrt(varTotal);

  const percentiles = {};
  for (const c of confidenceLevels) {
    percentiles[`p${Math.round(c * 100)}`] = round(quantileSorted(asArray, c), 2);
  }
  const p50 = quantileSorted(asArray, 0.5);

  // Exact variance decomposition: Cov(X_s, T) / Var(T) sums to 1 by
  // bilinearity of covariance, so these shares are a true attribution and not
  // a one-at-a-time sensitivity.
  const totalsArr = Array.from(totals);
  const drivers = sourceNames.map((name, i) => {
    const xs = Array.from(sourceDraws[i]);
    const xbar = mean(xs);
    let cov = 0;
    for (let d = 0; d < draws; d++) cov += (xs[d] - xbar) * (totalsArr[d] - meanTotal);
    cov /= draws - 1;
    const kind = name.startsWith('trade:') ? 'trade' : name.startsWith('risk:') ? 'risk' : name;
    const key = name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;
    const risk = kind === 'risk' ? risks.find((r) => r.id === key) : null;
    return {
      source: name,
      kind,
      key,
      label: risk ? risk.label : kind === 'trade' ? key : key === 'escalation' ? 'Material escalation' : 'Weather days',
      expected: round(xbar, 2),
      sd: round(Math.sqrt(variance(xs) ?? 0), 2),
      varianceSharePct: varTotal > 0 ? round((cov / varTotal) * 100, 2) : null,
      probability: risk ? round(risk.probability, 4) : null,
      rationale: risk ? risk.rationale : null,
    };
  }).sort((a, b) => (b.varianceSharePct ?? 0) - (a.varianceSharePct ?? 0));

  // Contingency (continuous) vs management reserve (discrete events).
  const expectedRiskEvents = risks.reduce((s, r) => s + r.expectedCost, 0);
  const expectedWeatherCost = sourceIdx.has('weather') ? mean(Array.from(sourceDraws[sourceIdx.get('weather')])) : 0;

  const reserves = {};
  for (const c of confidenceLevels) {
    const key = `p${Math.round(c * 100)}`;
    const value = percentiles[key];
    reserves[key] = {
      confidence: c,
      total: value,
      reserve: round(value - baseTotal, 2),
      reservePct: baseTotal > 0 ? round(((value - baseTotal) / baseTotal) * 100, 2) : null,
    };
  }

  // How much of the P80 reserve is discrete-event money that should be held as
  // management reserve rather than spread across the estimate.
  const anchor = reserves.p80 ?? reserves[Object.keys(reserves).at(-1)];
  const managementShare = anchor && anchor.reserve > 0
    ? clamp(expectedRiskEvents / anchor.reserve, 0, 1)
    : 0;

  // Evidence quality: what share of the money is priced against real history?
  const evidencedBase = active
    .filter((l) => l.source === 'evidence_band' || l.source === 'cer_prediction_interval')
    .reduce((s, l) => s + l.base, 0);
  const evidenceCoverage = baseTotal > 0 ? evidencedBase / baseTotal : 0;
  const cv = meanTotal > 0 ? sdTotal / meanTotal : 0;

  return {
    status: 'ok',
    estimateId: input?.estimateId ?? null,
    baseTotal: round(baseTotal, 2),

    distribution: {
      mean: round(meanTotal, 2),
      median: round(p50, 2),
      sd: round(sdTotal, 2),
      coefficientOfVariation: round(cv, 4),
      min: round(sorted[0], 2),
      max: round(sorted[draws - 1], 2),
      percentiles,
      // Chance the job comes in at or under the estimator's number.
      probabilityAtOrUnderBase: round(
        totalsArr.reduce((s, t) => s + (t <= baseTotal ? 1 : 0), 0) / draws,
        4
      ),
      histogram: buildHistogram(asArray, 40),
      // A compact inverse-CDF grid. Carrying the full sample through an API
      // response would be megabytes; 199 evenly spaced quantiles reconstruct
      // the distribution to well inside Monte Carlo error and let downstream
      // consumers (the bid optimizer) evaluate P(cost > x) at any price.
      quantileGrid: buildQuantileGrid(asArray, 199),
    },

    reserves,
    recommended: anchor
      ? {
          confidence: anchor.confidence,
          reserve: anchor.reserve,
          reservePct: anchor.reservePct,
          contingency: round(anchor.reserve * (1 - managementShare), 2),
          managementReserve: round(anchor.reserve * managementShare, 2),
          managementSharePct: round(managementShare * 100, 1),
        }
      : null,

    drivers,

    inputs: {
      estimateClass: { key: estimateClassKey, label: estimateClass.label, quantityCv: estimateClass.quantityCv },
      correlation: { project: round(correlation.project, 4), trade: round(correlation.trade, 4),
                     sameTrade: round(correlation.project + correlation.trade, 4) },
      draws,
      seed: String(input?.seed ?? input?.estimateId ?? 'ngu-reserve'),
      bidDate: input?.bidDate ?? null,
      startDate: input?.startDate ?? null,
      monthsBidToStart: round(monthsBidToStart, 2),
      scheduleMonths,
      dailyOverhead: round(dailyOverhead, 2),
      includeRegionalRisks: includeRegional,
    },

    escalation: {
      applicable: escalationApplicable,
      reason: escalationApplicable ? null : categories.length === 0 ? 'no_index_history' : 'no_schedule',
      categories: Object.entries(indexModels).map(([category, m]) => ({ category, ...m })),
      // Measured, not asserted: what smoothing actually did to this
      // workspace's series. Empty when smoothing is off.
      smoothing: smoothIndices
        ? { applied: true, series: smoothingReport }
        : { applied: false, series: [] },
      spendWeightedMonths: exposure.length
        ? round(exposure.reduce((s, e) => s + e.weight * e.timeMonths, 0), 2)
        : null,
    },

    weather: {
      ...weather,
      dailyOverhead: round(dailyOverhead, 2),
      expectedCost: round(expectedWeatherCost, 2),
    },

    regionalRisks: risks.map((r) => ({
      id: r.id,
      label: r.label,
      probability: round(r.probability, 4),
      base: round(r.base, 2),
      basis: r.basis,
      expectedCost: round(r.expectedCost, 2),
      worstCaseImpact: round(r.base * r.impact.max, 2),
      impactRangePct: {
        min: round(r.impact.min * 100, 1),
        mode: round(r.impact.mode * 100, 1),
        max: round(r.impact.max * 100, 1),
        mean: round(r.impact.mean * 100, 1),
      },
      rationale: r.rationale,
      customized: r.customized,
    })),

    lines,

    quality: {
      evidenceCoveragePct: round(evidenceCoverage * 100, 1),
      linesWithEvidence: active.filter((l) => l.source === 'evidence_band').length,
      linesWithCer: active.filter((l) => l.source === 'cer_prediction_interval').length,
      linesOnPrior: active.filter((l) => l.source === 'trade_prior').length,
      // An honest grade for how much the model rests on data vs assumption.
      grade:
        evidenceCoverage >= 0.7 ? 'strong'
        : evidenceCoverage >= 0.4 ? 'moderate'
        : evidenceCoverage > 0 ? 'thin'
        : 'assumption_only',
      note:
        evidenceCoverage >= 0.7
          ? 'Most of the estimate is priced against your own recorded history.'
          : evidenceCoverage > 0
            ? 'Part of this estimate has no comparable history; those lines use wider trade priors, which widens the reserve.'
            : 'No comparable cost history — the whole reserve rests on regional priors. Import past actuals to tighten it.',
    },
  };
}

/**
 * Draw from Beta(alpha, beta) via two Gamma draws: X/(X+Y) with
 * X ~ Gamma(alpha), Y ~ Gamma(beta). Uses Marsaglia-Tsang, which is exact and
 * needs no rejection bookkeeping for shape >= 1 (shapes below 1 are boosted
 * and corrected).
 */
function gammaSample(rng, shape) {
  if (shape < 1) {
    // Johnk / boosting correction for shape < 1.
    const u = rng.uniform();
    return gammaSample(rng, shape + 1) * u ** (1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let i = 0; i < 200; i++) {
    let x, v;
    do {
      x = rng.normal();
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng.uniform();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  return d; // fallback: the mode, rather than looping forever
}

function betaSample(rng, alpha, beta) {
  const x = gammaSample(rng, alpha);
  const y = gammaSample(rng, beta);
  const sum = x + y;
  return sum > 0 ? x / sum : 0.5;
}

/**
 * Evenly spaced quantiles of the sample — a compact, losslessly interpolable
 * summary of the whole distribution.
 */
function buildQuantileGrid(sortedValues, points) {
  const grid = [];
  for (let i = 1; i <= points; i++) {
    const q = i / (points + 1);
    grid.push([round(q, 5), round(quantileSorted(sortedValues, q), 2)]);
  }
  return grid;
}

/** Fixed-width histogram for the distribution chart. */
function buildHistogram(sortedValues, bins) {
  const n = sortedValues.length;
  if (n === 0) return [];
  const lo = sortedValues[0];
  const hi = sortedValues[n - 1];
  if (!(hi > lo)) return [{ from: round(lo, 2), to: round(hi, 2), count: n, density: 1 }];
  const width = (hi - lo) / bins;
  const counts = new Array(bins).fill(0);
  for (const v of sortedValues) {
    const i = Math.min(bins - 1, Math.floor((v - lo) / width));
    counts[i]++;
  }
  const maxCount = Math.max(...counts, 1);
  return counts.map((count, i) => ({
    from: round(lo + i * width, 2),
    to: round(lo + (i + 1) * width, 2),
    count,
    density: round(count / maxCount, 4),
  }));
}

/**
 * Analytic cross-check on the Monte Carlo aggregate.
 *
 * The mean and variance of the correlated-lognormal sum are available in
 * closed form, so we can verify the simulation converged rather than trusting
 * it. Used by the tests and exposed for diagnostics.
 *
 *   E[sum] = sum_i b_i * exp(mu_i + sigma_i^2 / 2)
 *   E[X_i X_j] = b_i b_j exp(mu_i + mu_j + (sigma_i^2 + sigma_j^2)/2 + rho_ij sigma_i sigma_j)
 */
export function analyticMoments(lines, correlation = DEFAULT_CORRELATION) {
  const active = lines.filter((l) => l.included && l.base > 0);
  if (!active.length) return null;

  let expectation = 0;
  for (const l of active) expectation += l.base * Math.exp(l.bias + (l.sigma * l.sigma) / 2);

  let second = 0;
  for (let i = 0; i < active.length; i++) {
    for (let j = 0; j < active.length; j++) {
      const a = active[i];
      const b = active[j];
      const rho = i === j
        ? 1
        : a.trade === b.trade
          ? correlation.project + correlation.trade
          : correlation.project;
      second += a.base * b.base *
        Math.exp(a.bias + b.bias + (a.sigma * a.sigma + b.sigma * b.sigma) / 2 + rho * a.sigma * b.sigma);
    }
  }

  const varianceTotal = Math.max(0, second - expectation * expectation);
  return {
    mean: round(expectation, 2),
    variance: round(varianceTotal, 2),
    sd: round(Math.sqrt(varianceTotal), 2),
    coefficientOfVariation: expectation > 0 ? round(Math.sqrt(varianceTotal) / expectation, 6) : null,
  };
}

/**
 * Reserve draw-down: how much contingency should still be unspent at each
 * point in the schedule.
 *
 * Contingency is not consumed linearly. Risk retires as work completes, so the
 * reserve still required at fraction f of the job is roughly the reserve on
 * the REMAINING scope. Showing this lets a PM see whether they are burning
 * contingency faster than they are burning risk — which is the earliest
 * warning a job gives.
 */
export function reserveDrawdown(scurvePoints, totalReserve) {
  const points = (Array.isArray(scurvePoints) ? scurvePoints : []).filter((p) => Number(p?.month) >= 0);
  const reserve = Number(totalReserve);
  if (!points.length || !Number.isFinite(reserve)) return [];
  const last = points.at(-1);
  const grand = Number(last?.cumulative) || 0;
  if (!(grand > 0)) return [];

  return points.map((p) => {
    const complete = clamp((Number(p.cumulative) || 0) / grand, 0, 1);
    const remaining = 1 - complete;
    // Reserve scales with the standard deviation of what is left, which for a
    // correlated portfolio falls roughly linearly in remaining scope, not with
    // its square root — the common factors do not diversify away.
    const stillNeeded = reserve * remaining;
    return {
      month: p.month,
      periodEnd: p.periodEnd ?? null,
      pctComplete: round(complete * 100, 1),
      reserveRemaining: round(stillNeeded, 2),
      reserveReleased: round(reserve - stillNeeded, 2),
    };
  });
}
