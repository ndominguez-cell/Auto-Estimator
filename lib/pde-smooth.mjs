import { thomasSolve, round, mean } from './numerics.mjs';

/**
 * Crank-Nicolson smoothing of noisy one-dimensional series (pure,
 * dependency-free).
 *
 * Solves the diffusion equation
 *
 *     du/dtau = nu * d2u/dx2 + s(x, tau)
 *
 * with the Crank-Nicolson scheme (theta = 1/2): the average of the explicit
 * and implicit Euler steps, which is second-order accurate in BOTH space and
 * time and unconditionally stable, so the diffusion number r = nu*dtau/dx^2
 * may be taken large without the solution blowing up. Each step is a
 * tridiagonal solve handled by the Thomas algorithm in O(n).
 *
 * WHY A PDE AND NOT A MOVING AVERAGE
 * ----------------------------------
 * Linear diffusion for total time T is exactly a Gaussian blur of bandwidth
 * sqrt(2*nu*T), so a smoothing "strength" has a defined meaning in data units
 * instead of being an arbitrary window length. More importantly the scheme
 * generalises: with a state-dependent diffusivity the same solver becomes an
 * edge-preserving filter, which a moving average can never be.
 *
 * WHERE IT IS USED HERE
 * ---------------------
 * The series this platform works with are short and sparse — a handful of
 * monthly index points, or an empirical win rate computed from a few dozen
 * bids per price bucket. Raw, they are too noisy to differentiate or to fit
 * against; over-smoothed, real turning points (a genuine asphalt spike, the
 * price where the win rate actually falls off a cliff) are erased. Peak-aware
 * diffusion is the honest middle: flatten sampling noise, keep real structure.
 *
 * BOUNDARY CONDITIONS
 * -------------------
 * Homogeneous Neumann (zero-flux) at both ends, discretised by reflection.
 * A Dirichlet condition would drag the ends toward an arbitrary value; zero
 * flux instead conserves the series mean exactly, which for a cost or price
 * series means smoothing never invents or destroys total dollars. The tests
 * assert that conservation.
 *
 * HONESTY NOTE
 * ------------
 * This module makes no claim about how much smoothing improves anything. It
 * returns measured diagnostics — how much the series actually moved, what
 * bandwidth was applied, how well mass was conserved — and callers report
 * those. Any fixed "improves confidence by X%" figure would be marketing, not
 * a measurement, and is deliberately absent.
 */

const DEFAULT_STEPS = 12;

/** Largest per-step diffusion number before Crank-Nicolson starts to ring. */
const MAX_DIFFUSION_NUMBER_PER_STEP = 1.5;

/** Hard ceiling on step count so a huge strength cannot run unboundedly. */
const MAX_STEPS = 4000;

/**
 * Peak-aware diffusivity (Perona-Malik). Near a steep gradient g the local
 * diffusivity falls off as 1/(1 + (g/kappa)^2), so smoothing is suppressed
 * exactly where the series has real structure and proceeds at full rate on the
 * flat, noise-dominated stretches.
 *
 * kappa is the gradient scale that separates "noise" from "feature": gradients
 * well below kappa are smoothed normally, gradients well above it are largely
 * preserved.
 */
function peronaMalikWeights(u, kappa) {
  const n = u.length;
  const w = new Float64Array(n + 1); // w[i] is the diffusivity on the face between i-1 and i
  for (let i = 1; i < n; i++) {
    const g = u[i] - u[i - 1];
    const ratio = kappa > 0 ? g / kappa : 0;
    w[i] = 1 / (1 + ratio * ratio);
  }
  w[0] = 0; // zero flux across the left boundary
  w[n] = 0; // zero flux across the right boundary
  return w;
}

/** Uniform diffusivity with zero-flux ends — the classic linear heat equation. */
function constantWeights(n) {
  const w = new Float64Array(n + 1).fill(1);
  w[0] = 0;
  w[n] = 0;
  return w;
}

/**
 * Estimate a sensible kappa from the data: the median absolute first
 * difference, scaled up. Gradients at or below the typical step are treated as
 * noise; the occasional much larger jump is treated as signal.
 */
