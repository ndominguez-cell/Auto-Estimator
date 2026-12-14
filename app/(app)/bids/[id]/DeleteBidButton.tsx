'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Trash2 } from 'lucide-react';
import DeleteBidDialog from '@/components/bids/DeleteBidDialog';

export default function DeleteBidButton({ bidId, projectName }: { bidId: string; projectName: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="btn"
        title="Delete this project"
        style={{ color: 'var(--bad)' }}
      >
        <Trash2 size={14} /> Delete
      </button>

      {open && (
        <DeleteBidDialog
          bidId={bidId}
          projectName={projectName}
          onClose={() => setOpen(false)}
          onDeleted={() => {
            router.push('/bids');
            router.refresh();
          }}
        />
      )}
    </>
  );
}
