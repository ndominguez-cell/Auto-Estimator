'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Upload, Loader2, FileText, Download, Trash2, Search, FolderOpen, AlertCircle,
} from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { formatDate } from '@/lib/utils';
import {
  DOCUMENT_TYPE_LABELS, FILEABLE_TYPES, formatFileSize,
  type DocumentRecord, type DocumentType,
} from '@/lib/documents';
import {
  checkUploadBatch, describeStorageError, formatBytes, limitsLabel, MAX_PROJECT_BYTES,
} from '@/lib/upload-limits.mjs';
import { discardUploads } from '@/lib/discard-uploads';

interface DocumentsPanelProps {
  /** Scope the panel to one bid (bid detail page). */
  bidId?: string | null;
  /** Scope the panel to one estimate (estimate detail page). */
  estimateId?: string | null;
  title?: string;
  /** Group by project and show search/filters — the full library view. */
  library?: boolean;
  emptyHint?: string;
}

const TYPE_STYLES: Record<string, { bg: string; color: string }> = {
  plans:    { bg: 'var(--navy-soft)',  color: 'var(--navy)' },
  specs:    { bg: 'var(--info-soft)',  color: 'var(--info)' },
  addendum: { bg: 'var(--warn-soft)',  color: 'var(--warn)' },
  proposal: { bg: 'var(--ok-soft)',    color: 'var(--ok)' },
  estimate: { bg: 'var(--surface-3)',  color: 'var(--text-2)' },
  other:    { bg: 'var(--surface-2)',  color: 'var(--text-muted)' },
};

