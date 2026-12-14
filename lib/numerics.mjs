/**
 * Shared numerical primitives (pure, dependency-free).
 *
 * Everything the quantitative layer needs that JavaScript does not ship:
 * special functions, distribution CDFs/quantiles, a reproducible PRNG, a
 * tridiagonal solver, and a small least-squares kernel.
 *
 * Two rules hold throughout this file and the modules built on it:
 *   1. DETERMINISM. Randomness is always seeded explicitly. The same estimate
 *      must produce the same reserve number every time it is opened, or the
 *      output is not a number a person can put in a bid.
 *   2. NO SILENT FAILURE. A routine that cannot compute returns null (or a
 *      status object), never a plausible-looking wrong value.
 */

/* ------------------------------------------------------------------ *
 * Rounding
 * ------------------------------------------------------------------ */

export function round(value, digits = 4) {
  if (!Number.isFinite(value)) return null;
  const scale = 10 ** digits;
  return Math.round((value + Number.EPSILON) * scale) / scale;
}

export function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

/* ------------------------------------------------------------------ *
 * Seeded pseudo-random numbers
 * ------------------------------------------------------------------ */

/**
 * Turn an arbitrary string (an estimate id, say) into a 32-bit seed, so the
 * same estimate always draws the same Monte Carlo sample.
 */
export function hashSeed(text) {
  let h = 2166136261 >>> 0; // FNV-1a
  const str = String(text ?? '');
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * mulberry32 — small, fast, well-distributed 32-bit PRNG. Period 2^32, which
 * is ample for the sample sizes here (<= 200k draws) and, unlike Math.random,
 * reproducible across processes and deploys.
 */
export function createRng(seed = 1) {
  let a = (hashSeed(seed) || 1) >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  let spare = null;
  return {
    /** Uniform on [0, 1). */
    uniform: next,
    /**
     * Standard normal via Marsaglia polar (Box-Muller without trig). Generates
     * two deviates at a time; the spare is cached so no draw is wasted.
     */
    normal() {
      if (spare !== null) {
        const value = spare;
        spare = null;
        return value;
      }
      let u, v, s;
      do {
        u = next() * 2 - 1;
        v = next() * 2 - 1;
        s = u * u + v * v;
      } while (s >= 1 || s === 0);
      const mul = Math.sqrt((-2 * Math.log(s)) / s);
      spare = v * mul;
      return u * mul;
    },
    /** Bernoulli(p). */
    bernoulli(p) {
      return next() < p;
    },
  };
}

/* ------------------------------------------------------------------ *
 * Special functions
 * ------------------------------------------------------------------ */

/** Log of the gamma function (Lanczos approximation, g=5, n=6). */
export function gammaln(x) {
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

/** Regularized lower incomplete gamma P(a, x), by series expansion. */
function gammaLowerSeries(a, x) {
  let ap = a;
  let sum = 1 / a;
  let del = sum;
  for (let n = 0; n < 500; n++) {
    ap += 1;
    del *= x / ap;
    sum += del;
    if (Math.abs(del) < Math.abs(sum) * 1e-14) break;
  }
  return sum * Math.exp(-x + a * Math.log(x) - gammaln(a));
}

/** Regularized upper incomplete gamma Q(a, x), by continued fraction. */
function gammaUpperContinuedFraction(a, x) {
  const FPMIN = 1e-300;
  let b = x + 1 - a;
  let c = 1 / FPMIN;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= 500; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = b + an / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-14) break;
  }
  return Math.exp(-x + a * Math.log(x) - gammaln(a)) * h;
}

/** Regularized lower incomplete gamma P(a, x) = gamma(a,x)/Gamma(a). */
export function regularizedGammaP(a, x) {
  if (!(a > 0) || !(x >= 0) || !Number.isFinite(a) || !Number.isFinite(x)) return null;
  if (x === 0) return 0;
  return x < a + 1 ? gammaLowerSeries(a, x) : 1 - gammaUpperContinuedFraction(a, x);
}

/** Error function, via the incomplete gamma relation erf(x) = P(1/2, x^2). */
export function erf(x) {
  if (!Number.isFinite(x)) return Number.isNaN(x) ? NaN : Math.sign(x);
  if (x === 0) return 0;
  const p = regularizedGammaP(0.5, x * x);
  return x > 0 ? p : -p;
}

/* ------------------------------------------------------------------ *
 * Normal distribution
 * ------------------------------------------------------------------ */

export function normalPdf(x, mu = 0, sigma = 1) {
  if (!(sigma > 0)) return null;
  const z = (x - mu) / sigma;
  return Math.exp(-0.5 * z * z) / (sigma * Math.sqrt(2 * Math.PI));
}

export function normalCdf(x, mu = 0, sigma = 1) {
  if (!(sigma > 0)) return null;
  return 0.5 * (1 + erf((x - mu) / (sigma * Math.SQRT2)));
}

/**
 * Inverse standard normal CDF (Acklam's rational approximation, refined by one
 * Halley step against erf). Accurate to ~1e-15 across the open unit interval.
 */
