import { normalizeTrade } from './cost-observations.mjs';

/**
 * Material price index model (pure, dependency-free).
 *
 * Two responsibilities:
 *  1. The canonical catalog of tracked series (kept in sync with the seed in
 *     supabase/migrations/20260807120000_material_indices.sql — `code` is the join key).
 *  2. The escalation math: how much a unit price should move between the bid
 *     date and the proposed start date given the movement of the underlying
 *     commodity indices.
 *
 * Design honesty (this is customer-facing):
 *  - Weights per trade sum to <= 1. The unattributed remainder is treated as
 *    un-escalated (factor 1.0), so trades we cannot confidently tie to an index
 *    are conservatively dampened rather than over-escalated.
 *  - When a series has no data covering the window, its factor is 1.0 and the
 *    category is reported under `missing` — never silently invented.
 */

// Canonical catalog. Mirror of the migration seed. `category` is what the
// escalation baskets reference.
export const MATERIAL_INDEX_CATALOG = Object.freeze([
  { code: 'asphalt_liquid', category: 'asphalt',   label: 'Liquid asphalt (paving binder)', source: 'BLS_PPI', unit: 'index' },
  { code: 'aggregate_base', category: 'aggregate', label: 'Crushed stone / base aggregate', source: 'BLS_PPI', unit: 'index' },
  { code: 'diesel_fuel',    category: 'fuel',      label: 'On-highway diesel fuel',         source: 'EIA',     unit: 'usd_gal' },
  { code: 'concrete_ready', category: 'concrete',  label: 'Ready-mix concrete',             source: 'BLS_PPI', unit: 'index' },
  { code: 'steel_rebar',    category: 'steel',     label: 'Steel reinforcing bar (rebar)',  source: 'BLS_PPI', unit: 'index' },
]);

export const INDEX_CATEGORIES = Object.freeze(
  Array.from(new Set(MATERIAL_INDEX_CATALOG.map((i) => i.category)))
);

/**
 * Trade -> weighted basket of escalation categories. Weights are conservative
 * and documented; they sum to <= 1 so any unmodelled portion of a trade stays
 * un-escalated. Trade keys use the normalized labels produced by normalizeTrade.
 */
export const TRADE_ESCALATION_BASKETS = Object.freeze({
  'Asphalt/Paving':   [{ category: 'asphalt', weight: 0.6 }, { category: 'aggregate', weight: 0.2 }, { category: 'fuel', weight: 0.2 }],
  'Concrete':         [{ category: 'concrete', weight: 0.8 }, { category: 'steel', weight: 0.1 }, { category: 'fuel', weight: 0.1 }],
  'Earthwork':        [{ category: 'fuel', weight: 0.7 }, { category: 'aggregate', weight: 0.3 }],
  'Drainage':         [{ category: 'concrete', weight: 0.4 }, { category: 'aggregate', weight: 0.3 }, { category: 'fuel', weight: 0.3 }],
  'Utilities':        [{ category: 'fuel', weight: 0.4 }, { category: 'aggregate', weight: 0.3 }, { category: 'concrete', weight: 0.3 }],
  'Masonry':          [{ category: 'concrete', weight: 0.5 }, { category: 'aggregate', weight: 0.3 }, { category: 'steel', weight: 0.1 }],
  'Structural Steel': [{ category: 'steel', weight: 0.9 }, { category: 'fuel', weight: 0.1 }],
  'Striping':         [{ category: 'fuel', weight: 0.3 }],
  'Sitework':         [{ category: 'fuel', weight: 0.4 }, { category: 'aggregate', weight: 0.3 }, { category: 'asphalt', weight: 0.2 }],
});

/** Escalation basket for a trade (normalized), or [] if the trade is unknown. */
export function basketForTrade(trade) {
  const normalized = normalizeTrade(trade);
  if (!normalized) return [];
  return TRADE_ESCALATION_BASKETS[normalized] ?? [];
}

