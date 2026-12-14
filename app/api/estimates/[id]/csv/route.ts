import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser } from '@/lib/auth';
import { reconcileLineItems, computeEstimateTotals } from '@/lib/estimate-math';

export async function GET(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const supabase = createServiceClient();
  const { data, error } = await supabase
    .from('estimates')
    .select('name, line_items, markup_pct, margin_pct, total_amount')
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .single();

  if (error || !data) return new NextResponse('Not found', { status: 404 });

  // Export the reconciled numbers so the rows actually add up to the total.
  const { items } = reconcileLineItems(data.line_items);
  const markupPct = Number(data.markup_pct ?? 10);
  const marginPct = Number(data.margin_pct ?? 8);
  const totals = computeEstimateTotals(items, markupPct, marginPct);

  function esc(v: string | number | null | undefined) {
    let s = String(v ?? '');
    // Neutralize spreadsheet formula injection: line items come from AI output
    // and user edits, so a cell like =WEBSERVICE(...) would execute on open.
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  }

  const rows: Array<Array<string | number>> = [
    ['Trade', 'Description', 'Qty', 'Unit', 'Unit Price', 'Total'],
    ...items.map(li => [li.trade, li.description, li.qty, li.unit, li.unit_price, li.total]),
    [],
    ['', '', '', '', 'Subtotal', totals.subtotal],
    ['', '', '', '', `Markup (${markupPct}%)`, totals.markupAmount],
    ['', '', '', '', 'Subtotal + Markup', totals.subtotalWithMarkup],
    ['', '', '', '', `Margin (${marginPct}%)`, totals.marginAmount],
    ['', '', '', '', 'Grand Total', totals.grandTotal],
  ];

  const csv = rows.map(r => r.map(c => esc(c as string | number | null)).join(',')).join('\n');
  const filename = `${data.name.replace(/[^a-z0-9]/gi, '_')}_estimate.csv`;

  return new NextResponse(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}
