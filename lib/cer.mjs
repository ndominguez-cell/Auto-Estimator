import {
  normalizeItemKey,
  normalizeTrade,
  normalizeUnit,
} from './cost-observations.mjs';
import { normalQuantile } from './numerics.mjs';

/**
 * Parametric cost model (pure, dependency-free).
 *
 * Fits a power-law cost-estimating relationship  total = a * qty^b  by ordinary
 * least squares in log-log space:  ln(total) = ln(a) + b*ln(qty).
 * b < 1 indicates economies of scale (unit cost falls as quantity rises).
 *
 * Customer-facing honesty guardrails:
 *   - A model is only returned when it has enough distinct data points AND the
 *     fit explains enough variance (R^2). Otherwise status is 'insufficient' —
 *     we never extrapolate from two points and call it a prediction.
 *   - Predictions carry the sample size and R^2 so the UI can show the model's
 *     strength, not just a number.
 */

const MIN_SAMPLES = 6;
const MIN_R2 = 0.5;

function round(value, digits = 4) {
  if (!Number.isFinite(value)) return null;
  const scale = 10 ** digits;
  return Math.round((value + Number.EPSILON) * scale) / scale;
}

/**
 * Fit a CER for one comparable group.
 * @param {Array<{trade:string,itemKey:string,unit:string,quantity:number,unitCost:number}>} observations
 * @param {{trade:string,itemKey:string,unit:string,minSamples?:number}} target
 */
export function fitCer(observations, target) {
  const trade = normalizeTrade(target?.trade);
  const itemKey = normalizeItemKey(target?.itemKey);
  const unit = normalizeUnit(target?.unit);
  const minSamples = Math.max(3, Math.floor(target?.minSamples ?? MIN_SAMPLES));

  if (!trade || !itemKey || !unit) {
    return { status: 'invalid_context', reason: 'trade, item, and unit are required' };
  }

  const pts = [];
  for (const o of observations ?? []) {
    if (normalizeTrade(o.trade) !== trade) continue;
    if (normalizeItemKey(o.itemKey) !== itemKey) continue;
    if (normalizeUnit(o.unit) !== unit) continue;
    const qty = Number(o.quantity);
    const unitCost = Number(o.unitCost);
    const total = qty * unitCost;
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(total) || total <= 0) continue;
    pts.push({ x: Math.log(qty), y: Math.log(total), qty, total });
  }

  if (pts.length < minSamples) {
    return { status: 'insufficient', reason: `fewer_than_${minSamples}_points`, sampleSize: pts.length };
  }

  const n = pts.length;
  const meanX = pts.reduce((s, p) => s + p.x, 0) / n;
  const meanY = pts.reduce((s, p) => s + p.y, 0) / n;
  let sxx = 0, sxy = 0, syy = 0;
  for (const p of pts) {
    sxx += (p.x - meanX) ** 2;
    sxy += (p.x - meanX) * (p.y - meanY);
    syy += (p.y - meanY) ** 2;
  }

  if (sxx <= 1e-12) {
    // All quantities effectively identical — cannot fit a scaling exponent.
    return { status: 'insufficient', reason: 'no_quantity_variation', sampleSize: n };
  }

  const b = sxy / sxx;               // exponent
  const lnA = meanY - b * meanX;
  const a = Math.exp(lnA);           // coefficient
  const r2 = syy > 0 ? (sxy * sxy) / (sxx * syy) : 0;

  // Residual standard error in log space (proxy for prediction spread).
  let ssRes = 0;
  for (const p of pts) {
    const yHat = lnA + b * p.x;
    ssRes += (p.y - yHat) ** 2;
  }
  const logResidualStdError = n > 2 ? Math.sqrt(ssRes / (n - 2)) : null;

  if (r2 < MIN_R2) {
    return { status: 'weak_fit', reason: 'r2_below_threshold', sampleSize: n, r2: round(r2) };
  }

  return {
    status: 'model',
    trade,
    itemKey,
    unit,
    a: round(a, 6),
    b: round(b, 4),
    r2: round(r2, 4),
    sampleSize: n,
    logResidualStdError: round(logResidualStdError, 4),
    // Retained so callers can form a proper OLS PREDICTION interval, which
    // needs the leverage of the target quantity, not just the residual spread:
    //   se_pred(q) = s * sqrt( 1 + 1/n + (ln q - meanLogQty)^2 / sxx )
    // The 1 is the new observation's own noise, 1/n the uncertainty in the
    // fitted mean, and the third term the penalty for predicting far from the
    // centre of the data. Without it, extrapolation looks as tight as
    // interpolation, which is exactly the error that makes a reserve too small.
    meanLogQty: round(meanX, 6),
    sxx: round(sxx, 6),
    qtyRange: { min: round(Math.min(...pts.map((p) => p.qty))), max: round(Math.max(...pts.map((p) => p.qty))) },
    scaleEffect: b < 0.98 ? 'economies_of_scale' : b > 1.02 ? 'diseconomies_of_scale' : 'linear',
  };
}

