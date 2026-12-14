import { BRAND } from '@/lib/branding';
import { notFound } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { formatDate } from '@/lib/utils';
import { computePayApplication, netChangeOrders, type PayAppInput, type SovLine } from '@/lib/sov-math';
import PrintActions from '@/app/(app)/estimates/[id]/print/PrintActions';

export const revalidate = 0;

const usd = (n: number) =>
  new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n ?? 0);

/**
 * Subcontractor's Application and Certificate for Payment — the two-page form
 * NGU's GCs expect ("Exhibit A"): the G702-style certificate on page one and
 * the G703 continuation sheet on page two, including the notary block.
 *
 * Deliberately plain black-on-white with literal colours rather than theme
 * variables: this is printed, signed and sometimes notarized.
 */
export default async function PayAppPrintPage(props: { params: Promise<{ id: string; appId: string }> }) {
  const params = await props.params;
  const supabase = await createClient();

  const { data: app } = await supabase
    .from('pay_applications')
    .select('*')
    .eq('id', params.appId)
    .maybeSingle();
  if (!app || app.sov_id !== params.id) notFound();

  const [{ data: sov }, { data: lineRows }, { data: coRows }, { data: appRows }] = await Promise.all([
    supabase.from('schedule_of_values').select('*, bids(project_name, address, city, state, gc_name)').eq('id', params.id).maybeSingle(),
    supabase.from('sov_line_items').select('*').eq('sov_id', params.id).order('sort_order'),
    supabase.from('change_orders').select('*').eq('sov_id', params.id),
    supabase.from('pay_applications').select('*').eq('sov_id', params.id).order('application_no'),
  ]);
  if (!sov) notFound();

  const appIds = (appRows ?? []).map(a => a.id);
  const { data: entryRows } = appIds.length
    ? await supabase.from('pay_app_lines').select('*').in('pay_app_id', appIds)
    : { data: [] as Array<{
        pay_app_id: string; sov_line_id: string; this_period: number;
        stored_materials: number; retainage_released?: number | null;
      }> };

  const entriesByApp = new Map<string, PayAppInput['entries']>();
  for (const row of (entryRows ?? [])) {
    const list = entriesByApp.get(row.pay_app_id) ?? [];
    list.push({
      sov_line_id: row.sov_line_id,
      this_period: Number(row.this_period),
      stored_materials: Number(row.stored_materials),
      retainage_released: Number(row.retainage_released ?? 0),
    });
    entriesByApp.set(row.pay_app_id, list);
  }
  const inputs: PayAppInput[] = (appRows ?? []).map(a => ({
    application_no: a.application_no,
    retainage_pct: Number(a.retainage_pct),
    entries: entriesByApp.get(a.id) ?? [],
  }));

  const lines = (lineRows ?? []) as unknown as SovLine[];
  const changeOrders = (coRows ?? []) as Array<{ amount: number; status: string }>;
  const { rows, summary } = computePayApplication(
    lines,
    inputs.find(i => i.application_no === app.application_no)!,
    inputs.filter(i => i.application_no !== app.application_no),
    changeOrders,
    Number(sov.original_contract_sum)
  );

  const bid = sov.bids as unknown as {
    project_name?: string; address?: string; city?: string; state?: string; gc_name?: string;
  } | null;

  const pct = Number(app.retainage_pct);
  // The standard form has no release column. Only widen the continuation sheet
  // when there is actually a release to explain, so a normal application still
  // prints as the A–I sheet NGU's GCs already accept.
  const hasRelease = summary.retainage_released > 0;
  const additions = changeOrders.filter(c => c.status === 'Approved' && Number(c.amount) > 0)
    .reduce((s, c) => s + Number(c.amount), 0);
  const deductions = changeOrders.filter(c => c.status === 'Approved' && Number(c.amount) < 0)
    .reduce((s, c) => s + Math.abs(Number(c.amount)), 0);

  return (
    <div className="min-h-screen bg-white p-8 text-black print:p-0">
      <style>{`
        @media print {
          body { margin: 0; }
          .no-print { display: none !important; }
          @page { margin: 0.5in; size: letter portrait; }
          .page-break { page-break-before: always; }
        }
        .fm { border: 1px solid #000; border-collapse: collapse; }
        .fm td, .fm th { border: 1px solid #000; padding: 2px 4px; font-size: 9.5px; }
        .rule { border-bottom: 1px solid #000; }
      `}</style>

      <div className="no-print mb-4">
        <PrintActions />
      </div>

      {/* ============ PAGE ONE — certificate ============ */}
      <div className="mx-auto max-w-[8in] text-[10px]">
        <div className="flex items-end justify-between">
          <div className="text-[11px] font-bold">EXHIBIT A</div>
          <div className="text-[9px] italic">PAGE ONE OF TWO PAGES</div>
        </div>
        <h1 className="border-b-2 border-black pb-1 text-[15px] font-bold tracking-tight">
          SUBCONTRACTOR&apos;S APPLICATION AND CERTIFICATE FOR PAYMENT
        </h1>

        {/* Parties + period */}
        <table className="fm mt-2 w-full">
          <tbody>
            <tr>
              <td className="w-[14%] align-top font-bold">TO:</td>
              <td className="w-[28%] align-top whitespace-pre-line">
                {sov.gc_name || bid?.gc_name || '—'}
                {sov.gc_address ? `\n${sov.gc_address}` : ''}
              </td>
              <td className="w-[12%] align-top font-bold">PROJECT:</td>
              <td className="w-[26%] align-top whitespace-pre-line">
                {bid?.project_name ?? sov.name}
                {bid?.address ? `\n${bid.address}` : ''}
                {[bid?.city, bid?.state].filter(Boolean).length ? `\n${[bid?.city, bid?.state].filter(Boolean).join(', ')}` : ''}
              </td>
              <td className="w-[12%] align-top font-bold">APPLICATION NO:</td>
              <td className="w-[8%] align-top text-center font-bold">{app.application_no}</td>
            </tr>
            <tr>
              <td className="align-top font-bold">FROM:</td>
              <td className="align-top whitespace-pre-line">{BRAND.companyName}{'\n'}{BRAND.location}</td>
              <td className="align-top font-bold">Contract for:</td>
              <td className="align-top">{sov.contract_for || '—'}</td>
              <td className="align-top font-bold">PERIOD FROM:</td>
              <td className="align-top text-center">{app.period_from ? formatDate(app.period_from, 'M/d/yyyy') : '—'}</td>
            </tr>
            <tr>
              <td className="align-top font-bold">CONTRACT NO:</td>
              <td className="align-top">{sov.contract_number || '—'}</td>
              <td className="align-top font-bold">CONTRACT DATE:</td>
              <td className="align-top">{sov.contract_date ? formatDate(sov.contract_date, 'M/d/yyyy') : '—'}</td>
              <td className="align-top font-bold">PERIOD TO:</td>
              <td className="align-top text-center">{app.period_to ? formatDate(app.period_to, 'M/d/yyyy') : '—'}</td>
            </tr>
          </tbody>
        </table>

        <div className="mt-2 flex gap-3">
          {/* Change order summary */}
          <table className="fm w-[38%] self-start">
            <tbody>
              <tr><td colSpan={3} className="font-bold">CHANGE ORDER SUMMARY</td></tr>
              <tr>
                <td className="w-1/2">Change Orders approved in previous months</td>
                <td className="text-center font-bold">ADDITIONS</td>
                <td className="text-center font-bold">DEDUCTIONS</td>
              </tr>
              <tr><td>Approved this Month</td><td className="text-right">{usd(additions)}</td><td className="text-right">{usd(deductions)}</td></tr>
              <tr><td className="font-bold">TOTALS</td><td className="text-right font-bold">{usd(additions)}</td><td className="text-right font-bold">{usd(deductions)}</td></tr>
              <tr><td className="font-bold">Net change by Change Order</td><td colSpan={2} className="text-right font-bold">{usd(summary.net_change_orders)}</td></tr>
            </tbody>
          </table>

          {/* Certificate lines 1-9 */}
          <table className="fm flex-1">
            <tbody>
              <CertRow n="1" label="ORIGINAL CONTRACT SUM" value={summary.original_contract_sum} />
              <CertRow n="2" label="Net change by Approved Change Order or Back Charge" value={summary.net_change_orders} />
              <CertRow n="3" label="CONTRACT SUM TO DATE (Line 1 +/- 2)" value={summary.contract_sum_to_date} bold />
              <CertRow n="4" label="TOTAL COMPLETED & STORED TO DATE (Column G on Continuation Sheet)" value={summary.total_completed_and_stored} />
              <tr><td className="font-bold">5</td><td colSpan={2} className="font-bold">RETAINAGE:</td></tr>
              <CertRow n="a." label={`${pct}% of Completed Work (Column D+E on Continuation)`} value={summary.retainage_completed_work} indent />
              <CertRow n="b." label={`${pct}% of Stored Material (Column F on Continuation)`} value={summary.retainage_stored_material} indent />
              {hasRelease && (
                <CertRow n="c." label="Less Retainage Released to Date" value={-summary.retainage_released} indent />
              )}
              <CertRow
                n=""
                label={`Total Retainage (Line 5a + 5b${hasRelease ? ' less 5c' : ''} or Column I of Continuation)`}
                value={summary.total_retainage}
                bold
              />
              <CertRow n="6" label="TOTAL EARNED LESS RETAINAGE (Line 4 less Line 5 Total)" value={summary.total_earned_less_retainage} bold />
              <CertRow n="7" label="LESS PREVIOUS CERTIFICATES FOR PAYMENT (Line 6 from prior Certificate)" value={summary.less_previous_certificates} />
              <CertRow n="8" label="CURRENT PAYMENT DUE" value={summary.current_payment_due} bold />
              <CertRow n="9" label="BALANCE TO FINISH, PLUS RETAINAGE (Line 3 less Line 6)" value={summary.balance_to_finish} />
            </tbody>
          </table>
        </div>

        {/* Certification + notary */}
        <div className="mt-2 flex gap-3 text-[9px]">
          <div className="w-1/2">
            <p className="leading-snug">
              The undersigned certifies that to the best of their knowledge, information and belief the
              Work covered by this Application for Payment has been completed in accordance with the
              Contract Documents, that all amounts have been paid by the Contractor for Work for which
              previous Certificates for Payment were issued and payments received from the Contractor,
              and that current payment shown herein is now due.
            </p>
            <div className="mt-4">
              <div className="font-bold">SUBCONTRACTOR: {BRAND.companyName}</div>
              <div className="mt-4 flex gap-3">
                <div className="flex-1 rule">By:</div>
                <div className="w-28 rule">Date:</div>
              </div>
              <div className="mt-3 rule">TITLE:</div>
            </div>
          </div>

          <div className="w-1/2 border border-black p-2">
            <div className="font-bold">NOTARY</div>
            <p className="mt-2">
              Subscribed and sworn to before me this ______ day of ____________________, 20____.
            </p>
            <div className="mt-4 rule">Notary Public:</div>
            <div className="mt-3 flex gap-3">
              <div className="flex-1 rule">State of:</div>
              <div className="flex-1 rule">County of:</div>
            </div>
            <div className="mt-3 rule">My Commission expires:</div>
          </div>
        </div>

        <div className="mt-2 text-[8.5px] italic">
          This Certificate is not negotiable. Subcontractor certifies that all insurance and related
          coverage per contract is current as of this application date.
        </div>
      </div>

      {/* ============ PAGE TWO — continuation sheet ============ */}
      <div className="page-break mx-auto mt-8 max-w-[8in] text-[10px] print:mt-0">
        <div className="flex items-end justify-between">
          <div className="text-[11px] font-bold">EXHIBIT A (cont.)</div>
          <div className="text-[9px] italic">PAGE TWO OF TWO PAGES</div>
        </div>
        <h2 className="border-b-2 border-black pb-1 text-[14px] font-bold">CONTINUATION SHEET</h2>

        <table className="fm mt-2 w-full">
          <tbody>
            <tr>
              <td className="w-[10%] font-bold">FROM:</td>
              <td className="w-[26%]">{BRAND.companyName}</td>
              <td className="w-[10%] font-bold">PROJECT:</td>
              <td className="w-[26%]">{bid?.project_name ?? sov.name}</td>
              <td className="w-[16%] font-bold">APPLICATION NUMBER:</td>
              <td className="w-[12%] text-center font-bold">{app.application_no}</td>
            </tr>
            <tr>
              <td className="font-bold">CONTRACT DATE:</td>
              <td>{sov.contract_date ? formatDate(sov.contract_date, 'M/d/yyyy') : '—'}</td>
              <td className="font-bold">APPLICATION DATE:</td>
              <td>{formatDate(app.application_date, 'M/d/yyyy')}</td>
              <td className="font-bold">PERIOD TO:</td>
              <td className="text-center">{app.period_to ? formatDate(app.period_to, 'M/d/yyyy') : '—'}</td>
            </tr>
          </tbody>
        </table>

        <table className="fm mt-2 w-full">
          <thead>
            <tr>
              <th className="w-[6%]">A</th>
              <th className="w-[28%]">B</th>
              <th className="w-[11%]">C</th>
              <th className="w-[11%]">D</th>
              <th className="w-[11%]">E</th>
              <th className="w-[9%]">F</th>
              <th className="w-[11%]">G</th>
              <th className="w-[5%]"></th>
              <th className="w-[11%]">H</th>
              {hasRelease && <th className="w-[9%]"></th>}
              <th className="w-[10%]">I</th>
            </tr>
            <tr>
              <th>ITEM NO.</th>
              <th>DESCRIPTION OF WORK</th>
              <th>SCHEDULED VALUE</th>
              <th>FROM PREVIOUS APPLICATION (D+E)</th>
              <th>THIS PERIOD</th>
              <th>MATERIALS PRESENTLY STORED (NOT IN D OR E)</th>
              <th>TOTAL COMPLETED AND STORED TO DATE (D+E+F)</th>
              <th>% (G/C)</th>
              <th>BALANCE TO FINISH (C-G)</th>
              {hasRelease && <th>RETAINAGE RELEASED</th>}
              <th>RETAINAGE</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.sov_line_id}>
                <td>{r.item_no}</td>
                <td>{r.description}</td>
                <td className="text-right">{usd(r.scheduled_value)}</td>
                <td className="text-right">{usd(r.previous_completed)}</td>
                <td className="text-right">{usd(r.this_period)}</td>
                <td className="text-right">{usd(r.stored_materials)}</td>
                <td className="text-right">{usd(r.completed_and_stored)}</td>
                <td className="text-right">{(r.percent_complete * 100).toFixed(0)}%</td>
                <td className="text-right">{usd(r.balance_to_finish)}</td>
                {hasRelease && <td className="text-right">{usd(r.retainage_released)}</td>}
                <td className="text-right">{usd(r.retainage)}</td>
              </tr>
            ))}
            <tr className="font-bold">
              <td colSpan={2} className="text-center">GRAND TOTAL</td>
              <td className="text-right">{usd(rows.reduce((s, r) => s + r.scheduled_value, 0))}</td>
              <td className="text-right">{usd(rows.reduce((s, r) => s + r.previous_completed, 0))}</td>
              <td className="text-right">{usd(rows.reduce((s, r) => s + r.this_period, 0))}</td>
              <td className="text-right">{usd(rows.reduce((s, r) => s + r.stored_materials, 0))}</td>
              <td className="text-right">{usd(summary.total_completed_and_stored)}</td>
              <td className="text-right">
                {summary.contract_sum_to_date > 0
                  ? ((summary.total_completed_and_stored / summary.contract_sum_to_date) * 100).toFixed(0)
                  : 0}%
              </td>
              <td className="text-right">{usd(rows.reduce((s, r) => s + r.balance_to_finish, 0))}</td>
              {hasRelease && <td className="text-right">{usd(summary.retainage_released)}</td>}
              <td className="text-right">{usd(summary.total_retainage)}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CertRow({ n, label, value, bold, indent }: {
  n: string; label: string; value: number; bold?: boolean; indent?: boolean;
}) {
  return (
    <tr className={bold ? 'font-bold' : ''}>
      <td className="w-[4%] text-center">{n}</td>
      <td className={indent ? 'pl-4' : ''}>{label}</td>
      <td className="w-[22%] text-right">$ {usd(value)}</td>
    </tr>
  );
}
