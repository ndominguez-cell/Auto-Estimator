/**
 * The plan finder's two-anchor rule, applied in code after a model (or
 * Google Search grounding) names a URL. High confidence requires the fetched
 * page to contain two distinct anchors from the bid.
 */

const MIN_ANCHOR = 4;

export function planAnchors(bid) {
  const values = [
    bid?.project_name,
    bid?.id,
    bid?.gc_name,
    bid?.address,
    bid?.city,
    bid?.bid_due_date,
  ];
  const seen = new Set();
  const anchors = [];
  for (const value of values) {
    const text = String(value ?? '').trim();
    if (text.length < MIN_ANCHOR) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    anchors.push(text);
  }
  return anchors;
}

export function matchedAnchors(pageText, bid) {
  const hay = String(pageText ?? '').toLowerCase();
  return planAnchors(bid).filter(anchor => hay.includes(anchor.toLowerCase()));
}

/**
 * Downgrade a model that claimed a verified hit when the page does not
 * actually show two anchors. A verified hit is left as the model reported it.
 */
export function applyPlanVerification(report, pageText, bid) {
  const matched = matchedAnchors(pageText, bid);
  const next = { ...report };
  const claimed = report?.confidence === 'high' || report?.result === 'Found complete docs';
  if (claimed && matched.length < 2) {
    next.confidence = 'medium';
    if (report?.result === 'Found complete docs') next.result = 'Partial docs';
    const list = matched.join(', ') || 'none';
    const note = `Verification downgraded: the fetched page matched ${matched.length} anchor(s) (${list}). High confidence needs two.`;
    next.notes = [report?.notes, note].filter(Boolean).join(' ');
  }
  return { report: next, matched };
}