function autoKappa(values) {
  const diffs = [];
  for (let i = 1; i < values.length; i++) diffs.push(Math.abs(values[i] - values[i - 1]));
  if (!diffs.length) return 1;
  diffs.sort((a, b) => a - b);
  const median = diffs[Math.floor(diffs.length / 2)];
  // A dead-flat series has median 0; fall back to the range so kappa stays positive.
  if (median > 0) return median * 1.4826;
  const span = Math.max(...values) - Math.min(...values);
  return span > 0 ? span / 10 : 1;
}

/**
 * One Crank-Nicolson step on a non-uniform-diffusivity grid.
 *
 * The spatial operator is the flux-conservative
 *   (L u)_i = ( w[i+1]*(u[i+1]-u[i]) - w[i]*(u[i]-u[i-1]) ) / dx^2
 * with w = 0 on the outer faces giving zero flux. Written this way the
 * operator's rows sum to zero, which is precisely why the discrete mean is
 * conserved.
 *
 * The step solves  (I - (r/2) L) u_new = (I + (r/2) L) u_old + dtau*s.
 */
function crankNicolsonStep(u, w, r, source) {
  const n = u.length;
  const half = r / 2;

  const sub = new Array(n).fill(0);
  const diag = new Array(n).fill(0);
  const sup = new Array(n).fill(0);
  const rhs = new Array(n).fill(0);

  for (let i = 0; i < n; i++) {
    const wl = w[i];      // face to the left of node i
    const wr = w[i + 1];  // face to the right of node i

    // Implicit side: I - (r/2) L
    sub[i] = -half * wl;
    diag[i] = 1 + half * (wl + wr);
    sup[i] = -half * wr;

    // Explicit side: (I + (r/2) L) u_old
    const left = i > 0 ? u[i - 1] : u[i];
    const right = i < n - 1 ? u[i + 1] : u[i];
    const lu = wr * (right - u[i]) - wl * (u[i] - left);
    rhs[i] = u[i] + half * lu + (source ? source[i] : 0);
  }

  return thomasSolve(sub, diag, sup, rhs);
}

/**
 * Smooth a series by Crank-Nicolson diffusion.
 *
 * @param {number[]} values                  the noisy series, evenly spaced
 * @param {object} [options]
 * @param {number} [options.strength=0.5]    total diffusion r = nu*T/dx^2 accumulated
 *                                           across all steps; 0 leaves the series untouched
 * @param {number} [options.steps=12]        time steps (accuracy, not strength)
 * @param {'constant'|'peak_aware'} [options.mode='peak_aware']
 * @param {number} [options.kappa]           gradient scale for peak_aware; auto-estimated if omitted
 * @param {number[]} [options.source]        optional per-node source term s(x), applied each step
 * @returns {{status:string, values?:number[], diagnostics?:object, reason?:string}}
 */
