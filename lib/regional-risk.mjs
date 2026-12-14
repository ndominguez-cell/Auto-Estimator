import { normalizeTrade } from './cost-observations.mjs';

/**
 * Regional risk priors for South-Central Texas site work (Bexar County and
 * the surrounding I-35 corridor).
 *
 * WHAT THESE NUMBERS ARE
 * ----------------------
 * Editable DEFAULTS, not measurements. Each entry encodes a risk that is
 * genuinely characteristic of building in and around San Antonio, with a
 * probability and impact range that a regional estimator would recognise as a
 * sane starting point. They are priors in the strict sense: they are what the
 * model believes before it has seen this workspace's own history, and every
 * one of them is meant to be overridden per workspace and per job.
 *
 * They are deliberately NOT presented as sourced statistics. Where a public
 * dataset genuinely pins a number down — the geology of the Edwards and Glen
 * Rose formations, the bimodal May/June and September/October rainfall peaks —
 * that informs the shape of the prior, but the probability and dollar impact
 * on any given job depend on the site, and only the estimator knows the site.
 * The UI labels these as assumptions and lets them be edited; nothing here is
 * quoted to a customer as fact.
 *
 * WHY REGIONAL RISK BELONGS IN THE RESERVE AT ALL
 * -----------------------------------------------
 * A contingency built only from historical unit-cost scatter is systematically
 * too small, because the scatter is measured on jobs where the bad thing did
 * not happen. Rock, aquifer permitting, and washed-out weeks are low-frequency
 * and high-impact: they barely move the median and dominate the tail. Modelled
 * as discrete Bernoulli events they land where they belong — in P80 and P90,
 * not in P50.
 */

/* ------------------------------------------------------------------ *
 * Weather
 * ------------------------------------------------------------------ */

/**
 * Expected work days lost to weather per month for exposed site work
 * (earthwork, utilities, paving), San Antonio area.
 *
 * The shape is the locally important part: South-Central Texas rainfall is
 * bimodal, peaking in late spring (May-June) and again in early autumn
 * (September-October), with a hot, dry midsummer. Hard-scheduling a mass
 * excavation through May on Blackland clay and through September on the same
 * clay are two different bets, and a flat "5 rain days a month" assumption
 * cannot tell them apart.
 *
 * Values are lost WORK days (a rain event plus drying time on clay subgrade),
 * not rain days — on expansive clay a single heavy rain routinely costs more
 * than one shift. Index 0 = January.
 */
export const SAN_ANTONIO_WEATHER_DAYS = Object.freeze([
  2.5, // Jan — cool, occasional frontal rain
  2.5, // Feb
  2.5, // Mar
  2.5, // Apr
  4.0, // May — first rainfall peak
  3.5, // Jun
  1.5, // Jul — hot and dry; heat, not rain, is the constraint
  1.5, // Aug
  3.5, // Sep — second peak, tropical moisture
  3.0, // Oct
  2.5, // Nov
  2.5, // Dec
]);

/**
 * Trades whose production actually stops for weather. Striping and structural
 * steel lose far less time than earthwork on wet clay.
 */
export const WEATHER_EXPOSURE_BY_TRADE = Object.freeze({
  'Earthwork': 1.0,
  'Sitework': 0.9,
  'Utilities': 0.85,
  'Drainage': 0.85,
  'Asphalt/Paving': 0.8, // hot-mix cannot be laid on a wet or cold base
  'Concrete': 0.7,
  'Masonry': 0.6,
  'Structural Steel': 0.3,
  'Striping': 0.5, // needs a dry, warm surface but catches up quickly
});

/**
 * Expected weather-day exposure across a job's schedule, weighted by when the
 * money is actually spent (the S-curve), not by calendar length.
 *
 * A job that starts in March but does its earthwork in May carries May's risk.
 *
 * @param {Array<{month:number, period:number, periodEnd?:string|null}>} scurvePoints
 * @param {string|Date} start
 * @param {number} exposure  0-1 blended weather sensitivity of the trade mix
 */
