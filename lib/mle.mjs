import {
  chiSquarePValue,
  clamp,
  gaussianLogLikelihood,
  mean,
  normalCdf,
  ols,
  round,
  stdev,
} from './numerics.mjs';

/**
 * Maximum-likelihood root-cause attribution (pure, dependency-free).
 *
 * Answers the question an estimator actually asks after a bad job: "what
 * drove that?" — with a defensible statistical answer rather than a hunch.
 *
 * METHOD
 * ------
 * The response (typically log cost ratio: actual / estimated) is regressed on
 * candidate drivers by Gaussian maximum likelihood, which for a linear mean
 * function coincides with ordinary least squares. Models are then compared as
 * a NESTED family:
 *
 *   - Likelihood ratio:  LR = 2 * ( logLik_full - logLik_reduced )
 *     Under the null that the dropped terms have no effect, LR is
 *     asymptotically chi-square with df = difference in free parameters. The
 *     reported p-value is the upper tail of that chi-square.
 *
 *   - AIC = 2k - 2*logLik      (predictive; k counts sigma^2)
 *   - BIC = k*ln(n) - 2*logLik (consistent; penalises complexity harder)
 *
 *     AIC and BIC disagree on purpose. AIC picks the model that would predict
 *     the next job best; BIC picks the model most likely to be the true one.
 *     Both are reported rather than one being silently chosen.
 *
 *   - Contribution shares use the Shapley / LMG decomposition: a driver's
 *     share is its average marginal increase in R^2 over every ordering in
 *     which drivers could enter. Sequential R^2 depends on entry order and so
 *     is not an attribution; the Shapley average is order-free, non-negative,
 *     and sums exactly to the model R^2. That is the only decomposition that
 *     can honestly be labelled "this driver explains X% of the overrun".
 *
 * GUARDRAILS
 * ----------
 * Small-sample regression will happily produce a confident, meaningless
 * answer. This module refuses instead:
 *   - a minimum sample size, and a minimum ratio of rows to parameters;
 *   - categorical levels with too few observations are pooled into "Other"
 *     rather than each becoming a free parameter fitted to one job;
 *   - aliased columns are dropped by the solver and the degrees of freedom
 *     are taken from the achieved rank, never from the nominal column count,
 *     so p-values are not inflated by columns that carry no information;
 *   - the Shapley enumeration is capped, and any truncation is reported.
 */

const MIN_ROWS = 12;
const MIN_ROWS_PER_PARAM = 3;
const MIN_LEVEL_COUNT = 3;
const MAX_SHAPLEY_DRIVERS = 10; // 2^10 = 1024 subset fits, still trivial at this n

/* ------------------------------------------------------------------ *
 * Design matrix construction
 * ------------------------------------------------------------------ */

function isNumericDriver(rows, key) {
  let seen = 0;
  for (const row of rows) {
    const v = row?.[key];
    if (v === null || v === undefined || v === '') continue;
    if (typeof v === 'number' && Number.isFinite(v)) seen++;
    else return false;
  }
  return seen > 0;
}

/**
 * Encode one driver as a block of design columns.
 * Numeric  -> a single standardised column (mean 0, sd 1) so coefficients are
 *             comparable and the normal equations stay well conditioned.
 * Category -> dummy columns against a reference level. The reference is the
 *             MOST FREQUENT level, which minimises the variance of every other
 *             level's contrast. Rare levels are pooled into "Other" first.
 */