export function crankNicolsonSmooth(values, options = {}) {
  const raw = Array.isArray(values) ? values.map(Number) : [];
  if (raw.length === 0) return { status: 'invalid', reason: 'empty_series' };
  if (raw.some((v) => !Number.isFinite(v))) return { status: 'invalid', reason: 'non_finite_values' };
  // Two points cannot express curvature; diffusion is a no-op on them anyway.
  if (raw.length < 3) {
    return {
      status: 'ok',
      values: raw.slice(),
      diagnostics: { applied: false, reason: 'series_too_short', n: raw.length },
    };
  }

  const strength = Number(options.strength ?? 0.5);
  if (!Number.isFinite(strength) || strength < 0) {
    return { status: 'invalid', reason: 'strength_must_be_non_negative' };
  }
  if (strength === 0) {
    return { status: 'ok', values: raw.slice(), diagnostics: { applied: false, reason: 'zero_strength', n: raw.length } };
  }

  // Crank-Nicolson is unconditionally STABLE but not L-stable: the per-step
  // amplification of a mode with eigenvalue L is (1 - rL/2)/(1 + rL/2), which
  // tends to -1 rather than 0 as r grows. High-frequency content therefore
  // does not decay at large r — it flips sign each step and rings. The
  // discrete Neumann Laplacian has L at most 4, so holding r <= 1.5 per step
  // keeps the worst amplification at about -0.5 and the ringing is damped.
  //
  // Steps are therefore raised automatically to whatever the requested
  // strength needs. Steps control accuracy; `strength` alone controls how much
  // smoothing happens, so adding steps never changes the intended result.
  const requestedSteps = Math.max(1, Math.floor(Number(options.steps ?? DEFAULT_STEPS)));
  const stepsForStability = Math.ceil(strength / MAX_DIFFUSION_NUMBER_PER_STEP);
  const steps = Math.max(1, Math.min(MAX_STEPS, Math.max(requestedSteps, stepsForStability)));
  const mode = options.mode === 'constant' ? 'constant' : 'peak_aware';
  const kappa = Number.isFinite(Number(options.kappa)) && Number(options.kappa) > 0
    ? Number(options.kappa)
    : autoKappa(raw);

  const n = raw.length;
  const r = strength / steps; // diffusion number per step
  const source = Array.isArray(options.source) && options.source.length === n
    ? options.source.map((s) => Number(s) / steps)
    : null;

  let u = raw.slice();
  for (let step = 0; step < steps; step++) {
    // Recomputing the weights each step is what makes the filter nonlinear:
    // as noise flattens, kappa-sized gradients stop being protected, while
    // true edges stay steep and stay protected.
    const w = mode === 'peak_aware' ? peronaMalikWeights(u, kappa) : constantWeights(n);
    const next = crankNicolsonStep(u, w, r, source);
    if (!next) return { status: 'failed', reason: 'singular_system_at_step_' + step };
    u = next;
  }

  // ---- measured diagnostics (no asserted improvement claims) ----
  const meanBefore = mean(raw);
  const meanAfter = mean(u);
  let ssResidual = 0;
  let maxShift = 0;
  for (let i = 0; i < n; i++) {
    const d = raw[i] - u[i];
    ssResidual += d * d;
    if (Math.abs(d) > maxShift) maxShift = Math.abs(d);
  }
  const rmsShift = Math.sqrt(ssResidual / n);

  const roughness = (series) => {
    let s = 0;
    for (let i = 1; i < series.length - 1; i++) {
      const d2 = series[i + 1] - 2 * series[i] + series[i - 1];
      s += d2 * d2;
    }
    return s;
  };
  const roughBefore = roughness(raw);
  const roughAfter = roughness(u);

  const scale = Math.abs(meanBefore) > 1e-12 ? Math.abs(meanBefore) : 1;

  return {
    status: 'ok',
    values: u.map((v) => round(v, 8)),
    diagnostics: {
      applied: true,
      n,
      mode,
      steps,
      strength: round(strength, 6),
      diffusionNumberPerStep: round(r, 6),
      kappa: round(kappa, 6),
      // Linear diffusion of total r is a Gaussian blur of this many samples.
      equivalentGaussianBandwidthSamples: round(Math.sqrt(2 * strength), 4),
      rmsShift: round(rmsShift, 8),
      rmsShiftPctOfMean: round((rmsShift / scale) * 100, 4),
      maxShift: round(maxShift, 8),
      // Measured curvature reduction: how much second-difference energy the
      // filter actually removed from THIS series. Not a general claim.
      roughnessBefore: round(roughBefore, 8),
      roughnessAfter: round(roughAfter, 8),
      roughnessReductionPct: roughBefore > 0 ? round((1 - roughAfter / roughBefore) * 100, 2) : null,
      // Zero-flux boundaries conserve the mean exactly; this is the numerical
      // check that the discretisation is doing what the theory says.
      meanBefore: round(meanBefore, 8),
      meanAfter: round(meanAfter, 8),
      meanDriftPct: round(((meanAfter - meanBefore) / scale) * 100, 8),
    },
  };
}

/**
 * Smooth a dated series (the shape material_index_points and monthly rollups
 * arrive in) while leaving the period labels untouched.
 *
 * @param {Array<{period: string, value: number}>} points
 */
export function smoothSeries(points, options = {}) {
  const list = Array.isArray(points) ? points : [];
  const result = crankNicolsonSmooth(list.map((p) => Number(p?.value)), options);
  if (result.status !== 'ok') return { ...result, points: list };
  return {
    status: 'ok',
    diagnostics: result.diagnostics,
    points: list.map((p, i) => ({
      period: p?.period ?? null,
      value: result.values[i],
      raw: Number(p?.value),
    })),
  };
}
