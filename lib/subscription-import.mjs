import { computeEstimateTotals, reconcileLineItems } from './estimate-math.mjs';
import { MAX_FILE_BYTES } from './upload-limits.mjs';

export const IMPORT_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const IMPORT_MAX_DOCUMENTS = 100;
export const IMPORT_MAX_LINE_ITEMS = 5000;

const MAX_DB_MONEY = 9_999_999_999.99; // numeric(12,2)
const MAX_NAME = 200;
const MAX_TEXT = 20_000;
const MAX_ARRAY_ITEMS = 1000;
const MAX_ARRAY_TEXT = 2000;
const SOURCE = 'claude-code/ngu-takeoff';
const CONFIDENCE = new Set(['high', 'medium', 'low']);
const PLAN_MIMES = new Set([
  'application/pdf', 'image/png', 'image/jpeg', 'image/jpg',
  'image/webp', 'image/gif', 'image/heic',
]);

// Keep this dependency-free catalog in sync with lib/trades.ts. The import route
// cannot accept arbitrary labels: estimate analytics group by these values.
const VALID_TRADES = new Set([
  'Concrete', 'Earthwork', 'Asphalt/Paving', 'Drainage', 'Utilities', 'Sitework',
  'Striping', 'Demolition', 'Erosion Control', 'Retaining Walls', 'Fencing & Gates',
  'Landscaping & Irrigation', 'Surveying & Layout', 'Masonry', 'Structural Steel',
  'Precast Concrete', 'Wood Framing', 'Metal Framing', 'Roofing',
  'Waterproofing & Insulation', 'Doors, Frames & Hardware', 'Glass & Glazing',
  'Exterior Finishes', 'Drywall & Plaster', 'Acoustical Ceilings', 'Flooring',
  'Painting & Coatings', 'Millwork & Casework', 'Specialties', 'Equipment & Appliances',
  'Furnishings', 'Plumbing', 'HVAC / Mechanical', 'Electrical', 'Fire Protection',
  'Fire Alarm', 'Low Voltage & Data', 'Elevators & Conveying', 'General Conditions',
  'Mobilization', 'Permits & Fees', 'Testing & Inspection', 'Bonds & Insurance',
  'Contingency', 'Other',
]);

function fail(message) {
  throw new TypeError(message);
}

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object`);
  return value;
}

function text(value, label, { required = false, max = MAX_TEXT, nullable = false } = {}) {
  if (nullable && (value === null || value === undefined)) return null;
  if (typeof value !== 'string') fail(`${label} must be a string`);
  const clean = value.trim();
  if (required && !clean) fail(`${label} is required`);
  if (clean.length > max) fail(`${label} is too long`);
  return clean;
}

function finite(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${label} must be a finite number`);
  if (!Number.isSafeInteger(value) && Math.abs(value) > Number.MAX_SAFE_INTEGER) {
    fail(`${label} exceeds the safe numeric range`);
  }
  if (value < min || value > max) fail(`${label} is outside the allowed range`);
  return value;
}

function stringArray(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_ARRAY_ITEMS) fail(`${label} must be a bounded array of strings`);
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const clean = text(item, label, { required: true, max: MAX_ARRAY_TEXT });
    if (!seen.has(clean)) { seen.add(clean); out.push(clean); }
  }
  return out;
}

function normalizeTrades(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > VALID_TRADES.size) {
    fail('trades must be a non-empty valid trade scope');
  }
  const trades = stringArray(value, 'trades');
  for (const trade of trades) {
    if (!VALID_TRADES.has(trade)) fail(`Unknown trade "${trade}"`);
  }
  return trades;
}

function normalizeLineItems(value, scope) {
  if (!Array.isArray(value) || value.length === 0 || value.length > IMPORT_MAX_LINE_ITEMS) {
    fail(`line_items must contain 1-${IMPORT_MAX_LINE_ITEMS} rows`);
  }
  const scopeKeys = new Set(scope.map((trade) => trade.toLowerCase()));
  const raw = value.map((entry, index) => {
    const line = record(entry, `line_items[${index}]`);
    const trade = text(line.trade, `line_items[${index}].trade`, { required: true, max: 60 });
    if (!VALID_TRADES.has(trade)) fail(`line_items[${index}].trade is not a valid trade`);
    if (!scopeKeys.has(trade.toLowerCase())) fail(`line_items[${index}].trade is not in the declared trade scope`);
    const qty = finite(line.qty, `line_items[${index}].qty`, { max: 1_000_000_000_000 });
    if (typeof line.unit_price === 'number' && line.unit_price > MAX_DB_MONEY) {
      fail(`line_items[${index}].unit_price exceeds the database range`);
    }
    const unitPrice = finite(line.unit_price, `line_items[${index}].unit_price`, { max: MAX_DB_MONEY });
    finite(line.total, `line_items[${index}].total`, { max: MAX_DB_MONEY });
    if (qty * unitPrice > MAX_DB_MONEY) fail(`line_items[${index}] total exceeds the database range`);
    return {
      trade,
      description: text(line.description, `line_items[${index}].description`, { required: true, max: 1000 }),
      qty,
      unit: text(line.unit, `line_items[${index}].unit`, { required: true, max: 30 }),
      unit_price: unitPrice,
      total: line.total,
      ...(line.basis === undefined ? {} : { basis: text(line.basis, `line_items[${index}].basis`, { max: 4000 }) }),
    };
  });
  const reconciled = reconcileLineItems(raw);
  if (reconciled.items.some((line) => !Number.isFinite(line.total) || line.total > MAX_DB_MONEY)) {
    fail('A reconciled line total exceeds the database range');
  }
  return reconciled;
}

