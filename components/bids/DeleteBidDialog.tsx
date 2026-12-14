'use client';

import { useEffect, useState } from 'react';
import { AlertTriangle, Loader2, X } from 'lucide-react';

interface DeleteBidDialogProps {
  bidId: string;
  projectName: string;
  onClose: () => void;
  /** Called after a successful delete — navigate or refresh from here. */
  onDeleted: () => void;
}

interface Impact {
  estimates: number;
  proposals: number;
  documents: number;
}

/**
 * Confirmation for deleting a project. Deleting a bid cascades to its estimates
 * and proposals, so the dialog states the real blast radius before you commit —
 * and makes clear that plans and specs are kept in the document library.
 */
export default function DeleteBidDialog({ bidId, projectName, onClose, onDeleted }: DeleteBidDialogProps) {
  const [impact, setImpact] = useState<Impact | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [bidRes, docsRes] = await Promise.all([
          fetch(`/api/bids/${bidId}`),
          fetch(`/api/documents?bid_id=${encodeURIComponent(bidId)}`),
        ]);
        const bid = bidRes.ok ? (await bidRes.json()).data : null;
        const docs = docsRes.ok ? (await docsRes.json()).documents : [];
        if (cancelled) return;
        setImpact({
          estimates: bid?.estimates?.length ?? 0,
          proposals: bid?.proposals?.length ?? 0,
          documents: docs?.length ?? 0,
        });
      } catch {
        if (!cancelled) setImpact({ estimates: 0, proposals: 0, documents: 0 });
      }
    })();
    return () => { cancelled = true; };
  }, [bidId]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape' && !deleting) onClose(); }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, deleting]);

  async function handleDelete() {
    setDeleting(true);
    setError('');
    try {
      const res = await fetch(`/api/bids/${bidId}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not delete this project');
      onDeleted();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not delete this project');
      setDeleting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center p-4"
      style={{ background: 'rgba(0,0,0,0.45)' }}
      onMouseDown={e => { if (e.target === e.currentTarget && !deleting) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Delete ${projectName}`}
        className="w-full max-w-[440px] rounded-lg shadow-xl"
        style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
      >
        <div className="flex items-start gap-3 p-5" style={{ borderBottom: '1px solid var(--border)' }}>
          <div
            className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full"
            style={{ background: 'var(--bad-soft)', color: 'var(--bad)' }}
          >
            <AlertTriangle size={15} />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold" style={{ color: 'var(--text)' }}>Delete this project?</h2>
            <p className="mt-0.5 truncate text-[13px]" style={{ color: 'var(--text-muted)' }}>{projectName}</p>
          </div>
          <button
            onClick={() => !deleting && onClose()}
            className="shrink-0 transition-opacity hover:opacity-70"
            style={{ color: 'var(--text-subtle)' }}
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        <div className="p-5">
          {impact === null ? (
            <div className="flex items-center gap-2 py-2 text-[13px]" style={{ color: 'var(--text-muted)' }}>
              <Loader2 size={13} className="animate-spin" /> Checking what this removes…
            </div>
          ) : (
            <>
              <p className="text-[13px]" style={{ color: 'var(--text-2)' }}>
                This permanently deletes the bid
                {impact.estimates + impact.proposals > 0 ? ' and everything built on it:' : '.'}
              </p>

              {impact.estimates + impact.proposals > 0 && (
                <ul className="mt-2 space-y-1 text-[13px]" style={{ color: 'var(--text-2)' }}>
                  {impact.estimates > 0 && (
                    <li className="flex items-center gap-2">
                      <span className="h-1 w-1 rounded-full" style={{ background: 'var(--bad)' }} />
                      {impact.estimates} estimate{impact.estimates === 1 ? '' : 's'}
                    </li>
                  )}
                  {impact.proposals > 0 && (
                    <li className="flex items-center gap-2">
                      <span className="h-1 w-1 rounded-full" style={{ background: 'var(--bad)' }} />
                      {impact.proposals} proposal{impact.proposals === 1 ? '' : 's'}
                    </li>
                  )}
                </ul>
              )}

              <div
                className="mt-3 rounded p-3 text-[12.5px]"
                style={{ background: 'var(--ok-soft)', color: 'var(--text-2)' }}
              >
                <span className="font-semibold" style={{ color: 'var(--ok)' }}>
                  {impact.documents > 0
                    ? `${impact.documents} document${impact.documents === 1 ? '' : 's'} kept.`
                    : 'Documents are kept.'}
                </span>{' '}
                Plans, specs and addenda stay in the{' '}
                <a href="/documents" className="underline">document library</a> and keep this project&apos;s
                name. Only deleting them there removes the files.
              </div>

              <p className="mt-3 text-[12px]" style={{ color: 'var(--text-subtle)' }}>
                This cannot be undone.
              </p>
            </>
          )}

          {error && (
            <div
              className="mt-3 rounded px-3 py-2 text-[12.5px]"
              style={{ background: 'var(--bad-soft)', color: 'var(--bad)' }}
            >
              {error}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 px-5 pb-5">
          <button onClick={onClose} disabled={deleting} className="btn btn-sm">Cancel</button>
          <button
            onClick={handleDelete}
            disabled={deleting || impact === null}
            className="btn btn-sm btn-danger flex items-center gap-1.5"
          >
            {deleting ? <Loader2 size={13} className="animate-spin" /> : null}
            {deleting ? 'Deleting…' : 'Delete Project'}
          </button>
        </div>
      </div>
    </div>
  );
}