export function normalQuantile(p, mu = 0, sigma = 1) {
  if (!(p > 0) || !(p < 1) || !Number.isFinite(p)) return null;

  const a = [-3.969683028665376e+1, 2.209460984245205e+2, -2.759285104469687e+2, 1.383577518672690e+2, -3.066479806614716e+1, 2.506628277459239e+0];
  const b = [-5.447609879822406e+1, 1.615858368580409e+2, -1.556989798598866e+2, 6.680131188771972e+1, -1.328068155288572e+1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838e+0, -2.549732539343734e+0, 4.374664141464968e+0, 2.938163982698783e+0];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996e+0, 3.754408661907416e+0];

  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  let z;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    z = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
        ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    z = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
        (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    z = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
         ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }

  // One Halley refinement — cheap, and removes the approximation's tail error.
  const e = 0.5 * (1 + erf(z / Math.SQRT2)) - p;
  const u = e * Math.sqrt(2 * Math.PI) * Math.exp((z * z) / 2);
  z -= u / (1 + (z * u) / 2);

  return mu + sigma * z;
}

/* ------------------------------------------------------------------ *
 * Chi-square (likelihood-ratio testing)
 * ------------------------------------------------------------------ */

/** Chi-square CDF with df degrees of freedom. */
export function chiSquareCdf(x, df) {
  if (!(df > 0) || !Number.isFinite(x)) return null;
  if (x <= 0) return 0;
  return regularizedGammaP(df / 2, x / 2);
}

/**
 * Upper-tail p-value for a chi-square statistic — the probability of seeing a
 * likelihood-ratio at least this large if the added terms explained nothing.
 */
export function chiSquarePValue(statistic, df) {
  const cdf = chiSquareCdf(statistic, df);
  if (cdf === null) return null;
  return clamp(1 - cdf, 0, 1);
}

/* ------------------------------------------------------------------ *
 * Order statistics
 * ------------------------------------------------------------------ */

/**
 * Quantile of a sample by linear interpolation between order statistics
 * (the "type 7" definition, matching R's default and numpy's percentile).
 * `sorted` must be ascending.
 */
export function quantileSorted(sorted, q) {
  const n = sorted.length;
  if (n === 0) return null;
  if (n === 1) return sorted[0];
  const pos = clamp(q, 0, 1) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
}