function encodeDriver(rows, key) {
  const numeric = isNumericDriver(rows, key);

  if (numeric) {
    const values = rows.map((r) => {
      const v = Number(r?.[key]);
      return Number.isFinite(v) ? v : null;
    });
    const present = values.filter((v) => v !== null);
    if (present.length < 2) return null;
    const mu = mean(present);
    const sd = stdev(present) || 1;
    if (!(sd > 0)) return null;
    return {
      key,
      kind: 'numeric',
      levels: null,
      // Missing values sit at the mean, i.e. contribute nothing to the contrast.
      columns: [{ name: key, values: values.map((v) => (v === null ? 0 : (v - mu) / sd)) }],
      center: round(mu, 6),
      scale: round(sd, 6),
    };
  }

  const labels = rows.map((r) => {
    const v = r?.[key];
    return v === null || v === undefined || v === '' ? 'Unknown' : String(v);
  });

  const counts = new Map();
  for (const l of labels) counts.set(l, (counts.get(l) ?? 0) + 1);

  const pooled = labels.map((l) => ((counts.get(l) ?? 0) >= MIN_LEVEL_COUNT ? l : 'Other'));
  const pooledCounts = new Map();
  for (const l of pooled) pooledCounts.set(l, (pooledCounts.get(l) ?? 0) + 1);

  const levels = [...pooledCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (levels.length < 2) return null; // no contrast to estimate

  const reference = levels[0][0];
  const contrasts = levels.slice(1).map(([level]) => level);

  return {
    key,
    kind: 'categorical',
    levels: levels.map(([level, count]) => ({ level, count, reference: level === reference })),
    reference,
    columns: contrasts.map((level) => ({
      name: `${key}=${level}`,
      values: pooled.map((l) => (l === level ? 1 : 0)),
    })),
  };
}

/** Assemble intercept + the chosen driver blocks into a dense design matrix. */
function buildDesign(n, blocks) {
  const columns = [{ name: '(intercept)', values: new Array(n).fill(1), driver: null }];
  for (const block of blocks) {
    for (const col of block.columns) columns.push({ ...col, driver: block.key });
  }
  const X = Array.from({ length: n }, (_, i) => columns.map((c) => c.values[i]));
  return { X, columns };
}

/**
 * Fit a model over a subset of driver blocks and return its likelihood-based
 * summary. `rank` is the achieved rank, which is what df must be built from.
 */
function fitSubset(y, blocks) {
  const n = y.length;
  const { X, columns } = buildDesign(n, blocks);
  const fit = ols(X, y);
  if (!fit) return null;

  const logLik = gaussianLogLikelihood(fit.rss, n);
  if (logLik === null) return null;

  // Free parameters = estimated coefficients (achieved rank) + sigma^2.
  const k = fit.rank + 1;
  return {
    n,
    rank: fit.rank,
    k,
    rss: fit.rss,
    tss: fit.tss,
    r2: fit.r2,
    adjR2: fit.tss > 0 && n - fit.rank > 0 ? 1 - (fit.rss / (n - fit.rank)) / (fit.tss / (n - 1)) : null,
    logLik,
    aic: 2 * k - 2 * logLik,
    bic: k * Math.log(n) - 2 * logLik,
    beta: fit.beta,
    residuals: fit.residuals,
    fitted: fit.fitted,
    columns,
    dropped: fit.dropped,
  };
}

/* ------------------------------------------------------------------ *
 * Shapley / LMG decomposition
 * ------------------------------------------------------------------ */

/**
 * Average marginal R^2 of each driver over all subsets, weighted so that every
 * ORDERING counts equally (the Shapley value of the R^2 game).
 *
 *   phi_j = sum over S not containing j of
 *             |S|! * (d-1-|S|)! / d!  *  ( R2(S + j) - R2(S) )
 *
 * The weights are the probability that, in a uniformly random ordering of the
 * d drivers, exactly the set S precedes j. Shares therefore sum to the full
 * model's R^2 exactly (up to the rank-deficiency slack noted below).
 */
function shapleyR2(y, blocks) {
  const d = blocks.length;
  if (d === 0) return { shares: [], truncated: false };
  if (d > MAX_SHAPLEY_DRIVERS) {
    return { shares: [], truncated: true, reason: `more_than_${MAX_SHAPLEY_DRIVERS}_drivers` };
  }

  // R^2 of every subset, memoised by bitmask.
  const r2ByMask = new Array(1 << d).fill(null);
  for (let mask = 0; mask < 1 << d; mask++) {
    const subset = [];
    for (let j = 0; j < d; j++) if (mask & (1 << j)) subset.push(blocks[j]);
    const fit = fitSubset(y, subset);
    r2ByMask[mask] = fit ? Math.max(0, fit.r2) : 0;
  }

  const logFact = [0];
  for (let i = 1; i <= d; i++) logFact[i] = logFact[i - 1] + Math.log(i);
  const weight = (sizeS) => Math.exp(logFact[sizeS] + logFact[d - 1 - sizeS] - logFact[d]);

  const shares = new Array(d).fill(0);
  for (let j = 0; j < d; j++) {
    const bit = 1 << j;
    for (let mask = 0; mask < 1 << d; mask++) {
      if (mask & bit) continue;
      let sizeS = 0;
      for (let b = 0; b < d; b++) if (mask & (1 << b)) sizeS++;
      shares[j] += weight(sizeS) * (r2ByMask[mask | bit] - r2ByMask[mask]);
    }
  }
  return { shares, truncated: false };
}

/* ------------------------------------------------------------------ *
 * Public API — driver attribution
 * ------------------------------------------------------------------ */

/**
 * Attribute variation in a response to a set of candidate drivers.
 *
 * @param {Array<Record<string, unknown>>} rows
 * @param {{
 *   response: string,
 *   drivers: string[],
 *   minRows?: number,
 *   alpha?: number,
 *   label?: string,
 * }} config
 */
export function attributeDrivers(rows, config) {
  const data = Array.isArray(rows) ? rows : [];
  const responseKey = config?.response;
  const driverKeys = Array.isArray(config?.drivers) ? [...new Set(config.drivers)] : [];
  const alpha = Number.isFinite(Number(config?.alpha)) ? Number(config.alpha) : 0.05;
  const minRows = Math.max(4, Math.floor(Number(config?.minRows ?? MIN_ROWS)));

  if (!responseKey || driverKeys.length === 0) {
    return { status: 'invalid_context', reason: 'response and at least one driver are required' };
  }

  // Keep only rows with a usable response.
  const usable = data.filter((r) => Number.isFinite(Number(r?.[responseKey])));
  const y = usable.map((r) => Number(r[responseKey]));
  const n = y.length;

  if (n < minRows) {
    return { status: 'insufficient_data', reason: `fewer_than_${minRows}_rows`, sampleSize: n };
  }
  // A RELATIVE test, not `stdev > 0`. Summing n copies of the same value does
  // not give exactly n times it in floating point, so a genuinely constant
  // response still reports a standard deviation around 1e-17 — enough to slip
  // past an exact-zero guard and produce an R^2 in the millions from a total
  // sum of squares that is pure rounding noise.
  const responseSd = stdev(y) ?? 0;
  const responseScale = Math.abs(mean(y) ?? 0) + 1;
  if (!(responseSd > 1e-12 * responseScale)) {
    return { status: 'no_variation', reason: 'response_is_constant', sampleSize: n };
  }

  // Encode drivers, discarding any that cannot form a contrast.
  const blocks = [];
  const skipped = [];
  for (const key of driverKeys) {
    const block = encodeDriver(usable, key);
    if (block) blocks.push(block);
    else skipped.push({ driver: key, reason: 'no_usable_contrast' });
  }
  if (blocks.length === 0) {
    return { status: 'insufficient_data', reason: 'no_usable_drivers', sampleSize: n, skipped };
  }

  // Budget parameters against sample size — drop the widest blocks first if
  // the full model would be over-parameterised.
  const paramBudget = Math.max(1, Math.floor(n / MIN_ROWS_PER_PARAM) - 1);
  blocks.sort((a, b) => a.columns.length - b.columns.length);
  const kept = [];
  let used = 0;
  for (const block of blocks) {
    if (used + block.columns.length <= paramBudget) {
      kept.push(block);
      used += block.columns.length;
    } else {
      skipped.push({ driver: block.key, reason: 'exceeds_parameter_budget', columns: block.columns.length });
    }
  }
  if (kept.length === 0) {
    return { status: 'insufficient_data', reason: 'sample_too_small_for_any_driver', sampleSize: n, skipped };
  }

  const nullModel = fitSubset(y, []);
  const fullModel = fitSubset(y, kept);
  if (!nullModel || !fullModel) return { status: 'failed', reason: 'fit_failed', sampleSize: n };

  // ---- omnibus test: does the driver set explain anything at all? ----
  const omnibusDf = Math.max(0, fullModel.rank - nullModel.rank);
  const omnibusLr = 2 * (fullModel.logLik - nullModel.logLik);
  const omnibus = {
    likelihoodRatio: round(omnibusLr, 4),
    df: omnibusDf,
    pValue: omnibusDf > 0 ? round(chiSquarePValue(Math.max(0, omnibusLr), omnibusDf), 6) : null,
    significant: omnibusDf > 0 ? chiSquarePValue(Math.max(0, omnibusLr), omnibusDf) < alpha : false,
    r2: round(fullModel.r2, 4),
    adjR2: round(fullModel.adjR2, 4),
  };

  // ---- per-driver tests: full vs full-minus-this-driver ----
  const { shares, truncated } = shapleyR2(y, kept);
  const shareTotal = shares.reduce((s, v) => s + Math.max(0, v), 0);

  const drivers = kept.map((block, index) => {
    const reduced = fitSubset(y, kept.filter((_, i) => i !== index));
    const df = reduced ? Math.max(0, fullModel.rank - reduced.rank) : 0;
    const lr = reduced ? 2 * (fullModel.logLik - reduced.logLik) : 0;
    const p = df > 0 ? chiSquarePValue(Math.max(0, lr), df) : null;
    const share = shares[index] ?? 0;

    return {
      driver: block.key,
      kind: block.kind,
      levels: block.levels,
      parameters: block.columns.length,
      df,
      likelihoodRatio: round(Math.max(0, lr), 4),
      pValue: p === null ? null : round(p, 6),
      significant: p !== null && p < alpha,
      // Drop in R^2 if this driver alone is removed last (order-dependent).
      deltaR2IfRemoved: reduced ? round(Math.max(0, fullModel.r2 - reduced.r2), 4) : null,
      // Order-free attribution: this is the number to quote.
      shapleyR2: round(Math.max(0, share), 4),
      contributionPct: shareTotal > 0 ? round((Math.max(0, share) / shareTotal) * 100, 1) : null,
      aicIfRemoved: reduced ? round(reduced.aic, 3) : null,
      bicIfRemoved: reduced ? round(reduced.bic, 3) : null,
    };
  });

  drivers.sort((a, b) => (b.shapleyR2 ?? 0) - (a.shapleyR2 ?? 0));

  // ---- forward stepwise selection, reported under both criteria ----
  const stepwise = (criterion) => {
    const remaining = kept.map((_, i) => i);
    const chosen = [];
    let current = nullModel;
    const path = [];
    while (remaining.length) {
      let best = null;
      for (const idx of remaining) {
        const candidate = fitSubset(y, [...chosen, idx].map((i) => kept[i]));
        if (!candidate) continue;
        const score = criterion === 'aic' ? candidate.aic : candidate.bic;
        if (!best || score < best.score) best = { idx, candidate, score };
      }
      const currentScore = criterion === 'aic' ? current.aic : current.bic;
      if (!best || best.score >= currentScore) break; // no further improvement
      path.push({
        added: kept[best.idx].key,
        [criterion]: round(best.score, 3),
        delta: round(best.score - currentScore, 3),
        r2: round(best.candidate.r2, 4),
      });
      chosen.push(best.idx);
      remaining.splice(remaining.indexOf(best.idx), 1);
      current = best.candidate;
    }
    return {
      criterion,
      selected: chosen.map((i) => kept[i].key),
      path,
      r2: round(current.r2, 4),
      aic: round(current.aic, 3),
      bic: round(current.bic, 3),
    };
  };

  // ---- coefficients of the full model, in interpretable units ----
  const coefficients = fullModel.columns.map((col, i) => ({
    term: col.name,
    driver: col.driver,
    coefficient: round(fullModel.beta[i], 6),
    // The response is a log ratio in the intended use, so exp(beta) - 1 reads
    // as a percentage effect. Callers that pass a raw response ignore this.
    multiplicativeEffectPct: col.name === '(intercept)' ? null : round((Math.exp(fullModel.beta[i]) - 1) * 100, 2),
    aliased: fullModel.dropped.includes(i),
  }));

  return {
    status: 'ok',
    label: config?.label ?? null,
    sampleSize: n,
    response: responseKey,
    alpha,
    omnibus,
    drivers,
    coefficients,
    models: {
      null: { logLik: round(nullModel.logLik, 4), aic: round(nullModel.aic, 3), bic: round(nullModel.bic, 3), k: nullModel.k },
      full: {
        logLik: round(fullModel.logLik, 4),
        aic: round(fullModel.aic, 3),
        bic: round(fullModel.bic, 3),
        k: fullModel.k,
        r2: round(fullModel.r2, 4),
        adjR2: round(fullModel.adjR2, 4),
        residualSd: round(Math.sqrt(fullModel.rss / Math.max(1, n - fullModel.rank)), 6),
      },
    },
    selection: { aic: stepwise('aic'), bic: stepwise('bic') },
    shapleyTruncated: truncated,
    skipped,
  };
}

/* ------------------------------------------------------------------ *
 * Censored lognormal MLE — the competitive-price model
 * ------------------------------------------------------------------ */

/**
 * Nelder-Mead simplex minimisation. Derivative-free, deterministic, and more
 * than adequate for the smooth two-parameter likelihoods here.
 */
function nelderMead(objective, start, { maxIter = 400, tol = 1e-10 } = {}) {
  const d = start.length;
  const alpha = 1, gamma = 2, rho = 0.5, sigma = 0.5;

  // Initial simplex: perturb each coordinate by 5% (or a fixed step at zero).
  const simplex = [start.slice()];
  for (let i = 0; i < d; i++) {
    const p = start.slice();
    p[i] = p[i] !== 0 ? p[i] * 1.05 : 0.05;
    simplex.push(p);
  }

  let values = simplex.map(objective);

  for (let iter = 0; iter < maxIter; iter++) {
    const order = simplex.map((_, i) => i).sort((a, b) => values[a] - values[b]);
    const best = order[0];
    const worst = order[d];
    const secondWorst = order[d - 1];

    if (Math.abs(values[worst] - values[best]) < tol * (Math.abs(values[best]) + tol)) break;

    const centroid = new Array(d).fill(0);
    for (const i of order.slice(0, d)) for (let j = 0; j < d; j++) centroid[j] += simplex[i][j] / d;

    const reflect = centroid.map((c, j) => c + alpha * (c - simplex[worst][j]));
    const fReflect = objective(reflect);

    if (fReflect < values[best]) {
      const expand = centroid.map((c, j) => c + gamma * (reflect[j] - c));
      const fExpand = objective(expand);
      if (fExpand < fReflect) { simplex[worst] = expand; values[worst] = fExpand; }
      else { simplex[worst] = reflect; values[worst] = fReflect; }
    } else if (fReflect < values[secondWorst]) {
      simplex[worst] = reflect;
      values[worst] = fReflect;
    } else {
      const contract = centroid.map((c, j) => c + rho * (simplex[worst][j] - c));
      const fContract = objective(contract);
      if (fContract < values[worst]) { simplex[worst] = contract; values[worst] = fContract; }
      else {
        for (const i of order.slice(1)) {
          simplex[i] = simplex[i].map((v, j) => simplex[best][j] + sigma * (v - simplex[best][j]));
          values[i] = objective(simplex[i]);
        }
      }
    }
  }

  let bestIdx = 0;
  for (let i = 1; i <= d; i++) if (values[i] < values[bestIdx]) bestIdx = i;
  return { x: simplex[bestIdx], value: values[bestIdx] };
}

/**
 * Weakly-informative prior on the competitive spread, used to shrink the fit
 * when the bid history is thin. These are deliberately mild: a competing low
 * bid typically lands within a few percent of ours, with a spread of roughly
 * 10-15% on subcontract site work. They are a starting point that real data
 * overwhelms quickly, not an assertion about any particular market.
 */
export const COMPETITIVE_PRIOR = Object.freeze({
  mu: 0.02,          // competitors land ~2% above our historical bid on average
  sigma: 0.13,       // ~13% log spread between competing bids
  strength: 6,       // prior carries the weight of six observations
});

/**
 * Fit the distribution of the LOW COMPETING BID relative to our own bid, from
 * a censored bid history.
 *
 * THE CENSORING IS THE WHOLE POINT. A bid history is not a clean sample:
 *   - We lost AND know the award  -> we observe the competing low bid exactly.
 *   - We lost and do not know it  -> we only know it was BELOW our number
 *                                    (left-censored at our bid).
 *   - We won                      -> we only know it was ABOVE our number
 *                                    (right-censored at our bid).
 *
 * Throwing away the censored records would bias the fit badly: the wins are
 * exactly the jobs where competitors were expensive, so dropping them makes
 * the market look cheaper and more competitive than it is. The likelihood
 * below uses all three record types.
 *
 * With r = (competing low bid) / (our bid) and y = ln r ~ N(mu, sigma^2):
 *
 *   exact       ->  ln( phi((y-mu)/sigma) / sigma )
 *   we won      ->  ln( 1 - Phi((0-mu)/sigma) )   [competitor above our bid]
 *   we lost     ->  ln(     Phi((0-mu)/sigma) )   [competitor below our bid]
 *
 * @param {Array<{ourBid:number, awardedAmount?:number|null, won:boolean}>} history
 */
export function fitCompetitiveModel(history, options = {}) {
  const prior = { ...COMPETITIVE_PRIOR, ...(options.prior ?? {}) };
  const usePrior = options.usePrior !== false;

  const exact = [];   // observed ln ratio
  const rightCensored = []; // we won: ln ratio > threshold
  const leftCensored = [];  // we lost, amount unknown: ln ratio < threshold

  for (const rec of Array.isArray(history) ? history : []) {
    const ourBid = Number(rec?.ourBid);
    if (!Number.isFinite(ourBid) || ourBid <= 0) continue;
    const awarded = Number(rec?.awardedAmount);
    const won = Boolean(rec?.won);

    if (!won && Number.isFinite(awarded) && awarded > 0) {
      exact.push(Math.log(awarded / ourBid));
    } else if (won) {
      rightCensored.push(0); // competitor > our bid  =>  ln ratio > 0
    } else {
      leftCensored.push(0);  // competitor < our bid  =>  ln ratio < 0
    }
  }

  const total = exact.length + rightCensored.length + leftCensored.length;
  if (total === 0) {
    return { status: 'no_history', reason: 'no_usable_bid_records', sampleSize: 0 };
  }

  // The likelihood is flat in sigma unless something pins the spread down;
  // without at least one exact observation only the prior can supply it.
  if (exact.length === 0 && !usePrior) {
    return { status: 'insufficient_evidence', reason: 'no_observed_award_amounts', sampleSize: total };
  }

  const negLogLik = ([mu, logSigma]) => {
    const sigma = Math.exp(logSigma);
    if (!Number.isFinite(sigma) || sigma <= 1e-6 || sigma > 5) return 1e12;
    let nll = 0;

    for (const y of exact) {
      const z = (y - mu) / sigma;
      nll += 0.5 * z * z + Math.log(sigma) + 0.5 * Math.log(2 * Math.PI);
    }
    for (const t of rightCensored) {
      const p = 1 - normalCdf((t - mu) / sigma);
      nll -= Math.log(Math.max(p, 1e-12));
    }
    for (const t of leftCensored) {
      const p = normalCdf((t - mu) / sigma);
      nll -= Math.log(Math.max(p, 1e-12));
    }

    if (usePrior) {
      // Ridge toward the prior, scaled by prior.strength pseudo-observations.
      const w = prior.strength;
      nll += (w / 2) * ((mu - prior.mu) / prior.sigma) ** 2;
      nll += (w / 2) * (Math.log(sigma / prior.sigma)) ** 2;
    }
    return nll;
  };

  const start = [
    exact.length ? mean(exact) : prior.mu,
    Math.log(exact.length > 1 ? Math.max(stdev(exact) ?? prior.sigma, 0.02) : prior.sigma),
  ];
  const fit = nelderMead(negLogLik, start);
  const mu = fit.x[0];
  const sigma = Math.exp(fit.x[1]);

  if (!Number.isFinite(mu) || !Number.isFinite(sigma) || sigma <= 0) {
    return { status: 'failed', reason: 'optimizer_did_not_converge', sampleSize: total };
  }

  // How much of the answer is data and how much is the prior?
  const effectiveN = exact.length + 0.5 * (rightCensored.length + leftCensored.length);
  const priorWeight = usePrior ? prior.strength / (prior.strength + effectiveN) : 0;

  const strength =
    exact.length >= 8 && total >= 20 ? 'high'
    : exact.length >= 3 && total >= 8 ? 'medium'
    : 'low';

  return {
    status: 'ok',
    mu: round(mu, 6),
    sigma: round(sigma, 6),
    // Readable form: competitors bid this much above/below us on average.
    medianCompetitorRatio: round(Math.exp(mu), 6),
    spreadPct: round((Math.exp(sigma) - 1) * 100, 2),
    sampleSize: total,
    exactObservations: exact.length,
    wins: rightCensored.length,
    lossesWithoutAmount: leftCensored.length,
    effectiveSampleSize: round(effectiveN, 2),
    priorWeight: round(priorWeight, 4),
    usedPrior: usePrior,
    strength,
    negLogLik: round(fit.value, 6),
  };
}

/**
 * Probability of winning at bid price `price`, given a reference bid level
 * (what we would normally have charged) and a fitted competitive model.
 *
 * We win when the low competing bid exceeds our price:
 *   P(win) = P( reference * exp(mu + sigma*Z) > price )
 *          = 1 - Phi( ( ln(price/reference) - mu ) / sigma )
 */
export function winProbability(model, price, reference) {
  if (!model || model.status !== 'ok') return null;
  const p = Number(price);
  const ref = Number(reference);
  if (!Number.isFinite(p) || p <= 0 || !Number.isFinite(ref) || ref <= 0) return null;
  const z = (Math.log(p / ref) - model.mu) / model.sigma;
  return clamp(1 - normalCdf(z), 0, 1);
}