export function expectedWeatherDays(scurvePoints, start, exposure = 1) {
  const points = (Array.isArray(scurvePoints) ? scurvePoints : []).filter((p) => Number(p?.month) > 0);
  if (!points.length) return { status: 'no_schedule', expectedDays: 0, byMonth: [] };

  const startDate = start instanceof Date ? start : new Date(start);
  if (Number.isNaN(startDate.getTime())) return { status: 'no_start_date', expectedDays: 0, byMonth: [] };

  const total = points.reduce((s, p) => s + (Number(p.period) || 0), 0);
  if (!(total > 0)) return { status: 'no_spend', expectedDays: 0, byMonth: [] };

  const months = points.length;
  const byMonth = [];
  let expectedDays = 0;
  for (const p of points) {
    const monthIndex = (startDate.getUTCMonth() + Number(p.month) - 1) % 12;
    const days = SAN_ANTONIO_WEATHER_DAYS[monthIndex] * exposure;

    // Intensity = this month's share of the spend relative to an even spread.
    // A month carrying twice the average spend has twice the crew exposed; a
    // month barely active loses proportionally fewer days. Capped at 1 because
    // a month cannot lose more than the weather days it actually contains.
    const spendShare = (Number(p.period) || 0) / total;
    const intensity = Math.min(1, spendShare * months);
    const lost = days * intensity;
    expectedDays += lost;

    byMonth.push({
      month: p.month,
      calendarMonth: monthIndex + 1,
      spendSharePct: Math.round(spendShare * 1000) / 10,
      baseDays: Math.round(days * 100) / 100,
      expectedLostDays: Math.round(lost * 100) / 100,
    });
  }

  return {
    status: 'ok',
    expectedDays: Math.round(expectedDays * 100) / 100,
    exposure: Math.round(exposure * 100) / 100,
    byMonth,
  };
}

/** Blended weather exposure for the trades actually present on a job. */
export function blendedWeatherExposure(tradeWeights) {
  let num = 0;
  let den = 0;
  for (const [trade, weight] of Object.entries(tradeWeights ?? {})) {
    const key = normalizeTrade(trade) ?? trade;
    const exposure = WEATHER_EXPOSURE_BY_TRADE[key];
    if (exposure === undefined || !(weight > 0)) continue;
    num += exposure * weight;
    den += weight;
  }
  return den > 0 ? num / den : 0.8;
}

/* ------------------------------------------------------------------ *
 * Discrete risk register
 * ------------------------------------------------------------------ */

/**
 * Regional risk events.
 *
 * Each entry is a Bernoulli event with a three-point (PERT) impact, expressed
 * as a FRACTION of the base cost of the trades it applies to — so the same
 * register scales from a $200k parking lot to a $4M subdivision without
 * re-tuning.
 *
 *   id            stable key (settings override by id)
 *   label         what an estimator calls it
 *   probability   chance it materialises on a job where it applies
 *   appliesTo     trades whose base cost the impact is measured against;
 *                 null means the whole job
 *   min/mode/max  PERT impact as a fraction of that base
 *   basis         what the fraction multiplies
 *   rationale     why this is a South-Central Texas risk specifically
 */
