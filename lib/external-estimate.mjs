/**
 * Turn a spreadsheet, JSON file, or pasted chat into an estimates row.
 *
 * Structured input never calls a model. Totals are recomputed in
 * lib/estimate-math.mjs, the same reconciler the editor and CSV export use.
 * Unknown trade labels are filed under the catalog name they match, or Other,
 * so a sheet from another estimating system still becomes line items.
 */

import { createHash } from 'node:crypto';
import { computeEstimateTotals, reconcileLineItems, toNumber } from './estimate-math.mjs';
import { toIsoDate } from './bid-import.mjs';
import { detectDelimiter, parseDelimited, readXlsxRows } from './spreadsheet.mjs';
import { extractPdfText } from './pdf-text.mjs';

export const EXTERNAL_SOURCE = 'external-upload';
export const MAX_LINE_ITEMS = 5000;
const MAX_DB_MONEY = 9_999_999_999.99;
const MAX_NAME = 200;
const MAX_TEXT = 20_000;
const MAX_BASIS = 4000;
const MAX_DESC = 1000;

/** Keep in sync with lib/trades.ts ALL_TRADES. tests/external-estimate.test.mjs asserts it. */
export const TRADES = [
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
];

const TRADE_BY_KEY = new Map(TRADES.map(trade => [norm(trade), trade]));

const TRADE_ALIASES = [
  ['precast', 'Precast Concrete'],
  ['metal framing', 'Metal Framing'],
  ['wood framing', 'Wood Framing'],
  ['fire alarm', 'Fire Alarm'],
  ['fire protection', 'Fire Protection'],
  ['sprinkler', 'Fire Protection'],
  ['low voltage', 'Low Voltage & Data'],
  ['hvac', 'HVAC / Mechanical'],
  ['mechanical', 'HVAC / Mechanical'],
  ['asphalt', 'Asphalt/Paving'],
  ['paving', 'Asphalt/Paving'],
  ['pavement', 'Asphalt/Paving'],
  ['hmac', 'Asphalt/Paving'],
  ['striping', 'Striping'],
  ['marking', 'Striping'],
  ['stripe', 'Striping'],
  ['demolition', 'Demolition'],
  ['demo', 'Demolition'],
  ['erosion', 'Erosion Control'],
  ['retaining', 'Retaining Walls'],
  ['fence', 'Fencing & Gates'],
  ['gate', 'Fencing & Gates'],
  ['landscape', 'Landscaping & Irrigation'],
  ['irrigation', 'Landscaping & Irrigation'],
  ['survey', 'Surveying & Layout'],
  ['drainage', 'Drainage'],
  ['storm', 'Drainage'],
  ['inlet', 'Drainage'],
  ['utilit', 'Utilities'],
  ['sewer', 'Utilities'],
  ['water line', 'Utilities'],
  ['earthwork', 'Earthwork'],
  ['grading', 'Earthwork'],
  ['excavat', 'Earthwork'],
  ['concrete', 'Concrete'],
  ['flatwork', 'Concrete'],
  ['sidewalk', 'Concrete'],
  ['curb', 'Concrete'],
  ['sitework', 'Sitework'],
  ['site work', 'Sitework'],
  ['masonry', 'Masonry'],
  ['structural steel', 'Structural Steel'],
  ['steel', 'Structural Steel'],
  ['roofing', 'Roofing'],
  ['waterproof', 'Waterproofing & Insulation'],
  ['insulation', 'Waterproofing & Insulation'],
  ['door', 'Doors, Frames & Hardware'],
  ['hardware', 'Doors, Frames & Hardware'],
  ['glazing', 'Glass & Glazing'],
  ['glass', 'Glass & Glazing'],
  ['drywall', 'Drywall & Plaster'],
  ['ceiling', 'Acoustical Ceilings'],
  ['flooring', 'Flooring'],
  ['paint', 'Painting & Coatings'],
  ['millwork', 'Millwork & Casework'],
  ['casework', 'Millwork & Casework'],
  ['plumbing', 'Plumbing'],
  ['electrical', 'Electrical'],
  ['elevator', 'Elevators & Conveying'],
  ['general condition', 'General Conditions'],
  ['mobilization', 'Mobilization'],
  ['permit', 'Permits & Fees'],
  ['testing', 'Testing & Inspection'],
  ['inspection', 'Testing & Inspection'],
  ['bond', 'Bonds & Insurance'],
  ['insurance', 'Bonds & Insurance'],
  ['contingency', 'Contingency'],
  ['appliance', 'Equipment & Appliances'],
  ['furnish', 'Furnishings'],
];

