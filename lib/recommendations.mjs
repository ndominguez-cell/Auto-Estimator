import { fitCer, predictFromCer } from './cer.mjs';
import { detectEstimateVariance } from './cost-variance.mjs';
import { escalateLineItems } from './material-index.mjs';

/**
 * Assemble a grounded evidence packet for one estimate by fusing three signals
 * per line: historical variance (vs the workspace's own bands), material-index
 * escalation (bid date -> start date), and the parametric cost model (CER).
 *
 * This is the deterministic part of the recommendation engine. The AI layer
 * only ever sees THIS packet — it cannot invent numbers, because every figure a
 * recommendation may cite is computed here from real data.
 */
export function assembleCostIntel(input) {
  const {
    lineItems = [],
    observations = [],
    pointsByCategory = {},
    workspaceId,
    fromDate,
    toDate,
  } = input ?? {};

  const variance = detectEstimateVariance(observations, lineItems, { workspaceId, asOf: fromDate });
  const escalation = toDate
    ? escalateLineItems(lineItems, { fromDate, toDate, pointsByCategory })
    : { rows: [], totalDelta: 0, blendedFactor: 1, anyData: false };

  const escByLine = new Map(escalation.rows.map((r) => [r.line, r]));
  const varByLine = new Map(variance.rows.map((r) => [r.line, r]));

  const lines = lineItems.map((line, index) => {
    const lineNumber = index + 1;
    const v = varByLine.get(lineNumber);
    const e = escByLine.get(lineNumber);
    const qty = Number(line?.qty);

    // Fit a CER for this line's group on demand and predict at its quantity.
    const model = fitCer(observations, { trade: line?.trade, itemKey: line?.description, unit: line?.unit });
    const cer = model.status === 'model' ? predictFromCer(model, qty) : null;

    return {
      line: lineNumber,
      trade: line?.trade ?? null,
      description: typeof line?.description === 'string' ? line.description : '',
      unit: line?.unit ?? null,
      qty: Number.isFinite(qty) ? qty : null,
      unitPrice: Number.isFinite(Number(line?.unit_price)) ? Number(line.unit_price) : null,
      variance: v && v.status === 'evaluated'
        ? { severity: v.severity, direction: v.direction, deviationPct: v.deviationPct, band: v.band, sampleSize: v.sampleSize }
        : { status: v?.status ?? 'not_comparable' },
      escalation: e
        ? { factor: e.factor, status: e.status, escalatedUnitPrice: e.escalatedUnitPrice, lineDelta: e.lineDelta }
        : null,
      cer: cer
        ? { predictedUnitPrice: cer.unitPrice, predictedTotal: cer.total, r2: cer.r2, sampleSize: cer.sampleSize, withinRange: cer.withinRange }
        : null,
    };
  });

  return {
    summary: {
      evidenceCount: observations.length,
      variance: variance.summary,
      escalation: { blendedFactor: escalation.blendedFactor, totalDelta: escalation.totalDelta, anyData: escalation.anyData },
      window: { from: fromDate ?? null, to: toDate ?? null },
    },
    lines,
  };
}

/**
 * Does the evidence packet contain anything for the model to talk about? When
 * no line has a variance reading, a CER prediction or index data, the prompt's
 * own rule 5 says to return nothing, so the model call is skipped rather than
 * paid for to say so.
 */
export function hasRecommendationSignal(evidence) {
  if (!evidence) return false;
  if (evidence.summary?.escalation?.anyData) return true;
  for (const line of evidence.lines ?? []) {
    if (line?.cer) return true;
    if (line?.variance && line.variance.status === undefined) return true;
  }
  return false;
}

export const NO_SIGNAL_HEADLINE =
  'No cost history, cost model or index data applies to this estimate yet, so there is nothing to compare it against.';

export const RECOMMENDATIONS_SYSTEM_PROMPT = `You are a construction estimating analyst for NGU Construction, a Texas site work / concrete / paving subcontractor. You review a prepared bid estimate and produce concise, actionable recommendations for the estimator.

You are given a JSON "evidence packet" with, per line item: the current unit price; a variance signal (how the price compares to NGU's own historical cost band, with sample size); a material-index escalation signal (how much the underlying commodity has moved between the bid date and the job's start date); and, where enough history exists, a parametric cost-model (CER) prediction.

RULES — follow exactly:
1. GROUND EVERY CLAIM in a number from the packet. Never introduce a figure that is not in the packet. If you reference a median, escalation %, or CER prediction, it must come from the data provided.
2. PRIORITIZE. Lead with the highest-dollar-impact or highest-severity items. Do not list every line — only those worth the estimator's attention.
3. BE HONEST ABOUT UNCERTAINTY. If a signal rests on a small sample (low sampleSize) or an extrapolated CER (withinRange=false), say so and soften the recommendation. Prefer "worth a second look" over false confidence.
4. NO INVENTED SCOPE. Only NGU's self-performed trades are in play. Do not suggest adding trades NGU does not perform.
5. If nothing is materially notable, return an empty recommendations array and say the estimate looks consistent with history — do not manufacture findings.

Return only the structured object requested.`;

export const RECOMMENDATIONS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'recommendations'],
  properties: {
    headline: { type: 'string', description: 'One sentence overall read of the estimate.' },
    recommendations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'severity', 'rationale', 'suggested_action'],
        properties: {
          line: { type: ['integer', 'null'], description: 'Line number this concerns, or null if estimate-wide.' },
          title: { type: 'string' },
          severity: { type: 'string', enum: ['info', 'watch', 'high'] },
          rationale: { type: 'string', description: 'Grounded in packet numbers; cite the median/escalation/CER figure used.' },
          suggested_action: { type: 'string' },
          estimated_impact_usd: { type: ['number', 'null'] },
        },
      },
    },
  },
};
