'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Archive, ArchiveRestore, Loader2 } from 'lucide-react';

export default function ArchiveBidButton({ bidId, archived }: { bidId: string; archived: boolean }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);

  async function toggle() {
    setPending(true);
    try {
      await fetch(`/api/bids/${bidId}/archive`, { method: archived ? 'DELETE' : 'POST' });
      router.refresh();
    } finally {
      setPending(false);
    }
  }

  return (
    <button onClick={toggle} disabled={pending} className="btn" title={archived ? 'Return to the working list' : 'Hide from the working list, keep everything'}>
      {pending
        ? <Loader2 size={14} className="animate-spin" />
        : archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
      {archived ? 'Restore' : 'Archive'}
    </button>
  );
}