export const FIELDS = [
  { key: 'trade', label: 'Trade', required: false },
  { key: 'description', label: 'Description', required: true },
  { key: 'qty', label: 'Qty', required: false },
  { key: 'unit', label: 'Unit', required: false },
  { key: 'unit_price', label: 'Unit Price', required: false },
  { key: 'total', label: 'Total', required: false },
  { key: 'basis', label: 'Basis', required: false },
];

const FIELD_ALIASES = {
  trade: ['trade', 'division', 'csi', 'cost code', 'costcode', 'category', 'section'],
  description: ['description', 'item', 'line item', 'lineitem', 'scope', 'work', 'activity', 'task', 'name'],
  qty: ['qty', 'quantity', 'takeoff qty', 'takeoff', 'qnty'],
  unit: ['unit', 'uom', 'um', 'units'],
  unit_price: ['unit price', 'unitprice', 'unit cost', 'unitcost', 'unit_price', 'price', 'rate', 'cost'],
  total: ['total', 'ext', 'extended', 'extended price', 'ext price', 'line total', 'amount'],
  basis: ['basis', 'notes', 'note', 'source', 'reference', 'ref', 'assumption'],
};

const META_KEYS = {
  project_name: 'project_name',
  project: 'project_name',
  job: 'project_name',
  job_name: 'project_name',
  name: 'name',
  estimate_name: 'name',
  estimate: 'name',
  markup_pct: 'markup_pct',
  markup: 'markup_pct',
  margin_pct: 'margin_pct',
  margin: 'margin_pct',
  notes: 'notes',
  assumptions: 'assumptions',
  exclusions: 'exclusions',
  confidence: 'confidence',
  gc_name: 'gc_name',
  gc: 'gc_name',
  general_contractor: 'gc_name',
  city: 'city',
  state: 'state',
  address: 'address',
  bid_due_date: 'bid_due_date',
  due_date: 'bid_due_date',
  due: 'bid_due_date',
  scope: 'scope',
  ai_summary: 'ai_summary',
  summary: 'ai_summary',
};

const HEADER = 'trade,description,qty,unit,unit_price,total,basis';

export const TEMPLATE_CSV = `project_name,EXAMPLE — replace with the project name
markup_pct,10
margin_pct,8
gc_name,
city,San Antonio
state,TX

${HEADER}
Concrete,"EXAMPLE — 4 inch sidewalk",1200,SF,8.50,10200,Sheet C-3
Asphalt/Paving,"EXAMPLE — HMAC pavement 2 inch",450,TON,95.00,42750,Sheet C-5
`;

export const EXTERNAL_ESTIMATE_PROMPT = `You are preparing a construction estimate for NGU Construction (site work and paving, San Antonio, Texas). Read the plans and specifications attached to this chat and produce a line-item takeoff I can upload into our bid platform.

Reply with one fenced csv block. You may write a short note outside the fence. The fence itself must be valid CSV and nothing else.

Start the CSV with optional project lines, one key and one value per line, then a blank line, then this header row exactly:

${HEADER}

Metadata keys you may set when you know the value: project_name, markup_pct, margin_pct, gc_name, city, state, address, bid_due_date, scope, notes, assumptions, exclusions, confidence.
- markup_pct and margin_pct are percents such as 10 and 8, not decimals, and they are NOT baked into the unit prices.
- assumptions and exclusions are semicolon-separated.
- confidence is high, medium, or low.
- bid_due_date is YYYY-MM-DD.

Line rules:
- trade is exactly one of: ${TRADES.join(', ')}. If nothing fits, use Other.
- description is the scope item in plain language.
- qty and unit_price are plain numbers (no $ and no commas). total MUST equal qty × unit_price.
- unit is a short unit: SF, SY, CY, LF, TN, TON, EA, LS, HR.
- If you cannot quantify an item but it still needs money, use qty 1, unit LS, and put the lump sum in unit_price.
- basis cites the sheet or spec section the quantity came from. Do not invent quantities. If a sheet is missing, say so in exclusions or assumptions.

Example (replace every EXAMPLE row with the real takeoff):

\`\`\`csv
project_name,West Avenue Paving
markup_pct,10
margin_pct,8

${HEADER}
Concrete,4 inch sidewalk,1200,SF,8.50,10200,Sheet C-3
\`\`\`

A fenced json object is also accepted. Use the same fields plus "line_items": an array of objects with trade, description, qty, unit, unit_price, total, and basis.
`;

