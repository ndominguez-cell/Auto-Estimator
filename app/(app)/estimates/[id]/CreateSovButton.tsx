'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { FileSignature, Loader2 } from 'lucide-react';

/**
 * Turns a locked budget into the contract's schedule of values. Only offered
 * once the estimate is locked — the SOV fixes the billing breakdown, so its
 * baseline must not still be moving.
 */
export default function CreateSovButton({
  estimateId, existingSovId,
}: { estimateId: string; existingSovId: string | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (existingSovId) {
    return (
      <a href={`/contracts/${existingSovId}`} className="btn btn-ghost btn-sm flex items-center gap-1.5">
        <FileSignature size={13} /> Schedule of Values
      </a>
    );
  }

  async function create() {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/sov', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ estimate_id: estimateId, group_by_trade: true }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.sov_id) { router.push(`/contracts/${data.sov_id}`); return; }
        throw new Error(data.error || 'Could not create the schedule of values');
      }
      router.push(`/contracts/${data.sov.id}`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not create the schedule of values');
      setBusy(false);
    }
  }

  return (
    <div className="relative">
      <button onClick={create} disabled={busy} className="btn btn-ghost btn-sm flex items-center gap-1.5"
        title="Create the contract's schedule of values from this locked budget">
        {busy ? <Loader2 size={13} className="animate-spin" /> : <FileSignature size={13} />}
        Create Schedule of Values
      </button>
      {error && (
        <div className="absolute right-0 top-full z-10 mt-1 w-64 rounded px-2 py-1 text-[11px]"
          style={{ background: 'var(--bad-soft)', color: 'var(--bad)' }}>
          {error}
        </div>
      )}
    </div>
  );
}