function toDate(value) {
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function round(value, digits = 4) {
  const scale = 10 ** digits;
  return Math.round((value + Number.EPSILON) * scale) / scale;
}

/**
 * Value of a series on or before `date` (series publish monthly, so the most
 * recent point at/under the date is the effective value). Returns null when no
 * point covers the date.
 * @param {Array<{period: string|Date, value: number}>} points
 */
export function valueAsOf(points, date) {
  const target = toDate(date);
  if (!target || !Array.isArray(points)) return null;
  let best = null;
  for (const point of points) {
    const period = toDate(point?.period);
    const value = Number(point?.value);
    if (!period || !Number.isFinite(value)) continue;
    if (period.getTime() > target.getTime()) continue;
    if (!best || period.getTime() > best.period.getTime()) best = { period, value };
  }
  return best ? best.value : null;
}

/**
 * Movement of a single series across the window. Missing/zero base -> neutral.
 * @param {Array<{period: string|Date, value: number}>} points
 */
export function seriesFactor(points, fromDate, toDate_) {
  const from = valueAsOf(points, fromDate);
  const to = valueAsOf(points, toDate_);
  if (from == null || to == null || from <= 0) {
    return { status: 'no_data', factor: 1, from, to };
  }
  return { status: 'ok', factor: round(to / from, 6), from: round(from), to: round(to) };
}

/**
 * Escalation factor for one trade over [fromDate, toDate].
 * @param {string} trade
 * @param {string|Date} fromDate
 * @param {string|Date} toDate_
 * @param {Record<string, Array<{period: string|Date, value: number}>>} pointsByCategory
 */
export function escalationForTrade(trade, fromDate, toDate_, pointsByCategory) {
  const basket = basketForTrade(trade);
  const from = toDate(fromDate);
  const to = toDate(toDate_);

  if (!basket.length || !from || !to) {
    return { status: 'no_model', factor: 1, coverage: 0, components: [], missing: [] };
  }
  // Escalation only ever runs forward in time; a non-positive window is a no-op.
  if (to.getTime() <= from.getTime()) {
    return { status: 'not_forward', factor: 1, coverage: 0, components: [], missing: [] };
  }

  let blended = 0;         // sum(weight * factor) over categories WITH data
  let coverage = 0;        // sum(weight) over categories WITH data
  const components = [];
  const missing = [];

  for (const { category, weight } of basket) {
    const result = seriesFactor(pointsByCategory?.[category], from, to);
    if (result.status === 'ok') {
      blended += weight * result.factor;
      coverage += weight;
      components.push({ category, weight, factor: result.factor, from: result.from, to: result.to });
    } else {
      missing.push({ category, weight });
    }
  }

  // Unmodelled + missing weight stays un-escalated (factor 1.0).
  const factor = round(blended + (1 - coverage), 6);
  const status = coverage <= 0 ? 'no_data' : coverage >= 0.999 ? 'full' : 'partial';
  return { status, factor, coverage: round(coverage, 4), components, missing };
}

/**
 * Apply escalation to a list of estimate line items. Never mutates input.
 * @param {Array<{trade: string, unit_price: number, qty?: number}>} lineItems
 */
export function escalateLineItems(lineItems, { fromDate, toDate: toDate_, pointsByCategory }) {
  const rows = (Array.isArray(lineItems) ? lineItems : []).map((line, index) => {
    const esc = escalationForTrade(line?.trade, fromDate, toDate_, pointsByCategory);
    const base = Number(line?.unit_price);
    const qty = Number(line?.qty);
    const hasBase = Number.isFinite(base) && base >= 0;
    const escalatedUnitPrice = hasBase ? round(base * esc.factor, 2) : base;
    const delta = hasBase ? round(escalatedUnitPrice - base, 2) : 0;
    const lineDelta = hasBase && Number.isFinite(qty) ? round(delta * qty, 2) : 0;
    return {
      line: index + 1,
      trade: line?.trade ?? null,
      factor: esc.factor,
      status: esc.status,
      coverage: esc.coverage,
      baseUnitPrice: hasBase ? round(base, 2) : null,
      escalatedUnitPrice: hasBase ? escalatedUnitPrice : null,
      unitDelta: delta,
      lineDelta,
      components: esc.components,
      missing: esc.missing,
    };
  });

  const totalBase = rows.reduce((s, r) => s + (r.baseUnitPrice != null && Number.isFinite(Number(lineItems[r.line - 1]?.qty))
    ? r.baseUnitPrice * Number(lineItems[r.line - 1].qty) : 0), 0);
  const totalDelta = rows.reduce((s, r) => s + (r.lineDelta || 0), 0);
  const blendedFactor = totalBase > 0 ? round((totalBase + totalDelta) / totalBase, 6) : 1;

  return {
    rows,
    totalBase: round(totalBase, 2),
    totalDelta: round(totalDelta, 2),
    blendedFactor,
    anyData: rows.some((r) => r.status === 'full' || r.status === 'partial'),
  };
}

/** Percent change of a series between two dates (for trend chips). */
export function pctChange(points, fromDate, toDate_) {
  const result = seriesFactor(points, fromDate, toDate_);
  if (result.status !== 'ok') return null;
  return round((result.factor - 1) * 100, 2);
}

/** Most recent point of a series (for "last synced" display). */
export function latestPoint(points) {
  if (!Array.isArray(points) || points.length === 0) return null;
  let best = null;
  for (const point of points) {
    const period = toDate(point?.period);
    const value = Number(point?.value);
    if (!period || !Number.isFinite(value)) continue;
    if (!best || period.getTime() > best.periodDate.getTime()) {
      best = { periodDate: period, period: period.toISOString().slice(0, 10), value: round(value) };
    }
  }
  return best ? { period: best.period, value: best.value } : null;
}
