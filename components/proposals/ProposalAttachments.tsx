'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Paperclip, Plus, X } from 'lucide-react';
import { formatFileSize, DOCUMENT_TYPE_LABELS, ADMIN_TYPES, type DocumentRecord } from '@/lib/documents';

/**
 * Picks which documents ride along with a proposal email — GCs routinely ask
 * for the insurance certificate, bond and permit paperwork alongside the bid.
 * Files come from the project's document library, so nothing is re-uploaded.
 */
export default function ProposalAttachments({
  proposalId, bidId, disabled = false,
}: { proposalId: string; bidId: string | null; disabled?: boolean }) {
  const [attached, setAttached] = useState<DocumentRecord[]>([]);
  const [available, setAvailable] = useState<DocumentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const [attachedRes, allRes] = await Promise.all([
        fetch(`/api/documents?proposal_id=${encodeURIComponent(proposalId)}`),
        fetch(`/api/documents${bidId ? `?bid_id=${encodeURIComponent(bidId)}` : ''}`),
      ]);
      const attachedDocs: DocumentRecord[] = attachedRes.ok ? (await attachedRes.json()).documents : [];
      const allDocs: DocumentRecord[] = allRes.ok ? (await allRes.json()).documents : [];
      setAttached(attachedDocs);
      setAvailable(allDocs);
    } catch {
      setError('Could not load documents');
    } finally {
      setLoading(false);
    }
  }, [proposalId, bidId]);

  useEffect(() => { load(); }, [load]);

  async function setAttachment(doc: DocumentRecord, attach: boolean) {
    setPending(doc.id);
    setError('');
    try {
      const res = await fetch(`/api/documents/${doc.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proposal_id: attach ? proposalId : null }),
      });
      if (!res.ok) throw new Error((await res.json()).error || 'Could not update attachment');
      await load();
      setPicking(false);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not update attachment');
    } finally {
      setPending(null);
    }
  }

  // Admin paperwork first — that is what a GC is usually asking for.
  const attachable = useMemo(() => {
    const attachedIds = new Set(attached.map(d => d.id));
    return available
      .filter(d => !attachedIds.has(d.id))
      .sort((a, b) => {
        const rank = (d: DocumentRecord) => (ADMIN_TYPES.includes(d.type) ? 0 : 1);
        return rank(a) - rank(b) || a.name.localeCompare(b.name);
      });
  }, [available, attached]);

  return (
    <div className="card overflow-hidden p-0">
      <div className="card-head">
        <div className="flex items-center gap-2">
          <Paperclip size={13} style={{ color: 'var(--text-muted)' }} />
          <h2 className="card-title">Attachments</h2>
          <span className="label-mono">{attached.length}</span>
        </div>
        {!disabled && (
          <button onClick={() => setPicking(p => !p)} className="btn btn-sm flex items-center gap-1.5">
            <Plus size={12} /> Attach
          </button>
        )}
      </div>

      <div className="p-3.5">
        {loading ? (
          <div className="flex justify-center py-4">
            <Loader2 size={16} className="animate-spin" style={{ color: 'var(--text-subtle)' }} />
          </div>
        ) : (
          <>
            {attached.length === 0 ? (
              <p className="py-2 text-[12.5px]" style={{ color: 'var(--text-subtle)' }}>
                Nothing attached. Insurance certificates, bonds and permits added here are sent with
                the proposal email.
              </p>
            ) : (
              <div className="space-y-1.5">
                {attached.map(doc => (
                  <div
                    key={doc.id}
                    className="flex items-center gap-2.5 rounded border p-2"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <span
                      className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold"
                      style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}
                    >
                      {DOCUMENT_TYPE_LABELS[doc.type]}
                    </span>
                    <a
                      href={`/api/documents/${doc.id}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="min-w-0 flex-1 truncate text-[12.5px] hover:underline"
                      style={{ color: 'var(--text)' }}
                    >
                      {doc.name}
                    </a>
                    <span className="shrink-0 text-[11px]" style={{ color: 'var(--text-subtle)' }}>
                      {formatFileSize(doc.file_size)}
                    </span>
                    {!disabled && (
                      <button
                        onClick={() => setAttachment(doc, false)}
                        disabled={pending === doc.id}
                        title="Remove attachment"
                        style={{ color: 'var(--text-subtle)' }}
                      >
                        {pending === doc.id ? <Loader2 size={12} className="animate-spin" /> : <X size={13} />}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {picking && !disabled && (
              <div className="mt-3 rounded border p-2" style={{ borderColor: 'var(--border)' }}>
                <p className="label-mono mb-1.5 px-1">Add from the document library</p>
                {attachable.length === 0 ? (
                  <p className="px-1 py-2 text-[12px]" style={{ color: 'var(--text-subtle)' }}>
                    Nothing left to attach — upload it in the Documents library first.
                  </p>
                ) : (
                  <div className="max-h-[220px] space-y-1 overflow-y-auto">
                    {attachable.map(doc => (
                      <button
                        key={doc.id}
                        onClick={() => setAttachment(doc, true)}
                        disabled={pending === doc.id}
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[12.5px] transition-colors hover:bg-[var(--surface-2)]"
                        style={{ color: 'var(--text-2)' }}
                      >
                        <span
                          className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold"
                          style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}
                        >
                          {DOCUMENT_TYPE_LABELS[doc.type]}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{doc.name}</span>
                        {pending === doc.id && <Loader2 size={12} className="animate-spin" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {error && (
              <p className="mt-2 text-[12px]" style={{ color: 'var(--bad)' }}>{error}</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