/**
 * Predict total (and implied unit price) for a quantity from a fitted model.
 *
 * When the model carries the leverage terms, an interval is returned alongside
 * the point estimate. The interval is a PREDICTION interval (where the next
 * actual will land), not a confidence interval on the fitted line — the latter
 * is much narrower and would understate the risk of relying on the model.
 *
 * @param {number} [level=0.8] two-sided coverage for the interval
 */
export function predictFromCer(model, qty, level = 0.8) {
  const quantity = Number(qty);
  if (!model || model.status !== 'model' || !Number.isFinite(quantity) || quantity <= 0) return null;
  const total = model.a * quantity ** model.b;
  const withinRange = quantity >= model.qtyRange.min && quantity <= model.qtyRange.max;

  let interval = null;
  let logPredictionStdError = null;
  if (
    Number.isFinite(model.logResidualStdError) && model.logResidualStdError > 0 &&
    Number.isFinite(model.meanLogQty) && Number.isFinite(model.sxx) && model.sxx > 0
  ) {
    const leverage = (Math.log(quantity) - model.meanLogQty) ** 2 / model.sxx;
    logPredictionStdError = model.logResidualStdError * Math.sqrt(1 + 1 / model.sampleSize + leverage);
    const z = normalQuantile(0.5 + Math.min(0.4999, Math.max(0, Number(level) || 0.8)) / 2);
    if (z !== null) {
      interval = {
        level: round(Number(level) || 0.8, 3),
        lowTotal: round(total * Math.exp(-z * logPredictionStdError), 2),
        highTotal: round(total * Math.exp(z * logPredictionStdError), 2),
        lowUnitPrice: round((total * Math.exp(-z * logPredictionStdError)) / quantity, 2),
        highUnitPrice: round((total * Math.exp(z * logPredictionStdError)) / quantity, 2),
      };
    }
  }

  return {
    total: round(total, 2),
    unitPrice: round(total / quantity, 2),
    withinRange, // extrapolation flag — a prediction outside the observed range is weaker
    r2: model.r2,
    sampleSize: model.sampleSize,
    logPredictionStdError: round(logPredictionStdError, 6),
    interval,
  };
}

/**
 * Enumerate every comparable group in the evidence and fit a CER for each,
 * returning only groups that produced a usable model (status 'model').
 */
export function fitAllCers(observations, { minSamples = MIN_SAMPLES } = {}) {
  const groups = new Map();
  for (const o of observations ?? []) {
    const trade = normalizeTrade(o.trade);
    const itemKey = normalizeItemKey(o.itemKey);
    const unit = normalizeUnit(o.unit);
    if (!trade || !itemKey || !unit) continue;
    const key = `${trade}|${itemKey}|${unit}`;
    if (!groups.has(key)) groups.set(key, { trade, itemKey, unit });
  }
  const models = [];
  for (const target of groups.values()) {
    const model = fitCer(observations, { ...target, minSamples });
    if (model.status === 'model') models.push(model);
  }
  return models.sort((a, b) => b.sampleSize - a.sampleSize);
}