function norm(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[$%#./]+/g, ' ')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clip(value, max) {
  const text = String(value ?? '').trim();
  return text.length > max ? text.slice(0, max) : text;
}

function emptyMapping() {
  return Object.fromEntries(FIELDS.map(field => [field.key, null]));
}

export function suggestMapping(headers) {
  const mapping = emptyMapping();
  const used = new Set();
  const priority = ['description', 'unit_price', 'qty', 'unit', 'total', 'trade', 'basis'];
  for (const key of priority) {
    const aliases = new Set(FIELD_ALIASES[key]);
    const index = headers.findIndex((header, i) => !used.has(i) && aliases.has(norm(header)));
    if (index === -1) continue;
    mapping[key] = headers[index];
    used.add(index);
  }
  return mapping;
}

function mappingComplete(mapping) {
  if (!mapping.description) return false;
  return Boolean(mapping.qty || mapping.unit_price || mapping.total);
}

export function mapTrade(raw) {
  const text = clip(raw, 80);
  if (!text) return { trade: 'Other', remapped: false, from: '' };
  const exact = TRADE_BY_KEY.get(norm(text));
  if (exact) return { trade: exact, remapped: exact !== text, from: text };
  const key = norm(text);
  for (const [alias, trade] of TRADE_ALIASES) {
    if (key.includes(alias)) return { trade, remapped: true, from: text };
  }
  return { trade: 'Other', remapped: true, from: text };
}

function parseNumberCell(raw, label) {
  const text = String(raw ?? '').trim();
  if (!text) return { empty: true, value: 0 };
  if (/^\(.*\)$/.test(text) || text.startsWith('-')) return { error: `${label} cannot be negative` };
  const digits = text.replace(/[^0-9.]/g, '');
  if (!digits || digits === '.') return { error: `${label} is not a number (${text})` };
  const value = toNumber(text);
  if (!Number.isFinite(value) || value < 0) return { error: `${label} is not a number (${text})` };
  if (value > MAX_DB_MONEY) return { error: `${label} is outside the database range` };
  return { empty: false, value };
}

function percentCell(raw, fallback) {
  const text = String(raw ?? '').trim();
  if (!text) return { value: fallback };
  const parsed = parseNumberCell(text.replace(/%/g, ''), 'percent');
  if (parsed.error) return parsed;
  if (parsed.empty) return { value: fallback };
  if (parsed.value > 100) return { error: 'Markup and margin must be between 0 and 100' };
  return { value: parsed.value };
}

function stringList(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.map(item => clip(item, 2000)).filter(Boolean))].slice(0, 1000);
  }
  const text = String(value ?? '').trim();
  if (!text) return [];
  return [...new Set(text.split(/\s*;\s*|\n+/).map(item => clip(item, 2000)).filter(Boolean))].slice(0, 1000);
}

function excelSerialToIso(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 20000 || n > 80000) return null;
  const date = new Date(Date.UTC(1899, 11, 30) + n * 86400000);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function headerIndex(rows) {
  let best = -1;
  let bestScore = 0;
  const limit = Math.min(rows.length, 40);
  for (let i = 0; i < limit; i++) {
    const mapping = suggestMapping(rows[i].map(cell => String(cell ?? '').trim()));
    const score = Object.values(mapping).filter(Boolean).length;
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  }
  if (bestScore >= 2) return best;
  const wide = rows.findIndex(row => row.filter(cell => String(cell).trim()).length >= 3);
  return wide;
}

function metaFromRows(rows, headerAt) {
  const meta = {};
  for (let i = 0; i < headerAt; i++) {
    const cells = rows[i].map(cell => String(cell ?? '').trim()).filter(Boolean);
    if (cells.length < 2) continue;
    const key = META_KEYS[norm(cells[0]).replace(/ /g, '_')];
    if (!key) continue;
    meta[key] = cells.slice(1).join(', ').trim();
  }
  return meta;
}

function cell(row, headers, headerName) {
  if (!headerName) return '';
  const index = headers.indexOf(headerName);
  if (index < 0) return '';
  return row[index] ?? '';
}