export default function DocumentsPanel({
  bidId, estimateId, title = 'Documents', library = false, emptyHint,
}: DocumentsPanelProps) {
  const [docs, setDocs] = useState<DocumentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState('');
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<DocumentType | 'all'>('all');
  const [usedBytes, setUsedBytes] = useState<number | null>(null);
  const [orphans, setOrphans] = useState<{ count: number; bytes: number } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    // Scope to the narrowest thing given: an estimate lists what it was built
    // from, a bid lists the whole project. Uploads still attach to both.
    const params = new URLSearchParams();
    if (estimateId) params.set('estimate_id', estimateId);
    else if (bidId) params.set('bid_id', bidId);
    try {
      const res = await fetch(`/api/documents?${params}`);
      if (!res.ok) throw new Error('Could not load documents');
      const data = await res.json();
      setDocs(data.documents ?? []);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not load documents');
    } finally {
      setLoading(false);
    }
  }, [bidId, estimateId]);

  const loadUsage = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (bidId) params.set('bid_id', bidId);
      const res = await fetch(`/api/documents/usage?${params}`);
      if (!res.ok) return;
      const data = await res.json();
      setUsedBytes(typeof data.usedBytes === 'number' ? data.usedBytes : null);
    } catch {
      // A missing meter is not worth an error banner.
    }
  }, [bidId]);

  // Only the full library view offers reclaiming — it is a workspace-wide
  // sweep, not something to do from inside one bid.
  const loadOrphans = useCallback(async () => {
    if (!library) return;
    try {
      const res = await fetch('/api/documents/orphans');
      if (!res.ok) return;
      const data = await res.json();
      const count = Array.isArray(data.orphans) ? data.orphans.length : 0;
      setOrphans(count ? { count, bytes: Number(data.bytes) || 0 } : null);
    } catch {
      // Nothing to reclaim that we know of.
    }
  }, [library]);

  useEffect(() => { load(); loadUsage(); loadOrphans(); }, [load, loadUsage, loadOrphans]);

  async function reclaim() {
    if (!orphans) return;
    if (!confirm(
      `Permanently delete ${orphans.count} file(s) totalling ${formatBytes(orphans.bytes)}?\n\n` +
      'These are files left behind by uploads that did not finish. None of them appear in the ' +
      'document library, and anything uploaded in the last 24 hours is left alone.'
    )) return;

    const res = await fetch('/api/documents/orphans');
    if (!res.ok) { setError('Could not list the leftover files'); return; }
    const { orphans: list } = await res.json();

    const discard = await fetch('/api/documents/discard', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: (list ?? []).map((o: { path: string }) => o.path) }),
    });
    if (!discard.ok) { setError('Could not remove the leftover files'); return; }

    setOrphans(null);
    loadUsage();
  }

  async function handleFiles(incoming: File[]) {
    if (!incoming.length) return;

    // 100MB per file, 1,000MB per project. The presign route re-checks this
    // against what the project already holds — this only spares the user a
    // round trip on an obviously oversized selection.
    // With no bid, uploads share one folder that is not any single project —
    // the error copy has to match, or it points at a project that isn't there.
    const scope = bidId ? 'This project' : 'Your unfiled documents';
    const verdict = checkUploadBatch(incoming, usedBytes ?? 0, scope);
    if (!verdict.ok) {
      setError(verdict.message);
      if (fileRef.current) fileRef.current.value = '';
      return;
    }

    setError('');
    const supabase = createClient();

    for (let i = 0; i < incoming.length; i++) {
      const file = incoming[i];
      setUploading(`Uploading ${i + 1}/${incoming.length}: ${file.name}`);
      try {
        const presign = await fetch('/api/documents/presign', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: file.name, size: file.size, bidId }),
        });
        if (!presign.ok) throw new Error((await presign.json()).error || 'Could not start upload');
        const { path, token } = await presign.json();

        const { error: upErr } = await supabase.storage
          .from('documents')
          .uploadToSignedUrl(path, token, file, { contentType: file.type || 'application/octet-stream' });
        // Storage can still refuse a file the app accepted — the Supabase
        // project-wide ceiling sits above the bucket's.
        if (upErr) throw new Error(describeStorageError(upErr, file.name));

        const register = await fetch('/api/documents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            storage_path: path,
            name: file.name,
            bid_id: bidId ?? null,
            estimate_id: estimateId ?? null,
            file_size: file.size,
          }),
        });
        if (!register.ok) {
          // The file is in storage but has no row, so it would be invisible in
          // the library and still counted against the limit. Hand it back.
          await discardUploads([path]);
          throw new Error((await register.json()).error || 'Could not save document');
        }
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : 'Upload failed');
        break;
      }
    }

    setUploading('');
    if (fileRef.current) fileRef.current.value = '';
    load();
    loadUsage();
  }

  async function retype(id: string, type: DocumentType) {
    setDocs(prev => prev.map(d => (d.id === id ? { ...d, type } : d)));
    const res = await fetch(`/api/documents/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type }),
    });
    if (!res.ok) { setError('Could not re-file that document'); load(); }
  }

  async function remove(doc: DocumentRecord) {
    if (!confirm(`Permanently delete "${doc.name}"? The file will be removed from storage.`)) return;
    const res = await fetch(`/api/documents/${doc.id}`, { method: 'DELETE' });
    if (!res.ok) { setError('Could not delete that document'); return; }
    setDocs(prev => prev.filter(d => d.id !== doc.id));
    loadUsage();
  }

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return docs.filter(d => {
      if (typeFilter !== 'all' && d.type !== typeFilter) return false;
      if (!needle) return true;
      return (
        d.name.toLowerCase().includes(needle) ||
        (d.project_name ?? '').toLowerCase().includes(needle)
      );
    });
  }, [docs, query, typeFilter]);

  // Library view groups by project so a job's paperwork reads as one folder.
  const groups = useMemo(() => {
    if (!library) return [{ project: null as string | null, docs: visible }];
    const byProject = new Map<string, DocumentRecord[]>();
    for (const d of visible) {
      const key = d.project_name ?? 'Unfiled';
      if (!byProject.has(key)) byProject.set(key, []);
      byProject.get(key)!.push(d);
    }
    return Array.from(byProject.entries())
      .sort((a, b) => (a[0] === 'Unfiled' ? 1 : b[0] === 'Unfiled' ? -1 : a[0].localeCompare(b[0])))
      .map(([project, ds]) => ({ project, docs: ds }));
  }, [visible, library]);

  return (
    <div className="card overflow-hidden p-0">
      <div className="card-head flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <h2 className="card-title">{title}</h2>
          <span className="label-mono">{docs.length}</span>
          {usedBytes !== null && usedBytes > 0 && (
            <span
              className="text-[11px]"
              style={{ color: usedBytes / MAX_PROJECT_BYTES >= 0.8 ? 'var(--warn)' : 'var(--text-subtle)' }}
              title={`${limitsLabel()} — this project is using ${formatBytes(usedBytes)}`}
            >
              {formatBytes(usedBytes)} of {Math.round(MAX_PROJECT_BYTES / 1024 / 1024).toLocaleString('en-US')} MB
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => !uploading && fileRef.current?.click()}
            disabled={!!uploading}
            className="btn btn-sm flex items-center gap-1.5"
            title={uploading || limitsLabel()}
          >
            {uploading
              ? <><Loader2 size={12} className="animate-spin" /> Uploading…</>
              : <><Upload size={12} /> Upload</>}
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            className="hidden"
            onChange={e => handleFiles(Array.from(e.target.files ?? []))}
          />
        </div>
      </div>

      {orphans && (
        <div
          className="flex flex-wrap items-center gap-2 px-4 py-2.5 text-[12px]"
          style={{ borderBottom: '1px solid var(--border)', background: 'var(--warn-soft)', color: 'var(--warn)' }}
        >
          <AlertCircle size={13} />
          <span className="flex-1">
            {formatBytes(orphans.bytes)} in {orphans.count} file{orphans.count === 1 ? '' : 's'} left behind by
            uploads that did not finish. They are not in the library but still count against your storage.
          </span>
          <button type="button" onClick={reclaim} className="btn btn-sm">Reclaim</button>
        </div>
      )}

      {library && (
        <div className="flex flex-wrap items-center gap-2 px-4 py-3" style={{ borderBottom: '1px solid var(--border)' }}>
          <div
            className="flex flex-1 min-w-[180px] items-center gap-2 rounded px-2.5 py-1.5"
            style={{ background: 'var(--surface-2)' }}
          >
            <Search size={12} style={{ color: 'var(--text-subtle)' }} />
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search documents or projects…"
              className="flex-1 bg-transparent text-[12.5px] outline-none"
              style={{ color: 'var(--text)' }}
            />
          </div>
          <div className="flex gap-1">
            {(['all', ...FILEABLE_TYPES] as const).map(t => (
              <button
                key={t}
                onClick={() => setTypeFilter(t as DocumentType | 'all')}
                className="rounded px-2.5 py-1.5 text-[11.5px] font-medium transition-opacity hover:opacity-80"
                style={
                  typeFilter === t
                    ? { background: 'var(--primary)', color: 'var(--on-primary)' }
                    : { background: 'var(--surface-2)', color: 'var(--text-muted)' }
                }
              >
                {t === 'all' ? 'All' : DOCUMENT_TYPE_LABELS[t as DocumentType]}
              </button>
            ))}
          </div>
        </div>
      )}

      {uploading && (
        <p className="px-4 py-2 text-[12px]" style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border)' }}>
          {uploading}
        </p>
      )}

      {error && (
        <div
          className="mx-4 mt-3 flex items-start gap-2 rounded px-3 py-2 text-[12px]"
          style={{ background: 'var(--bad-soft)', color: 'var(--bad)' }}
        >
          <AlertCircle size={13} className="mt-0.5 shrink-0" />
          {error}
        </div>
      )}

      <div className="p-3.5">
        {loading ? (
          <div className="flex justify-center py-6">
            <Loader2 size={18} className="animate-spin" style={{ color: 'var(--text-subtle)' }} />
          </div>
        ) : visible.length === 0 ? (
          <div className="py-6 text-center">
            <FolderOpen size={22} className="mx-auto mb-2" style={{ color: 'var(--border-strong)' }} />
            <p className="text-[13px]" style={{ color: 'var(--text-muted)' }}>
              {docs.length === 0 ? (emptyHint ?? 'No documents yet') : 'Nothing matches that filter'}
            </p>
            {docs.length === 0 && (
              <p className="mt-1 text-[12px]" style={{ color: 'var(--text-subtle)' }}>
                Plans, specs and addenda uploaded here are kept even after an estimate is deleted.
              </p>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {groups.map(group => (
              <div key={group.project ?? 'all'}>
                {library && (
                  <p className="label-mono mb-1.5 px-1">
                    {group.project} · {group.docs.length}
                  </p>
                )}
                <div className="space-y-1.5">
                  {group.docs.map(doc => {
                    const style = TYPE_STYLES[doc.type] ?? TYPE_STYLES.other;
                    return (
                      <div
                        key={doc.id}
                        className="group flex items-center gap-3 rounded border p-2.5 transition-colors hover:border-[var(--border-strong)]"
                        style={{ borderColor: 'var(--border)' }}
                      >
                        <div
                          className="grid h-8 w-8 shrink-0 place-items-center rounded"
                          style={{ background: style.bg, color: style.color }}
                        >
                          <FileText size={14} />
                        </div>

                        <div className="min-w-0 flex-1">
                          <a
                            href={`/api/documents/${doc.id}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="block truncate text-[13px] font-medium hover:underline"
                            style={{ color: 'var(--text)' }}
                          >
                            {doc.name}
                          </a>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11.5px]" style={{ color: 'var(--text-subtle)' }}>
                            <span>{formatDate(doc.created_at, 'MMM d, yyyy')}</span>
                            <span>·</span>
                            <span>{formatFileSize(doc.file_size)}</span>
                            {!library && doc.project_name && (
                              <>
                                <span>·</span>
                                <span className="truncate">{doc.project_name}</span>
                              </>
                            )}
                            {!doc.bid_id && (
                              <>
                                <span>·</span>
                                <span style={{ color: 'var(--warn)' }}>bid removed</span>
                              </>
                            )}
                          </div>
                        </div>

                        <select
                          value={doc.type}
                          onChange={e => retype(doc.id, e.target.value as DocumentType)}
                          className="shrink-0 cursor-pointer rounded border-0 px-1.5 py-1 text-[11px] font-semibold outline-none"
                          style={{ background: style.bg, color: style.color }}
                          title="File this document under a type"
                        >
                          {FILEABLE_TYPES.map(t => (
                            <option key={t} value={t}>{DOCUMENT_TYPE_LABELS[t]}</option>
                          ))}
                        </select>

                        <a
                          href={`/api/documents/${doc.id}?download=1`}
                          className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100"
                          style={{ color: 'var(--text-muted)' }}
                          title="Download"
                        >
                          <Download size={14} />
                        </a>
                        <button
                          onClick={() => remove(doc)}
                          className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100"
                          style={{ color: 'var(--bad)' }}
                          title="Delete permanently"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
