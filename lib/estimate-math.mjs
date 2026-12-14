// Runtime twin of lib/estimate-math.ts so the node test runner can exercise the
// arithmetic directly. Keep the two in sync — tests/estimate-math.test.mjs
// asserts the rules, and tests/trade-scope.test.mjs pins the TS call sites.

const ALLOWANCE_NOTE =
  'Counted as a lump-sum allowance — the documents did not support a quantity takeoff. Verify before submitting.';

export function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = parseFloat(String(value ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function money(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function appendBasis(basis, note) {
  const existing = typeof basis === 'string' ? basis.trim() : '';
  if (!existing) return note;
  return existing.includes(note) ? existing : `${existing} — ${note}`;
}

export function reconcileLineItems(raw) {
  const source = Array.isArray(raw) ? raw : [];
  const items = [];
  const adjustments = [];

  for (const entry of source) {
    if (!entry || typeof entry !== 'object') continue;

    const trade = String(entry.trade ?? '').trim() || 'Other';
    const description = String(entry.description ?? '').trim();
    const qty = Math.max(0, toNumber(entry.qty));
    const unitPrice = Math.max(0, toNumber(entry.unit_price));
    const statedTotal = toNumber(entry.total);
    const unit = String(entry.unit ?? '').trim();

    if (qty === 0 && unitPrice > 0) {
      items.push({
        trade,
        description,
        qty: 1,
        unit: 'LS',
        unit_price: money(unitPrice),
        total: money(unitPrice),
        basis: appendBasis(entry.basis, ALLOWANCE_NOTE),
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
      adjustments.push({ kind: 'total_corrected', trade, description, was: money(statedTotal), now: total });
    }

    items.push({
      trade,
      description,
      qty,
      unit: unit || (qty === 1 ? 'LS' : 'EA'),
      unit_price: money(unitPrice),
      total,
      ...(typeof entry.basis === 'string' && entry.basis.trim() ? { basis: entry.basis.trim() } : {}),
    });
  }

  return { items, adjustments };
}

export function computeEstimateTotals(items, markupPct, marginPct) {
  const markup = Number.isFinite(markupPct) ? markupPct : 0;
  const margin = Number.isFinite(marginPct) ? marginPct : 0;

  const subtotal = money(items.reduce((sum, li) => sum + toNumber(li?.total), 0));
  const markupAmount = money(subtotal * (markup / 100));
  const subtotalWithMarkup = money(subtotal + markupAmount);
  const marginAmount = money(subtotalWithMarkup * (margin / 100));
  const grandTotal = money(subtotalWithMarkup + marginAmount);

  return { subtotal, markupAmount, subtotalWithMarkup, marginAmount, grandTotal };
}

export function adjustmentDelta(adjustments) {
  return money(adjustments.reduce((sum, a) => sum + (a.now - a.was), 0));
}
