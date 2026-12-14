'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { MoreHorizontal, Trash2, ExternalLink, Calculator, Archive, ArchiveRestore, Loader2 } from 'lucide-react';
import DeleteBidDialog from '@/components/bids/DeleteBidDialog';

export default function BidRowActions({
  bidId, projectName, archived = false,
}: { bidId: string; projectName: string; archived?: boolean }) {
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  async function toggleArchive() {
    setArchiving(true);
    try {
      await fetch(`/api/bids/${bidId}/archive`, { method: archived ? 'DELETE' : 'POST' });
      setMenuOpen(false);
      router.refresh();
    } finally {
      setArchiving(false);
    }
  }

  useEffect(() => {
    if (!menuOpen) return;
    function onDocClick(e: MouseEvent) {
      if (!wrapRef.current?.contains(e.target as Node)) setMenuOpen(false);
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [menuOpen]);

  return (
    <div className="relative" ref={wrapRef}>
      <button
        onClick={() => setMenuOpen(o => !o)}
        className="icon-btn"
        aria-label="More actions"
        style={{ width: 28, height: 28 }}
      >
        <MoreHorizontal size={14} />
      </button>

      {menuOpen && (
        <div
          className="absolute right-0 z-30 mt-1 w-[190px] overflow-hidden rounded-lg shadow-lg"
          style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
        >
          <Link
            href={`/bids/${bidId}`}
            className="flex items-center gap-2.5 px-3.5 py-2 text-[13px] transition-colors hover:bg-[var(--surface-2)]"
            style={{ color: 'var(--text-2)' }}
          >
            <ExternalLink size={13} /> Open project
          </Link>
          <Link
            href={`/estimates/new?bid=${bidId}`}
            className="flex items-center gap-2.5 px-3.5 py-2 text-[13px] transition-colors hover:bg-[var(--surface-2)]"
            style={{ color: 'var(--text-2)' }}
          >
            <Calculator size={13} /> New estimate
          </Link>
          <div style={{ borderTop: '1px solid var(--border)' }}>
            <button
              onClick={toggleArchive}
              disabled={archiving}
              className="flex w-full items-center gap-2.5 px-3.5 py-2 text-[13px] transition-colors hover:bg-[var(--surface-2)]"
              style={{ color: 'var(--text-2)' }}
            >
              {archiving
                ? <Loader2 size={13} className="animate-spin" />
                : archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
              {archived ? 'Restore project' : 'Archive project'}
            </button>
            <button
              onClick={() => { setMenuOpen(false); setConfirming(true); }}
              className="flex w-full items-center gap-2.5 px-3.5 py-2 text-[13px] transition-colors hover:bg-[var(--surface-2)]"
              style={{ color: 'var(--bad)' }}
            >
              <Trash2 size={13} /> Delete project
            </button>
          </div>
        </div>
      )}

      {confirming && (
        <DeleteBidDialog
          bidId={bidId}
          projectName={projectName}
          onClose={() => setConfirming(false)}
          onDeleted={() => { setConfirming(false); router.refresh(); }}
        />
      )}
    </div>
  );
}