function rowsToLines(rows, headerAt, mapping, errors, warnings) {
  const headers = rows[headerAt].map(value => String(value ?? '').trim());
  const lines = [];
  const tradeNotes = [];
  for (let i = headerAt + 1; i < rows.length; i++) {
    const row = rows[i];
    const fileRow = i + 1;
    const description = clip(cell(row, headers, mapping.description), MAX_DESC);
    const qtyRaw = cell(row, headers, mapping.qty);
    const priceRaw = cell(row, headers, mapping.unit_price);
    const totalRaw = cell(row, headers, mapping.total);
    const unit = clip(cell(row, headers, mapping.unit), 30);
    const basis = clip(cell(row, headers, mapping.basis), MAX_BASIS);
    const tradeRaw = cell(row, headers, mapping.trade);
    const blank = [description, qtyRaw, priceRaw, totalRaw, unit, basis, tradeRaw]
      .every(value => String(value ?? '').trim() === '');
    if (blank) continue;
    if (lines.length >= MAX_LINE_ITEMS) {
      errors.push({ row: fileRow, message: `More than ${MAX_LINE_ITEMS} line items` });
      break;
    }
    if (!description) {
      errors.push({ row: fileRow, message: 'Line has amounts but no description' });
      continue;
    }
    const qtyParsed = parseNumberCell(qtyRaw, 'Qty');
    const priceParsed = parseNumberCell(priceRaw, 'Unit price');
    const totalParsed = parseNumberCell(totalRaw, 'Total');
    for (const parsed of [qtyParsed, priceParsed, totalParsed]) {
      if (parsed.error) errors.push({ row: fileRow, message: parsed.error });
    }
    if (qtyParsed.error || priceParsed.error || totalParsed.error) continue;

    let qty = qtyParsed.empty ? 0 : qtyParsed.value;
    let unitPrice = priceParsed.empty ? 0 : priceParsed.value;
    const statedTotal = totalParsed.empty ? 0 : totalParsed.value;
    let unitOut = unit;
    if (priceParsed.empty && !totalParsed.empty && qty > 0) {
      unitPrice = statedTotal / qty;
      warnings.push(`Row ${fileRow}: unit price was derived from total ÷ qty.`);
    } else if (priceParsed.empty && !totalParsed.empty && qty === 0) {
      qty = 1;
      unitPrice = statedTotal;
      unitOut = unitOut || 'LS';
      warnings.push(`Row ${fileRow}: only a total was given, so it was filed as 1 LS.`);
    }
    const mapped = mapTrade(tradeRaw);
    if (mapped.remapped && mapped.from) {
      tradeNotes.push(`Row ${fileRow}: "${mapped.from}" filed under ${mapped.trade}.`);
    }
    let basisOut = basis;
    if (mapped.remapped && mapped.from && mapped.trade === 'Other') {
      const note = `Original trade: ${mapped.from}`;
      basisOut = basisOut ? `${basisOut} — ${note}` : note;
    }
    lines.push({
      trade: mapped.trade,
      description,
      qty,
      unit: unitOut,
      unit_price: unitPrice,
      total: statedTotal,
      ...(basisOut ? { basis: basisOut } : {}),
    });
  }
  if (tradeNotes.length > 8) {
    warnings.push(...tradeNotes.slice(0, 8));
    warnings.push(`${tradeNotes.length - 8} more trade names were matched to the catalog or filed under Other.`);
  } else {
    warnings.push(...tradeNotes);
  }
  return { headers, lines };
}

function applyMeta(meta, fallbackMarkup, fallbackMargin, errors) {
  const markup = percentCell(meta.markup_pct, fallbackMarkup);
  const margin = percentCell(meta.margin_pct, fallbackMargin);
  if (markup.error) errors.push({ row: null, message: markup.error });
  if (margin.error) errors.push({ row: null, message: margin.error });
  const confidenceRaw = clip(meta.confidence, 10).toLowerCase();
  let confidence = null;
  if (confidenceRaw) {
    if (confidenceRaw === 'high' || confidenceRaw === 'medium' || confidenceRaw === 'low') confidence = confidenceRaw;
    else errors.push({ row: null, message: 'confidence must be high, medium, or low' });
  }
  const dueRaw = meta.bid_due_date;
  const due = toIsoDate(dueRaw) || excelSerialToIso(dueRaw);
  return {
    project_name: clip(meta.project_name, MAX_NAME),
    name: clip(meta.name, MAX_NAME),
    markup_pct: markup.error ? fallbackMarkup : markup.value,
    margin_pct: margin.error ? fallbackMargin : margin.value,
    notes: clip(meta.notes, MAX_TEXT),
    ai_summary: clip(meta.ai_summary, MAX_TEXT),
    assumptions: stringList(meta.assumptions),
    exclusions: stringList(meta.exclusions),
    confidence,
    project: {
      gc_name: clip(meta.gc_name, 200),
      city: clip(meta.city, 120),
      state: clip(meta.state, 40),
      address: clip(meta.address, 300),
      bid_due_date: due,
      scope: clip(meta.scope, 4000),
    },
  };
}