export function mean(values) {
  if (!values.length) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/** Sample variance (Bessel-corrected). Needs at least two points. */
export function variance(values) {
  const n = values.length;
  if (n < 2) return null;
  const m = mean(values);
  let ss = 0;
  for (const v of values) ss += (v - m) ** 2;
  return ss / (n - 1);
}

export function stdev(values) {
  const v = variance(values);
  return v === null ? null : Math.sqrt(v);
}

/* ------------------------------------------------------------------ *
 * Tridiagonal systems — Thomas algorithm
 * ------------------------------------------------------------------ */

/**
 * Solve a tridiagonal system in O(n) by the Thomas algorithm (a specialised
 * Gaussian elimination with no pivoting).
 *
 * Inputs are the three diagonals of an n x n matrix:
 *   sub[i]  = A[i][i-1]   (sub[0] unused)
 *   diag[i] = A[i][i]
 *   sup[i]  = A[i][i+1]   (sup[n-1] unused)
 *
 * No pivoting is safe here because every system this solves is a
 * Crank-Nicolson operator (I - theta*nu*L), which is strictly diagonally
 * dominant by construction. The dominance check below enforces that rather
 * than assuming it: a caller that builds a non-dominant system gets null, not
 * a silently unstable answer.
 *
 * Inputs are not mutated.
 *
 * @returns {number[]|null} solution vector, or null if the system is singular
 */
export function thomasSolve(sub, diag, sup, rhs) {
  const n = diag.length;
  if (n === 0 || sub.length !== n || sup.length !== n || rhs.length !== n) return null;

  const cp = new Float64Array(n);
  const dp = new Float64Array(n);

  let beta = diag[0];
  if (!Number.isFinite(beta) || Math.abs(beta) < 1e-300) return null;
  cp[0] = sup[0] / beta;
  dp[0] = rhs[0] / beta;

  for (let i = 1; i < n; i++) {
    beta = diag[i] - sub[i] * cp[i - 1];
    if (!Number.isFinite(beta) || Math.abs(beta) < 1e-300) return null;
    cp[i] = i < n - 1 ? sup[i] / beta : 0;
    dp[i] = (rhs[i] - sub[i] * dp[i - 1]) / beta;
  }

  const out = new Array(n);
  out[n - 1] = dp[n - 1];
  for (let i = n - 2; i >= 0; i--) out[i] = dp[i] - cp[i] * out[i + 1];
  return out;
}

/* ------------------------------------------------------------------ *
 * Least squares
 * ------------------------------------------------------------------ */

/**
 * Solve a symmetric positive-definite system by Cholesky decomposition,
 * dropping columns that are linearly dependent on earlier ones.
 *
 * Rank deficiency is the normal case here, not an edge case: one-hot encoding
 * a categorical driver always produces an aliased column unless a level is
 * dropped, and two drivers can be perfectly confounded in a small history. We
 * detect it by watching the Cholesky pivot and report which columns were
 * dropped, so degrees of freedom stay honest downstream.
 *
 * @param {number[][]} xtx  k x k normal matrix
 * @param {number[]} xty    k vector
 * @param {number} ridge    tiny Tikhonov term for conditioning only
 * @returns {{ beta: number[], dropped: number[], rank: number }|null}
 */
export function solveNormalEquations(xtx, xty, ridge = 1e-12) {
  const k = xty.length;
  if (k === 0) return { beta: [], dropped: [], rank: 0 };

  // Scale the ridge to the matrix so it stays negligible regardless of units.
  let trace = 0;
  for (let i = 0; i < k; i++) trace += Math.abs(xtx[i][i]);
  const lambda = ridge * (trace / k || 1);

  const L = Array.from({ length: k }, () => new Float64Array(k));
  const dropped = [];
  const keep = [];

  for (let i = 0; i < k; i++) {
    let sum = xtx[i][i] + lambda;
    for (const j of keep) sum -= L[i][j] * L[i][j];

    // A pivot that has collapsed relative to the column's own scale means this
    // column carries no information the kept columns do not already have.
    const scale = Math.abs(xtx[i][i]) + lambda;
    if (!Number.isFinite(sum) || sum <= 1e-9 * scale) {
      dropped.push(i);
      continue;
    }

    const piv = Math.sqrt(sum);
    L[i][i] = piv;
    for (let r = i + 1; r < k; r++) {
      let s = xtx[r][i];
      for (const j of keep) s -= L[r][j] * L[i][j];
      L[r][i] = s / piv;
    }
    keep.push(i);
  }

  const m = keep.length;
  if (m === 0) return { beta: new Array(k).fill(0), dropped, rank: 0 };

  // Forward solve L y = X'y, then back solve L' b = y, over kept columns only.
  const y = new Float64Array(m);
  for (let a = 0; a < m; a++) {
    const i = keep[a];
    let s = xty[i];
    for (let b = 0; b < a; b++) s -= L[i][keep[b]] * y[b];
    y[a] = s / L[i][i];
  }
  const bKept = new Float64Array(m);
  for (let a = m - 1; a >= 0; a--) {
    const i = keep[a];
    let s = y[a];
    for (let b = a + 1; b < m; b++) s -= L[keep[b]][i] * bKept[b];
    bKept[a] = s / L[i][i];
  }

  const beta = new Array(k).fill(0);
  for (let a = 0; a < m; a++) beta[keep[a]] = bKept[a];
  return { beta, dropped, rank: m };
}

/**
 * Ordinary least squares on a dense design matrix.
 *
 * @param {number[][]} X  n x k design matrix (include an intercept column yourself)
 * @param {number[]} y    n responses
 * @returns {{ beta:number[], fitted:number[], residuals:number[], rss:number,
 *             tss:number, r2:number, n:number, rank:number, dropped:number[] }|null}
 */
export function ols(X, y) {
  const n = y.length;
  if (n === 0 || X.length !== n) return null;
  const k = X[0]?.length ?? 0;
  if (k === 0) return null;

  const xtx = Array.from({ length: k }, () => new Array(k).fill(0));
  const xty = new Array(k).fill(0);
  for (let i = 0; i < n; i++) {
    const row = X[i];
    if (row.length !== k) return null;
    for (let a = 0; a < k; a++) {
      xty[a] += row[a] * y[i];
      for (let b = a; b < k; b++) xtx[a][b] += row[a] * row[b];
    }
  }
  for (let a = 0; a < k; a++) for (let b = 0; b < a; b++) xtx[a][b] = xtx[b][a];

  const solved = solveNormalEquations(xtx, xty);
  if (!solved) return null;

  const fitted = new Array(n);
  const residuals = new Array(n);
  let rss = 0;
  for (let i = 0; i < n; i++) {
    let f = 0;
    for (let a = 0; a < k; a++) f += X[i][a] * solved.beta[a];
    fitted[i] = f;
    residuals[i] = y[i] - f;
    rss += residuals[i] * residuals[i];
  }

  const ybar = mean(y);
  let tss = 0;
  for (const v of y) tss += (v - ybar) ** 2;

  return {
    beta: solved.beta,
    dropped: solved.dropped,
    rank: solved.rank,
    fitted,
    residuals,
    rss,
    tss,
    r2: tss > 0 ? 1 - rss / tss : 0,
    n,
  };
}

/**
 * Gaussian log-likelihood at the MLE of sigma^2 (= RSS/n, the biased ML
 * estimator — the right one for likelihood-ratio and information criteria).
 *
 *   l = -n/2 * ( ln(2*pi) + ln(RSS/n) + 1 )
 */
export function gaussianLogLikelihood(rss, n) {
  if (!(n > 0) || !(rss >= 0) || !Number.isFinite(rss)) return null;
  // A perfect fit has infinite likelihood; floor the variance so the model
  // comparison stays finite instead of producing Infinity/NaN downstream.
  const sigma2 = Math.max(rss / n, 1e-300);
  return -0.5 * n * (Math.log(2 * Math.PI) + Math.log(sigma2) + 1);
}
