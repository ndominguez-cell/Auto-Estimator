// Single source of truth for estimate arithmetic.
//
// Why this exists: the AI takeoff regularly emits a line item that carries a
// price but no quantity — qty 0 with a lump-sum figure parked in unit_price —
// whenever it cannot scale a quantity off the drawings. Summing each item's
// `total` blindly meant that scope silently contributed $0 to the bid, so an
// added-on trade could show "$25,000" next to it and still not move the total.
//
// Every write path now runs items through reconcileLineItems(), which enforces
// one invariant: total === qty x unit_price. A priced-but-unquantified line
// becomes a 1 x LS allowance so it is counted, and the change is reported back
// so the UI can show exactly what was folded in.

export interface LineItem {
  trade: string;
  description: string;
  qty: number;
  unit: string;
  unit_price: number;
  total: number;
  basis?: string;
}

export interface LineItemAdjustment {
  /** allowance = priced but unquantified, counted as 1 x LS.
   *  total_corrected = stated total disagreed with qty x unit_price. */
  kind: 'allowance' | 'total_corrected';
  trade: string;
  description: string;
  was: number;
  now: number;
}

export interface EstimateTotals {
  subtotal: number;
  markupAmount: number;
  subtotalWithMarkup: number;
  marginAmount: number;
  grandTotal: number;
}

const ALLOWANCE_NOTE =
  'Counted as a lump-sum allowance — the documents did not support a quantity takeoff. Verify before submitting.';

/** Coerce anything the model or an old record might hand us into a finite number. */
export function toNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = parseFloat(String(value ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Round to cents. The epsilon nudge keeps exact half-cents rounding up rather
 * than down — binary floats store 1.005 as 1.00499…, so a plain Math.round
 * would quietly shave a cent off values that land on the boundary.
 */
export function money(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function appendBasis(basis: unknown, note: string): string {
  const existing = typeof basis === 'string' ? basis.trim() : '';
  if (!existing) return note;
  return existing.includes(note) ? existing : `${existing} — ${note}`;
}

/**
 * Normalize a line-item list so every total equals qty x unit_price, and no
 * priced scope goes uncounted. Returns the corrected items plus a description
 * of every change made, so nothing is altered invisibly.
 */
export function reconcileLineItems(raw: unknown): {
  items: LineItem[];
  adjustments: LineItemAdjustment[];
} {
  const source = Array.isArray(raw) ? raw : [];
  const items: LineItem[] = [];
  const adjustments: LineItemAdjustment[] = [];

  for (const entry of source) {
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;

    const trade = String(r.trade ?? '').trim() || 'Other';
    const description = String(r.description ?? '').trim();
    const qty = Math.max(0, toNumber(r.qty));
    const unitPrice = Math.max(0, toNumber(r.unit_price));
    const statedTotal = toNumber(r.total);
    const unit = String(r.unit ?? '').trim();

    // Priced but unquantified: the lump sum lives in unit_price. Count it.
    if (qty === 0 && unitPrice > 0) {
      items.push({
        trade,
        description,
        qty: 1,
        unit: 'LS',
        unit_price: money(unitPrice),
        total: money(unitPrice),
        basis: appendBasis(r.basis, ALLOWANCE_NOTE),
      });
      adjustments.push({
        kind: 'allowance',
        trade,
        description,
        was: money(statedTotal),
        now: money(unitPrice),
      });
      continue;
    }

    const total = money(qty * unitPrice);
    if (Math.abs(total - statedTotal) >= 0.01) {
      adjustments.push({
        kind: 'total_corrected',
        trade,
        description,
        was: money(statedTotal),
        now: total,
      });
    }

    items.push({
      trade,
      description,
      qty,
      unit: unit || (qty === 1 ? 'LS' : 'EA'),
      unit_price: money(unitPrice),
      total,
      ...(typeof r.basis === 'string' && r.basis.trim() ? { basis: r.basis.trim() } : {}),
    });
  }

  return { items, adjustments };
}

/** Markup then margin, matching how the estimate reads top to bottom. */
export function computeEstimateTotals(
  items: Array<{ total?: number | null }>,
  markupPct: number,
  marginPct: number
): EstimateTotals {
  const markup = Number.isFinite(markupPct) ? markupPct : 0;
  const margin = Number.isFinite(marginPct) ? marginPct : 0;

  const subtotal = money(items.reduce((sum, li) => sum + toNumber(li?.total), 0));
  const markupAmount = money(subtotal * (markup / 100));
  const subtotalWithMarkup = money(subtotal + markupAmount);
  const marginAmount = money(subtotalWithMarkup * (margin / 100));
  const grandTotal = money(subtotalWithMarkup + marginAmount);

  return { subtotal, markupAmount, subtotalWithMarkup, marginAmount, grandTotal };
}

/** Dollar value an adjustment set added to (or removed from) the subtotal. */
export function adjustmentDelta(adjustments: LineItemAdjustment[]): number {
  return money(adjustments.reduce((sum, a) => sum + (a.now - a.was), 0));
}