function adjustmentWarnings(adjustments) {
  return adjustments.slice(0, 12).map(adjustment => {
    if (adjustment.kind === 'allowance') {
      return `"${adjustment.description || adjustment.trade}" had a price and no quantity, so it was counted as 1 LS.`;
    }
    return `"${adjustment.description || adjustment.trade}" total was corrected from ${adjustment.was} to ${adjustment.now} (qty × unit price).`;
  });
}

export function acceptExternalDraft(input, options = {}) {
  const errors = [];
  const warnings = [...(options.warnings ?? [])];
  const fallbackMarkup = Number.isFinite(options.markup_pct) ? options.markup_pct : 10;
  const fallbackMargin = Number.isFinite(options.margin_pct) ? options.margin_pct : 8;
  const src = input && typeof input === 'object' ? input : {};
  const markup = percentCell(src.markup_pct, fallbackMarkup);
  const margin = percentCell(src.margin_pct, fallbackMargin);
  if (markup.error) errors.push({ row: null, message: markup.error });
  if (margin.error) errors.push({ row: null, message: margin.error });
  const rawLines = Array.isArray(src.line_items) ? src.line_items : [];
  if (rawLines.length === 0) errors.push({ row: null, message: 'No line items to save' });
  if (rawLines.length > MAX_LINE_ITEMS) errors.push({ row: null, message: `More than ${MAX_LINE_ITEMS} line items` });
  const prepared = [];
  for (let i = 0; i < Math.min(rawLines.length, MAX_LINE_ITEMS); i++) {
    const line = rawLines[i];
    if (!line || typeof line !== 'object') {
      errors.push({ row: i + 1, message: 'Line item must be an object' });
      continue;
    }
    const description = clip(line.description, MAX_DESC);
    if (!description) {
      errors.push({ row: i + 1, message: 'Description is required' });
      continue;
    }
    const qtyParsed = parseNumberCell(line.qty, 'Qty');
    const priceParsed = parseNumberCell(line.unit_price, 'Unit price');
    const totalParsed = parseNumberCell(line.total, 'Total');
    for (const parsed of [qtyParsed, priceParsed, totalParsed]) {
      if (parsed.error) errors.push({ row: i + 1, message: parsed.error });
    }
    if (qtyParsed.error || priceParsed.error || totalParsed.error) continue;
    const mapped = mapTrade(line.trade);
    if (mapped.remapped && mapped.from) warnings.push(`"${mapped.from}" filed under ${mapped.trade}.`);
    prepared.push({
      trade: mapped.trade,
      description,
      qty: qtyParsed.empty ? 0 : qtyParsed.value,
      unit: clip(line.unit, 30),
      unit_price: priceParsed.empty ? 0 : priceParsed.value,
      total: totalParsed.empty ? 0 : totalParsed.value,
      ...(line.basis ? { basis: clip(line.basis, MAX_BASIS) } : {}),
    });
  }
  const reconciled = reconcileLineItems(prepared);
  warnings.push(...adjustmentWarnings(reconciled.adjustments));
  if (reconciled.items.some(line => line.total > MAX_DB_MONEY)) {
    errors.push({ row: null, message: 'A line total exceeds the database range' });
  }
  const markupPct = markup.error ? fallbackMarkup : markup.value;
  const marginPct = margin.error ? fallbackMargin : margin.value;
  const totals = computeEstimateTotals(reconciled.items, markupPct, marginPct);
  if (!Number.isFinite(totals.grandTotal) || totals.grandTotal > MAX_DB_MONEY) {
    errors.push({ row: null, message: 'Estimate total exceeds the database range' });
  }
  const trades = [...new Set(reconciled.items.map(line => line.trade))];
  const projectName = clip(src.project_name, MAX_NAME);
  const format = clip(src.format, 20) || 'json';
  const name = clip(src.name, MAX_NAME) || clip(projectName ? `${projectName} estimate` : 'Uploaded estimate', MAX_NAME);
  const confidenceRaw = clip(src.confidence, 10).toLowerCase();
  const confidence = confidenceRaw === 'high' || confidenceRaw === 'medium' || confidenceRaw === 'low'
    ? confidenceRaw
    : null;
  const analyzedAt = options.now instanceof Date ? options.now.toISOString() : new Date().toISOString();
  const filename = clip(src.filename, 255);
  const draft = {
    project_name: projectName,
    name,
    markup_pct: markupPct,
    margin_pct: marginPct,
    notes: clip(src.notes, MAX_TEXT) || null,
    ai_summary: clip(
      src.ai_summary,
      MAX_TEXT,
    ) || `Uploaded ${format} estimate (${reconciled.items.length} line items). Quantities and prices came from outside the app; totals were reconciled as qty × unit price.`,
    assumptions: stringList(src.assumptions),
    exclusions: stringList(src.exclusions),
    confidence,
    format,
    filename,
    parsed_with: src.parsed_with ?? null,
    project: {
      gc_name: clip(src.project?.gc_name ?? src.gc_name, 200),
      city: clip(src.project?.city ?? src.city, 120),
      state: clip(src.project?.state ?? src.state, 40),
      address: clip(src.project?.address ?? src.address, 300),
      bid_due_date: toIsoDate(src.project?.bid_due_date ?? src.bid_due_date) || null,
      scope: clip(src.project?.scope ?? src.scope, 4000),
    },
    trades: trades.length ? trades : ['Other'],
    line_items: reconciled.items,
    totals,
    takeoff: {
      confidence,
      assumptions: stringList(src.assumptions),
      exclusions: stringList(src.exclusions),
      missing_documents: [],
      documents_reviewed: filename ? [filename] : [],
      documents_skipped: [],
      adjustments: reconciled.adjustments,
      analyzed_at: analyzedAt,
      source: EXTERNAL_SOURCE,
      import_format: format,
      parsed_with: src.parsed_with ?? null,
    },
  };
  return {
    ok: errors.length === 0 && reconciled.items.length > 0,
    errors,
    warnings: [...new Set(warnings)],
    draft: reconciled.items.length ? draft : null,
  };
}