export const REGIONAL_RISK_REGISTER = Object.freeze([
  {
    id: 'shallow_rock',
    label: 'Shallow rock / limestone excavation',
    probability: 0.28,
    appliesTo: ['Earthwork', 'Utilities', 'Drainage', 'Sitework'],
    min: 0.05,
    mode: 0.18,
    max: 0.55,
    basis: 'excavation_trades',
    rationale:
      'Northern and north-western Bexar County sits on the Edwards and Glen Rose limestones, ' +
      'frequently within a few feet of grade. Trench and mass excavation priced as common ' +
      'material turns into hoe-ram or rock-trencher production, and utility trench in rock can ' +
      'run several times the bid unit cost. Geotech borings reduce this risk but rarely to zero ' +
      'between boring locations.',
  },
  {
    id: 'karst_void',
    label: 'Karst feature / void or cave encountered',
    probability: 0.07,
    appliesTo: ['Earthwork', 'Utilities', 'Drainage', 'Sitework'],
    min: 0.03,
    mode: 0.12,
    max: 0.6,
    basis: 'excavation_trades',
    rationale:
      'The Glen Rose and Edwards section is well known for developed cave, channel and cavern ' +
      'porosity. A void found under a building pad or a utility line stops work for engineering ' +
      'review and usually means grouting or a redesign — low frequency, severe when it happens.',
  },
  {
    id: 'edwards_recharge_permitting',
    label: 'Edwards Aquifer recharge/contributing zone requirements',
    probability: 0.18,
    appliesTo: null,
    min: 0.01,
    mode: 0.03,
    max: 0.09,
    basis: 'total',
    rationale:
      'Sites over the Edwards Aquifer recharge and contributing zones require a TCEQ Water ' +
      'Pollution Abatement Plan and enhanced permanent BMPs, with geologic assessment and ' +
      'sensitive-feature inspection. The cost lands on the site work contractor as extra ' +
      'controls, inspection hold points, and schedule.',
  },
  {
    id: 'expansive_clay_subgrade',
    label: 'Expansive clay subgrade / additional stabilization',
    probability: 0.24,
    appliesTo: ['Earthwork', 'Sitework', 'Asphalt/Paving', 'Concrete'],
    min: 0.02,
    mode: 0.08,
    max: 0.25,
    basis: 'applicable_trades',
    rationale:
      'South and east Bexar County Blackland clays have high plasticity and shrink-swell ' +
      'potential. Proofrolls fail after a wet week, and the fix is undercut and replace, or lime ' +
      'or cement treatment that was not in the bid quantity.',
  },
  {
    id: 'wet_weather_delay',
    label: 'Extended wet-weather delay beyond the allowance',
    probability: 0.3,
    appliesTo: null,
    min: 0.005,
    mode: 0.02,
    max: 0.07,
    basis: 'total',
    rationale:
      'Distinct from the routine weather-day allowance, which is modelled separately: this is ' +
      'the tail where a May or September system parks over the region, standing water shuts the ' +
      'site down for a stretch, and remobilisation and extended general conditions follow.',
  },
  {
    id: 'utility_conflict',
    label: 'Unmarked or mislocated existing utility',
    probability: 0.22,
    appliesTo: ['Utilities', 'Drainage', 'Earthwork'],
    min: 0.02,
    mode: 0.07,
    max: 0.22,
    basis: 'applicable_trades',
    rationale:
      'Redevelopment and infill work in older San Antonio corridors regularly turns up lines ' +
      'that are not on the plans. The cost is standby, hand excavation, relocation coordination ' +
      'with the utility owner, and lost trench production.',
  },
  {
    id: 'material_supply_disruption',
    label: 'Aggregate or hot-mix supply disruption',
    probability: 0.12,
    appliesTo: ['Asphalt/Paving', 'Concrete', 'Earthwork', 'Sitework'],
    min: 0.01,
    mode: 0.05,
    max: 0.18,
    basis: 'applicable_trades',
    rationale:
      'Regional demand spikes and plant outages tighten hot-mix and ready-mix availability along ' +
      'the I-35 corridor. Distinct from price escalation, which the index model already handles: ' +
      'this is paying a premium or hauling further to keep the crew working.',
  },
  {
    id: 'summer_heat_productivity',
    label: 'Extreme heat productivity loss',
    probability: 0.35,
    appliesTo: ['Earthwork', 'Sitework', 'Concrete', 'Asphalt/Paving', 'Utilities'],
    min: 0.005,
    mode: 0.025,
    max: 0.08,
    basis: 'applicable_trades',
    rationale:
      'Sustained triple-digit stretches cut field productivity through shortened shifts, ' +
      'mandatory breaks, and concrete placement restrictions that push pours to night work. ' +
      'Charged against jobs whose schedule runs through July and August.',
  },
]);

