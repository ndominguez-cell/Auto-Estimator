import {
  normalizeItemKey,
  normalizeTrade,
  normalizeUnit,
} from './cost-observations.mjs';

/**
 * Build cost_observations rows from an informal import (spreadsheet/email
 * history). Mirrors buildApprovedEstimateObservations' contract: any invalid
 * row makes V non-zero and blocks the whole batch, so evidence is never
 * partially learned. Idempotent per (sourceRef, row index) so re-importing the
 * same file overwrites rather than duplicates.
 */

const IMPORTABLE_KINDS = new Set(['actual_cost', 'supplier_quote', 'public_bid_price']);
const DEFAULT_CONFIDENCE = Object.freeze({
  actual_cost: 0.8,
  supplier_quote: 0.7,
  public_bid_price: 0.5,
});
const SOURCE_NAME = 'manual_import';

function dateOnly(value) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}

function clamp01(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}

/**
 * @param {{
 *   workspaceId: string,
 *   createdBy?: string | null,
 *   sourceRef: string,   // stable batch key, e.g. the file name
 *   rows: Array<{
 *     kind?: string, trade?: unknown, description?: unknown, unit?: unknown,
 *     quantity?: unknown, unit_cost?: unknown, observed_on?: unknown,
 *     region_code?: unknown, confidence?: unknown,
 *   }>,
 * }} input
 */
export function buildImportedObservations(input) {
  const issues = [];
  const inputRows = Array.isArray(input?.rows) ? input.rows : [];

  if (!input?.workspaceId) issues.push({ field: 'workspaceId', reason: 'required' });
  if (!input?.sourceRef) issues.push({ field: 'sourceRef', reason: 'required' });
  if (inputRows.length === 0) issues.push({ field: 'rows', reason: 'at_least_one_required' });

  const rows = inputRows.map((raw, index) => {
    const rowNumber = index + 1;
    const kind = typeof raw?.kind === 'string' ? raw.kind.trim() : 'actual_cost';
    const trade = normalizeTrade(raw?.trade);
    const description = typeof raw?.description === 'string' ? raw.description.trim() : '';
    const itemKey = normalizeItemKey(description);
    const unit = normalizeUnit(raw?.unit);
    const quantity = Number(raw?.quantity);
    const unitCost = Number(raw?.unit_cost);
    const observedOn = dateOnly(raw?.observed_on);

    if (!IMPORTABLE_KINDS.has(kind)) issues.push({ row: rowNumber, field: 'kind', reason: 'unsupported' });
    if (!trade) issues.push({ row: rowNumber, field: 'trade', reason: 'unsupported' });
    if (!itemKey) issues.push({ row: rowNumber, field: 'description', reason: 'required' });
    if (!unit) issues.push({ row: rowNumber, field: 'unit', reason: 'unsupported' });
    if (!Number.isFinite(quantity) || quantity <= 0) issues.push({ row: rowNumber, field: 'quantity', reason: 'must_be_positive' });
    if (!Number.isFinite(unitCost) || unitCost < 0) issues.push({ row: rowNumber, field: 'unit_cost', reason: 'must_be_non_negative' });
    if (!observedOn) issues.push({ row: rowNumber, field: 'observed_on', reason: 'invalid_date' });

    const regionCode = typeof raw?.region_code === 'string' && raw.region_code.trim() ? raw.region_code.trim() : null;

    return {
      workspace_id: input.workspaceId,
      observation_kind: IMPORTABLE_KINDS.has(kind) ? kind : 'actual_cost',
      source_name: SOURCE_NAME,
      source_ref: input.sourceRef,
      source_line_ref: `row-${rowNumber}`,
      bid_id: null,
      estimate_id: null,
      trade,
      item_key: itemKey,
      description,
      unit,
      quantity: Number.isFinite(quantity) ? quantity : 0,
      unit_cost: Number.isFinite(unitCost) ? unitCost : 0,
      region_code: regionCode,
      observed_on: observedOn,
      confidence: clamp01(raw?.confidence, DEFAULT_CONFIDENCE[kind] ?? 0.7),
      provenance: { origin: 'manual_import', source_ref: input.sourceRef, row_index: index },
      created_by: input.createdBy || null,
    };
  });

  if (issues.length > 0) {
    return { status: 'blocked', V: issues.length, rowCount: inputRows.length, issues, rows: [] };
  }
  return { status: 'ready', V: 0, rowCount: rows.length, issues: [], rows };
}

/**
 * Parse a CSV string into import rows. Header-driven; recognizes the columns
 * kind, trade, description, unit, quantity, unit_cost, observed_on,
 * region_code, confidence (case-insensitive, spaces/underscores interchangeable).
 * Minimal RFC-4180 handling: double-quoted fields with escaped quotes.
 */
export function parseCostCsv(text) {
  const records = splitCsv(String(text ?? ''));
  if (records.length === 0) return { header: [], rows: [] };

  const header = records[0].map((h) => h.toLowerCase().replace(/\s+/g, '_').trim());
  const idx = (name) => header.indexOf(name);
  const map = {
    kind: idx('kind'),
    trade: idx('trade'),
    description: idx('description'),
    unit: idx('unit'),
    quantity: idx('quantity'),
    unit_cost: idx('unit_cost') !== -1 ? idx('unit_cost') : idx('unitprice') !== -1 ? idx('unitprice') : idx('price'),
    observed_on: idx('observed_on') !== -1 ? idx('observed_on') : idx('date'),
    region_code: idx('region_code') !== -1 ? idx('region_code') : idx('region'),
    confidence: idx('confidence'),
  };

  const rows = records.slice(1)
    .filter((cells) => cells.some((c) => c.trim() !== ''))
    .map((cells) => {
      const at = (key) => (map[key] >= 0 ? cells[map[key]]?.trim() : undefined);
      return {
        kind: at('kind') || undefined,
        trade: at('trade'),
        description: at('description'),
        unit: at('unit'),
        quantity: at('quantity'),
        unit_cost: at('unit_cost'),
        observed_on: at('observed_on'),
        region_code: at('region_code'),
        confidence: at('confidence'),
      };
    });

  return { header, rows };
}

function splitCsv(text) {
  const rows = [];
  let field = '';
  let row = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
    } else if (ch === '\r') {
      // ignore; \n handles the break
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}