export function externalImportHash(draft, destination) {
  const body = {
    bid_id: destination?.bid_id ?? null,
    create_project: destination?.create_project === true,
    project_name: destination?.project_name ?? draft?.project_name ?? '',
    name: draft?.name ?? '',
    markup_pct: draft?.markup_pct ?? null,
    margin_pct: draft?.margin_pct ?? null,
    trades: draft?.trades ?? [],
    line_items: (draft?.line_items ?? []).map(line => ({
      trade: line.trade,
      description: line.description,
      qty: line.qty,
      unit: line.unit,
      unit_price: line.unit_price,
      total: line.total,
      basis: line.basis ?? '',
    })),
  };
  return createHash('md5').update(JSON.stringify(body)).digest('hex');
}

function fenceBlocks(text) {
  const blocks = [];
  const re = /```([a-z0-9_-]+)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = re.exec(text))) {
    blocks.push({ lang: (match[1] ?? '').toLowerCase(), body: match[2].trim() });
  }
  return blocks;
}

function parseJsonValue(value, options) {
  const root = value && typeof value === 'object' ? value : null;
  if (!root) return null;
  const wrapped = !Array.isArray(root) && root.estimate && typeof root.estimate === 'object'
    ? { ...root.estimate, ...pickProject(root) }
    : root;
  const rows = Array.isArray(wrapped)
    ? wrapped
    : wrapped.line_items ?? wrapped.items ?? wrapped.rows ?? wrapped.lines ?? null;
  if (!Array.isArray(rows)) return null;
  if (rows.length === 0) {
    return unfinished('json', [{ row: null, message: 'JSON estimate has no line items' }], options);
  }
  if (rows.every(row => row && typeof row === 'object' && !Array.isArray(row))) {
    const headers = [...new Set(rows.flatMap(row => Object.keys(row)))];
    const explicit = options.mapping;
    const mapping = explicit && Object.keys(explicit).some(key => explicit[key])
      ? resolveExplicit(headers, explicit)
      : suggestMapping(headers);
    const grid = [headers, ...rows.map(row => headers.map(header => stringifyCell(row[header])))];
    return fromGrid(grid, 0, mapping, 'json', metaFromObject(wrapped), options);
  }
  return null;
}

function pickProject(root) {
  const out = {};
  for (const key of ['project_name', 'gc_name', 'city', 'state', 'address', 'bid_due_date', 'scope']) {
    if (root[key] != null && root.estimate?.[key] == null) out[key] = root[key];
  }
  return out;
}

function metaFromObject(obj) {
  const meta = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'line_items' || key === 'items' || key === 'rows' || key === 'lines' || key === 'takeoff') continue;
    if (value == null || typeof value === 'object') continue;
    const mapped = META_KEYS[norm(key).replace(/ /g, '_')];
    if (mapped) meta[mapped] = String(value);
  }
  if (obj.takeoff && typeof obj.takeoff === 'object') {
    if (!meta.assumptions && obj.takeoff.assumptions) meta.assumptions = obj.takeoff.assumptions;
    if (!meta.exclusions && obj.takeoff.exclusions) meta.exclusions = obj.takeoff.exclusions;
    if (!meta.confidence && obj.takeoff.confidence) meta.confidence = String(obj.takeoff.confidence);
  }
  if (Array.isArray(obj.assumptions)) meta.assumptions = obj.assumptions;
  if (Array.isArray(obj.exclusions)) meta.exclusions = obj.exclusions;
  return meta;
}

function stringifyCell(value) {
  if (value == null) return '';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return String(value);
}

function resolveExplicit(headers, explicit) {
  const mapping = emptyMapping();
  const errors = [];
  for (const field of FIELDS) {
    const header = explicit?.[field.key];
    if (header == null || header === '') continue;
    if (!headers.includes(header)) {
      errors.push({ row: null, message: `Column "${header}" is not in this file` });
      continue;
    }
    mapping[field.key] = header;
  }
  return { mapping, errors };
}

function fromGrid(rows, presetHeader, mappingOrExplicit, format, seedMeta, options) {
  const errors = [];
  const warnings = [];
  const headerAt = presetHeader >= 0 ? presetHeader : headerIndex(rows);
  if (headerAt < 0) {
    return unfinished(format, [{ row: null, message: 'No header row found. Use the CSV template or map the columns.' }], options);
  }
  const headers = rows[headerAt].map(value => String(value ?? '').trim());
  let mapping;
  if (mappingOrExplicit?.mapping) {
    mapping = mappingOrExplicit.mapping;
    errors.push(...(mappingOrExplicit.errors ?? []));
  } else if (options.mapping && Object.values(options.mapping).some(Boolean)) {
    const resolved = resolveExplicit(headers, options.mapping);
    mapping = resolved.mapping;
    errors.push(...resolved.errors);
  } else {
    mapping = mappingOrExplicit ?? suggestMapping(headers);
  }
  const needsMapping = !mappingComplete(mapping);
  const meta = { ...metaFromRows(rows, headerAt), ...seedMeta };
  const applied = applyMeta(meta, options.markup_pct ?? 10, options.margin_pct ?? 8, errors);
  if (needsMapping) {
    return {
      kind: 'structured',
      format,
      needs_mapping: true,
      headers,
      suggested_mapping: suggestMapping(headers),
      mapping,
      fields: FIELDS,
      errors: errors.length ? errors : [{ row: null, message: 'Map Description and at least one of Qty, Unit Price, or Total before saving.' }],
      warnings,
      can_save: false,
      draft: null,
      extracted_text: null,
    };
  }
  const built = rowsToLines(rows, headerAt, mapping, errors, warnings);
  const accepted = acceptExternalDraft({
    ...applied,
    assumptions: applied.assumptions,
    exclusions: applied.exclusions,
    line_items: built.lines,
    format,
    filename: options.filename,
    parsed_with: options.parsed_with ?? null,
  }, { warnings, markup_pct: applied.markup_pct, margin_pct: applied.margin_pct, now: options.now });
  return {
    kind: 'structured',
    format,
    needs_mapping: false,
    headers: built.headers,
    suggested_mapping: suggestMapping(built.headers),
    mapping,
    fields: FIELDS,
    errors: [...errors, ...accepted.errors],
    warnings: accepted.warnings,
    can_save: errors.length === 0 && accepted.ok,
    draft: accepted.draft,
    extracted_text: null,
  };
}

function unfinished(format, errors, options, extracted = null) {
  return {
    kind: extracted != null || format === 'text' || format === 'pdf' ? 'unstructured' : 'structured',
    format,
    needs_mapping: false,
    headers: [],
    suggested_mapping: emptyMapping(),
    mapping: emptyMapping(),
    fields: FIELDS,
    errors,
    warnings: [],
    can_save: false,
    draft: null,
    extracted_text: extracted,
  };
}

function parseText(text, options) {
  const trimmed = String(text ?? '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    return unfinished('text', [{ row: null, message: 'Nothing to read. Upload a file or paste the estimate.' }], options);
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = parseJsonValue(JSON.parse(trimmed), options);
      if (parsed) return parsed;
    } catch {
      /* fall through to fences and delimited text */
    }
  }
  const fences = fenceBlocks(trimmed);
  for (let i = fences.length - 1; i >= 0; i--) {
    const block = fences[i];
    if (block.lang === 'json' || block.body.startsWith('{') || block.body.startsWith('[')) {
      try {
        const parsed = parseJsonValue(JSON.parse(block.body), options);
        if (parsed && (parsed.can_save || parsed.needs_mapping || parsed.errors.length)) return { ...parsed, format: parsed.format === 'json' ? 'text' : parsed.format };
      } catch {
        /* try the next fence */
      }
    }
    if (block.lang === 'csv' || block.lang === 'tsv' || !block.lang) {
      const delimiter = block.lang === 'tsv' ? '\t' : detectDelimiter(block.body);
      const grid = parseDelimited(block.body, delimiter);
      if (grid.length >= 2) {
        const result = fromGrid(grid, headerIndex(grid), null, 'text', {}, options);
        if (result.can_save || result.needs_mapping) return result;
      }
    }
  }
  const delimiter = detectDelimiter(trimmed);
  const grid = parseDelimited(trimmed, delimiter);
  if (grid.length >= 2 && grid[0].length >= 2) {
    const result = fromGrid(grid, -1, null, options.formatHint || 'csv', {}, options);
    if (result.needs_mapping || result.draft || result.errors.some(error => error.row != null)) return result;
  }
  return unfinished('text', [{
    row: null,
    message: 'This is not a CSV or JSON estimate. Parse it with Nous or Gemini, or paste a fenced csv block from the prompt.',
  }], options, trimmed.slice(0, 20000));
}

/**
 * @param {{ text?: string, bytes?: Uint8Array, filename?: string, mapping?: Record<string, string | null>, markup_pct?: number, margin_pct?: number, parsed_with?: string | null, now?: Date, formatHint?: string }} input
 */
export function parseExternalEstimate(input = {}) {
  const filename = String(input.filename ?? '');
  const options = { ...input, filename };
  const bytes = input.bytes ? (input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(input.bytes)) : null;
  const lower = filename.toLowerCase();
  if (bytes && (lower.endsWith('.pdf') || (bytes.length >= 5 && new TextDecoder('latin1').decode(bytes.subarray(0, 5)) === '%PDF-'))) {
    const text = extractPdfText(bytes);
    if (text) {
      const parsed = parseText(text, { ...options, formatHint: 'pdf' });
      if (parsed.can_save || parsed.needs_mapping) return { ...parsed, format: 'pdf' };
      return unfinished('pdf', parsed.errors.length ? parsed.errors : [{
        row: null,
        message: 'The PDF has text, but it is not a table yet. Parse it with Nous or Gemini, or paste the line items as CSV.',
      }], options, text.slice(0, 20000));
    }
    return unfinished('pdf', [{
      row: null,
      message: 'This PDF has no text layer. Google Gemini can read a scanned estimate when GEMINI_API_KEY is set. Otherwise paste the line items or upload a CSV.',
    }], options, '');
  }
  if (bytes && (lower.endsWith('.xlsx') || lower.endsWith('.xlsm') || (bytes[0] === 0x50 && bytes[1] === 0x4b) || (bytes[0] === 0xd0 && bytes[1] === 0xcf))) {
    try {
      const grid = readXlsxRows(bytes);
      return fromGrid(grid, -1, null, 'xlsx', {}, options);
    } catch (error) {
      return unfinished('xlsx', [{ row: null, message: error instanceof Error ? error.message : 'Could not read the spreadsheet' }], options);
    }
  }
  const text = input.text ?? (bytes ? new TextDecoder('utf-8', { fatal: false }).decode(bytes) : '');
  const formatHint = lower.endsWith('.json') ? 'json' : lower.endsWith('.csv') || lower.endsWith('.tsv') ? 'csv' : undefined;
  return parseText(text, { ...options, formatHint });
}

export function shouldParseWithAi(parsed, useAi) {
  if (useAi === false) return false;
  return parsed?.kind === 'unstructured';
}