function normalizeTakeoff(value, adjustments) {
  const takeoff = record(value ?? {}, 'takeoff');
  const confidence = takeoff.confidence === null || takeoff.confidence === undefined
    ? null
    : text(takeoff.confidence, 'takeoff.confidence', { required: true, max: 10 });
  if (confidence !== null && !CONFIDENCE.has(confidence)) fail('takeoff.confidence is invalid');
  const analyzedAt = text(takeoff.analyzed_at, 'takeoff.analyzed_at', { required: true, max: 40 });
  if (!Number.isFinite(Date.parse(analyzedAt))) fail('takeoff.analyzed_at must be an ISO timestamp');
  const prior = takeoff.adjustments === undefined ? [] : takeoff.adjustments;
  if (!Array.isArray(prior) || prior.length > IMPORT_MAX_LINE_ITEMS) fail('takeoff.adjustments must be a bounded array');
  const normalizedAdjustments = prior.map((entry, index) => {
    const adjustment = record(entry, `takeoff.adjustments[${index}]`);
    if (adjustment.kind !== 'allowance' && adjustment.kind !== 'total_corrected') {
      fail(`takeoff.adjustments[${index}].kind is invalid`);
    }
    return {
      kind: adjustment.kind,
      trade: text(adjustment.trade, `takeoff.adjustments[${index}].trade`, { required: true, max: 60 }),
      description: text(adjustment.description, `takeoff.adjustments[${index}].description`, { required: true, max: 1000 }),
      was: finite(adjustment.was, `takeoff.adjustments[${index}].was`, { max: MAX_DB_MONEY }),
      now: finite(adjustment.now, `takeoff.adjustments[${index}].now`, { max: MAX_DB_MONEY }),
    };
  });
  for (const adjustment of adjustments) {
    if (!normalizedAdjustments.some(existing => JSON.stringify(existing) === JSON.stringify(adjustment))) {
      normalizedAdjustments.push(adjustment);
    }
  }
  return {
    confidence,
    assumptions: stringArray(takeoff.assumptions, 'takeoff.assumptions'),
    exclusions: stringArray(takeoff.exclusions, 'takeoff.exclusions'),
    missing_documents: stringArray(takeoff.missing_documents, 'takeoff.missing_documents'),
    documents_reviewed: stringArray(takeoff.documents_reviewed, 'takeoff.documents_reviewed'),
    documents_skipped: stringArray(takeoff.documents_skipped, 'takeoff.documents_skipped'),
    adjustments: normalizedAdjustments,
    analyzed_at: new Date(analyzedAt).toISOString(),
    source: SOURCE,
  };
}

function normalizeDocuments(value, workspaceId, bidId) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > IMPORT_MAX_DOCUMENTS) {
    fail(`documents must contain at most ${IMPORT_MAX_DOCUMENTS} entries`);
  }
  const folder = `${workspaceId}/bids/${bidId || 'unfiled'}/`;
  const seen = new Set();
  return value.map((entry, index) => {
    const doc = record(entry, `documents[${index}]`);
    const storagePath = text(doc.storage_path, `documents[${index}].storage path`, { required: true, max: 500 });
    if (!storagePath.startsWith(folder) || storagePath === folder || storagePath.includes('/../') || storagePath.includes('/./')) {
      fail(`documents[${index}] has an invalid storage path`);
    }
    if (seen.has(storagePath)) fail(`documents[${index}] repeats a storage path`);
    seen.add(storagePath);
    const mimeType = text(doc.mime_type, `documents[${index}].mime_type`, { required: true, max: 100 });
    if (!PLAN_MIMES.has(mimeType)) fail(`documents[${index}] is not a PDF or supported image`);
    return {
      name: text(doc.name, `documents[${index}].name`, { required: true, max: 255 }),
      type: 'plans',
      storage_path: storagePath,
      mime_type: mimeType,
      file_size: finite(doc.file_size, `documents[${index}].file_size`, { min: 1, max: MAX_FILE_BYTES }),
    };
  }).sort((a, b) => a.storage_path.localeCompare(b.storage_path));
}

/**
 * Validate and canonicalize an externally reconciled estimate.app.json import.
 * @param {any} input
 */
export function normalizeSubscriptionImport(input) {
  const { estimate, workspaceId, userId } = input;
  const bidId = input.bidId ?? null;
  const documents = input.documents ?? [];
  const src = record(estimate, 'estimate');
  const workspace = text(workspaceId, 'workspaceId', { required: true, max: 100 });
  text(userId, 'userId', { required: true, max: 100 });
  const bid = bidId === null || bidId === undefined || bidId === ''
    ? null
    : text(bidId, 'bidId', { required: true, max: 100 });
  const trades = normalizeTrades(src.trades);
  const { items, adjustments } = normalizeLineItems(src.line_items, trades);
  const markup = finite(src.markup_pct, 'markup_pct', { max: 100 });
  const margin = finite(src.margin_pct, 'margin_pct', { max: 100 });
  const totals = computeEstimateTotals(items, markup, margin);
  if (!Number.isFinite(totals.grandTotal) || totals.grandTotal > MAX_DB_MONEY) {
    fail('Estimate total exceeds the database range');
  }
  const takeoff = normalizeTakeoff(src.takeoff, adjustments);
  const normalizedDocuments = normalizeDocuments(documents, workspace, bid);
  return {
    estimate: {
      name: text(src.name, 'name', { required: true, max: MAX_NAME }),
      status: 'Draft',
      total_amount: totals.grandTotal,
      markup_pct: markup,
      margin_pct: margin,
      ai_summary: text(src.ai_summary, 'ai_summary', { required: true, max: MAX_TEXT }),
      notes: text(src.notes, 'notes', { nullable: true, max: MAX_TEXT }),
      line_items: items,
    },
    trades,
    takeoff,
    documents: normalizedDocuments,
    totals,
  };
}
