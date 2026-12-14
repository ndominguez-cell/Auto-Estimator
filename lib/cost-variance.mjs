import {
  normalizeItemKey,
  normalizeTrade,
  normalizeUnit,
  suggestUnitCost,
} from './cost-observations.mjs';

/**
 * Estimate variance detection (pure, dependency-free).
 *
 * For each estimate line we look up a robust historical unit-cost band from the
 * workspace's own cost evidence (via suggestUnitCost) and flag lines whose price
 * sits outside that band. This is the honest reading of "real-time variance
 * alerts": a bid-time sanity check against your own history, not a claim of
 * live telemetry.
 *
 * Severity is deliberately conservative:
 *   - ok       : price within [low, high]
 *   - watch    : outside the band but within WATCH_PCT of the median
 *   - high     : beyond WATCH_PCT of the median
 * Lines with too little history return status 'no_baseline' — never a guess.
 */

const WATCH_PCT = 0.25; // 25% off the median escalates watch -> high

function round(value, digits = 2) {
  const scale = 10 ** digits;
  return Math.round((value + Number.EPSILON) * scale) / scale;
}

/**
 * @param {import('./cost-observations.mjs').CostObservation[]} observations
 * @param {Array<{trade?: string, description?: string, unit?: string, unit_price?: number, qty?: number}>} lineItems
 * @param {{ workspaceId: string, asOf?: string, minimumSamples?: number }} options
 */
export function detectEstimateVariance(observations, lineItems, options) {
  const lines = Array.isArray(lineItems) ? lineItems : [];
  const rows = lines.map((line, index) => {
    const lineNumber = index + 1;
    const trade = normalizeTrade(line?.trade);
    const itemKey = normalizeItemKey(line?.description);
    const unit = normalizeUnit(line?.unit);
    const price = Number(line?.unit_price);
    const qty = Number(line?.qty);

    const base = {
      line: lineNumber,
      description: typeof line?.description === 'string' ? line.description : '',
      trade: line?.trade ?? null,
      unit: line?.unit ?? null,
      unitPrice: Number.isFinite(price) ? round(price) : null,
    };

    if (!trade || !itemKey || !unit || !Number.isFinite(price)) {
      return { ...base, status: 'not_comparable', reason: 'missing trade, item, unit, or price' };
    }

    const suggestion = suggestUnitCost(observations, {
      workspaceId: options.workspaceId,
      trade,
      itemKey,
      unit,
      asOf: options.asOf,
      minimumSamples: options.minimumSamples,
    });

    if (suggestion.status !== 'suggestion') {
      return { ...base, status: 'no_baseline', reason: suggestion.reason ?? suggestion.status, sampleSize: suggestion.sampleSize ?? 0 };
    }

    const { suggestedUnitCost: median, low, high, sampleSize, strength } = suggestion;
    const deviationPct = median > 0 ? round(((price - median) / median) * 100, 1) : null;
    const direction = price > high ? 'over' : price < low ? 'under' : 'within';

    let severity = 'ok';
    if (direction !== 'within') {
      severity = Math.abs((price - median) / (median || 1)) > WATCH_PCT ? 'high' : 'watch';
    }

    // Dollar impact of pulling the line to the median (informational).
    const toMedianUnit = round(median - price);
    const toMedianLine = Number.isFinite(qty) ? round(toMedianUnit * qty) : null;

    return {
      ...base,
      status: 'evaluated',
      severity,
      direction,
      deviationPct,
      band: { median, low, high },
      sampleSize,
      strength,
      suggestion: { toMedianUnitPrice: median, toMedianUnitDelta: toMedianUnit, toMedianLineDelta: toMedianLine },
    };
  });

  const evaluated = rows.filter((r) => r.status === 'evaluated');
  const flagged = evaluated.filter((r) => r.severity !== 'ok');
  return {
    rows,
    summary: {
      lines: rows.length,
      evaluated: evaluated.length,
      noBaseline: rows.filter((r) => r.status === 'no_baseline').length,
      notComparable: rows.filter((r) => r.status === 'not_comparable').length,
      flagged: flagged.length,
      high: flagged.filter((r) => r.severity === 'high').length,
      watch: flagged.filter((r) => r.severity === 'watch').length,
    },
  };
}
