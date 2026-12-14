import Link from 'next/link';
import { createClient } from '@/lib/supabase/server';
import { formatCurrency, formatDate } from '@/lib/utils';
import { FileSignature, Plus } from 'lucide-react';

export const revalidate = 0;

const STATUS_STYLES: Record<string, { bg: string; color: string }> = {
  Draft:    { bg: 'var(--surface-2)', color: 'var(--text-muted)' },
  Executed: { bg: 'var(--ok-soft)',   color: 'var(--ok)' },
  Closed:   { bg: 'var(--surface-2)', color: 'var(--text-subtle)' },
};

export default async function ContractsPage() {
  const supabase = await createClient();
  const { data } = await supabase
    .from('schedule_of_values')
    .select('*, bids(project_name, gc_name), pay_applications(id, application_no, status)')
    .order('created_at', { ascending: false });

  const schedules = (data ?? []) as Array<{
    id: string; name: string; status: string; original_contract_sum: number;
    retainage_pct: number; contract_for: string | null; created_at: string;
    bids: { project_name: string; gc_name: string | null } | null;
    pay_applications: Array<{ id: string; application_no: number; status: string }>;
  }>;

  return (
    <div className="mx-auto w-full max-w-[1100px] px-7 pb-20 pt-6">
      <h1 className="text-[28px] font-medium leading-tight mb-2" style={{ color: 'var(--text)' }}>
        Contracts &amp; Billing
      </h1>
      <p className="text-[13.5px] mb-6" style={{ color: 'var(--text-muted)' }}>
        Each accepted estimate locks in as a budget and becomes a schedule of values. Pay applications
        bill against it and print on the subcontractor&apos;s application and certificate for payment.
      </p>

      {schedules.length === 0 ? (
        <div className="card px-6 py-14 text-center">
          <FileSignature size={24} className="mx-auto mb-3" style={{ color: 'var(--border-strong)' }} />
          <p className="text-[14px] font-medium" style={{ color: 'var(--text-muted)' }}>
            No schedules of values yet
          </p>
          <p className="mt-1 text-[12.5px]" style={{ color: 'var(--text-subtle)' }}>
            Lock an estimate as the approved budget, then create its schedule of values from the
            estimate page.
          </p>
          <Link href="/estimates" className="btn btn-primary btn-sm mt-4 inline-flex items-center gap-1.5">
            <Plus size={13} /> Go to Estimates
          </Link>
        </div>
      ) : (
        <div className="space-y-2">
          {schedules.map(sov => {
            const style = STATUS_STYLES[sov.status] ?? STATUS_STYLES.Draft;
            const apps = sov.pay_applications ?? [];
            const latest = apps.reduce<number>((max, a) => Math.max(max, a.application_no), 0);
            return (
              <Link
                key={sov.id}
                href={`/contracts/${sov.id}`}
                className="card flex items-center gap-4 p-4 transition-colors hover:border-[var(--border-strong)]"
              >
                <div
                  className="grid h-9 w-9 shrink-0 place-items-center rounded"
                  style={{ background: 'var(--navy-soft)', color: 'var(--navy)' }}
                >
                  <FileSignature size={15} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-medium" style={{ color: 'var(--text)' }}>
                    {sov.bids?.project_name ?? sov.name}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    {sov.bids?.gc_name && <span>{sov.bids.gc_name}</span>}
                    {sov.contract_for && <><span>·</span><span>{sov.contract_for}</span></>}
                    <span>·</span>
                    <span>{apps.length} {apps.length === 1 ? 'application' : 'applications'}</span>
                    {latest > 0 && <><span>·</span><span>latest #{latest}</span></>}
                    <span>·</span>
                    <span>{formatDate(sov.created_at, 'MMM d, yyyy')}</span>
                  </div>
                </div>
                <div className="shrink-0 text-right">
                  <div className="mono text-[13.5px] font-semibold" style={{ color: 'var(--navy)' }}>
                    {formatCurrency(Number(sov.original_contract_sum))}
                  </div>
                  <span
                    className="mt-1 inline-block rounded px-2 py-0.5 text-[11px] font-semibold"
                    style={{ background: style.bg, color: style.color }}
                  >
                    {sov.status}
                  </span>
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