/** Look up a register entry by id. */
export function riskById(id) {
  return REGIONAL_RISK_REGISTER.find((r) => r.id === id) ?? null;
}

/**
 * PERT (Beta-PERT) moments for a three-point impact estimate.
 *
 * PERT rather than a plain triangular distribution because it weights the most
 * likely value four times as heavily as the extremes, which matches how an
 * estimator actually holds a three-point opinion: confident about the middle,
 * vague about the ends.
 *
 *   mean = (min + 4*mode + max) / 6
 *   sd   = (max - min) / 6
 *
 * The corresponding Beta shape parameters (used to draw from it) are
 *   alpha = 1 + 4*(mode-min)/(max-min),  beta = 1 + 4*(max-mode)/(max-min)
 */
export function pertMoments(min, mode, max) {
  const lo = Number(min);
  const mid = Number(mode);
  const hi = Number(max);
  if (![lo, mid, hi].every(Number.isFinite) || hi < lo) return null;
  if (hi === lo) return { mean: lo, mode: lo, sd: 0, alpha: 1, beta: 1, min: lo, max: hi };
  const clampedMode = Math.min(hi, Math.max(lo, mid));
  const mean = (lo + 4 * clampedMode + hi) / 6;
  const sd = (hi - lo) / 6;
  const range = hi - lo;
  return {
    mean,
    mode: clampedMode,
    sd,
    alpha: 1 + (4 * (clampedMode - lo)) / range,
    beta: 1 + (4 * (hi - clampedMode)) / range,
    min: lo,
    max: hi,
  };
}

/**
 * Resolve the register against a job: which events apply, and what base each
 * one's impact is measured against.
 *
 * @param {Record<string, number>} baseByTrade  base cost per normalized trade
 * @param {number} totalBase
 * @param {{ disabled?: string[], overrides?: Record<string, object>, extra?: object[] }} [settings]
 */
export function resolveRiskRegister(baseByTrade, totalBase, settings = {}) {
  const disabled = new Set(settings?.disabled ?? []);
  const overrides = settings?.overrides ?? {};
  const excavationTrades = ['Earthwork', 'Utilities', 'Drainage', 'Sitework'];

  const resolved = [];
  const entries = [...REGIONAL_RISK_REGISTER, ...(Array.isArray(settings?.extra) ? settings.extra : [])];

  for (const entry of entries) {
    if (disabled.has(entry.id)) continue;
    const merged = { ...entry, ...(overrides[entry.id] ?? {}) };

    let base;
    if (merged.basis === 'total' || !merged.appliesTo) {
      base = totalBase;
    } else {
      const trades = merged.basis === 'excavation_trades' ? excavationTrades : merged.appliesTo;
      base = trades.reduce((s, t) => s + (baseByTrade[t] ?? 0), 0);
    }

    // An event with no applicable scope on this job simply does not apply.
    if (!(base > 0)) continue;

    const probability = Math.min(1, Math.max(0, Number(merged.probability)));
    const moments = pertMoments(merged.min, merged.mode, merged.max);
    if (!moments || !(probability > 0)) continue;

    resolved.push({
      id: merged.id,
      label: merged.label,
      probability,
      base,
      basis: merged.basis,
      appliesTo: merged.appliesTo,
      rationale: merged.rationale,
      impact: moments,
      // Unconditional moments of the event's dollar contribution:
      //   E[X]   = p * base * E[I]
      //   Var[X] = base^2 * ( p*(Var[I] + E[I]^2) - p^2*E[I]^2 )
      expectedCost: probability * base * moments.mean,
      variance:
        base * base *
        (probability * (moments.sd * moments.sd + moments.mean * moments.mean) -
          probability * probability * moments.mean * moments.mean),
      customized: Boolean(overrides[merged.id]),
    });
  }

  return resolved;
}
