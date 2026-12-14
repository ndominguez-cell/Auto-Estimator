import Link from 'next/link';
import { notFound } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { ArrowLeft } from 'lucide-react';
import ContractClient from './ContractClient';

export const revalidate = 0;

export default async function ContractPage(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const supabase = await createClient();
  const { data } = await supabase
    .from('schedule_of_values')
    .select('id, name, contract_for, contract_number, bid_id, estimate_id, bids(project_name, gc_name)')
    .eq('id', params.id)
    .maybeSingle();

  if (!data) notFound();
  const sov = data as unknown as {
    id: string; name: string; contract_for: string | null; contract_number: string | null;
    bid_id: string | null; estimate_id: string | null;
    bids: { project_name: string; gc_name: string | null } | null;
  };

  return (
    <div className="mx-auto w-full max-w-[1100px] px-7 pb-20 pt-6">
      <Link href="/contracts" className="mb-5 inline-flex items-center gap-1.5 text-[13px]" style={{ color: 'var(--text-muted)' }}>
        <ArrowLeft size={13} /> Contracts
      </Link>

      <div className="mb-5">
        <h1 className="text-[22px] font-semibold leading-tight" style={{ color: 'var(--text)' }}>
          {sov.bids?.project_name ?? sov.name}
        </h1>
        <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[13px]" style={{ color: 'var(--text-muted)' }}>
          {sov.bids?.gc_name && <span>{sov.bids.gc_name}</span>}
          {sov.contract_for && <span>{sov.contract_for}</span>}
          {sov.contract_number && <span className="mono text-[12px]">Contract {sov.contract_number}</span>}
          {sov.bid_id && (
            <Link href={`/bids/${sov.bid_id}`} className="font-medium" style={{ color: 'var(--orange)' }}>
              View project
            </Link>
          )}
          {sov.estimate_id && (
            <Link href={`/estimates/${sov.estimate_id}`} className="font-medium" style={{ color: 'var(--orange)' }}>
              View budget
            </Link>
          )}
        </div>
      </div>

      <ContractClient sovId={params.id} />
    </div>
  );
}
