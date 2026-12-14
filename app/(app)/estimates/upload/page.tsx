'use client';

import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { AlertTriangle, ArrowLeft, Check, ClipboardPaste, Copy, Download, FileUp, Loader2, Save } from 'lucide-react';

interface Field {
  key: string;
  label: string;
  required: boolean;
}

interface PreviewError {
  row: number | null;
  message: string;
}

interface LineItem {
  trade: string;
  description: string;
  qty: number;
  unit: string;
  unit_price: number;
  total: number;
  basis?: string;
}

interface Draft {
  project_name: string;
  name: string;
  markup_pct: number;
  margin_pct: number;
  notes: string | null;
  ai_summary: string;
  trades: string[];
  line_items: LineItem[];
  totals: {
    subtotal: number;
    markupAmount: number;
    marginAmount: number;
    grandTotal: number;
  };
  project: {
    gc_name: string;
    city: string;
    state: string;
    address: string;
    bid_due_date: string | null;
    scope: string;
  };
}

interface Preview {
  kind: string;
  format: string;
  needs_mapping: boolean;
  headers: string[];
  suggested_mapping: Record<string, string | null>;
  mapping: Record<string, string | null>;
  fields: Field[];
  errors: PreviewError[];
  warnings: string[];
  can_save: boolean;
  draft: Draft | null;
  error?: string;
}

interface BidOption {
  id: string;
  project_name: string;
}

const FIELD_FALLBACK: Field[] = [
  { key: 'trade', label: 'Trade', required: false },
  { key: 'description', label: 'Description', required: true },
  { key: 'qty', label: 'Qty', required: false },
  { key: 'unit', label: 'Unit', required: false },
  { key: 'unit_price', label: 'Unit Price', required: false },
  { key: 'total', label: 'Total', required: false },
  { key: 'basis', label: 'Basis', required: false },
];

function money(value: number) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value || 0);
}

function UploadProjectForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const presetBid = searchParams.get('bid') ?? '';
  const fileRef = useRef<HTMLInputElement>(null);
  const saveKey = useRef('');

  const [mode, setMode] = useState<'file' | 'paste'>('file');
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState('');
  const [useAi, setUseAi] = useState(true);
  const [mapping, setMapping] = useState<Record<string, string | null>>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [bids, setBids] = useState<BidOption[]>([]);
  const [destination, setDestination] = useState<'existing' | 'new'>(presetBid ? 'existing' : 'new');
  const [bidId, setBidId] = useState(presetBid);
  const [projectName, setProjectName] = useState('');

  useEffect(() => {
    let cancelled = false;
    fetch('/api/bids')
      .then(res => res.json())
      .then(body => {
        if (cancelled) return;
        const rows = Array.isArray(body?.data) ? body.data : [];
        setBids(rows.map((bid: BidOption) => ({ id: bid.id, project_name: bid.project_name })));
        if (presetBid) setDestination('existing');
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [presetBid]);

  useEffect(() => {
    if (preview?.draft?.project_name && !projectName) setProjectName(preview.draft.project_name);
  }, [preview, projectName]);

  const draftIdentity = useMemo(() => JSON.stringify({
    draft: preview?.draft ?? null,
    destination,
    bidId,
    projectName,
  }), [preview, destination, bidId, projectName]);

  useEffect(() => {
    saveKey.current = crypto.randomUUID();
  }, [draftIdentity]);

  async function copyPrompt() {
    const res = await fetch('/api/estimates/upload/template?kind=prompt');
    const prompt = await res.text();
    await navigator.clipboard.writeText(prompt);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  async function runPreview(nextMapping?: Record<string, string | null>) {
    setError('');
    setLoading(true);
    try {
      const applied = nextMapping ?? mapping;
      let res: Response;
      if (mode === 'file') {
        if (!file) {
          setError('Choose a CSV, XLSX, JSON, or PDF file.');
          setLoading(false);
          return;
        }
        const form = new FormData();
        form.set('file', file);
        form.set('mapping', JSON.stringify(applied));
        form.set('use_ai', useAi ? 'true' : 'false');
        res = await fetch('/api/estimates/upload/preview', { method: 'POST', body: form });
      } else {
        res = await fetch('/api/estimates/upload/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, mapping: applied, use_ai: useAi, filename: 'pasted.txt' }),
        });
      }
      const body = await res.json();
      if (!res.ok) {
        setPreview(null);
        setError(body.error || 'Could not read the upload');
        return;
      }
      setPreview(body as Preview);
      if (body.mapping) setMapping(body.mapping);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read the upload');
    } finally {
      setLoading(false);
    }
  }

  async function save() {
    if (!preview?.draft || !preview.can_save) return;
    setSaving(true);
    setError('');
    try {
      const res = await fetch('/api/estimates/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotency_key: saveKey.current,
          bid_id: destination === 'existing' ? bidId : null,
          create_project: destination === 'new',
          project: destination === 'new' ? {
            project_name: projectName || preview.draft.project_name,
            gc_name: preview.draft.project.gc_name,
            city: preview.draft.project.city,
            state: preview.draft.project.state,
            address: preview.draft.project.address,
            bid_due_date: preview.draft.project.bid_due_date,
            scope: preview.draft.project.scope,
          } : undefined,
          draft: preview.draft,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        setError(body.error || 'Could not save the estimate');
        if (res.status === 409) saveKey.current = crypto.randomUUID();
        return;
      }
      router.push(`/estimates/${body.estimate_id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the estimate');
    } finally {
      setSaving(false);
    }
  }

  const fields = preview?.fields?.length ? preview.fields : FIELD_FALLBACK;
  const lines = preview?.draft?.line_items ?? [];
  const shown = lines.slice(0, 100);

  return (
    <div className="mx-auto w-full max-w-5xl px-7 pb-20 pt-6">
      <Link href={presetBid ? `/bids/${presetBid}` : '/bids'} className="inline-flex items-center gap-1.5 text-[13px] mb-5" style={{ color: 'var(--text-muted)' }}>
        <ArrowLeft size={14} /> {presetBid ? 'Back to project' : 'Back to bids'}
      </Link>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[28px] font-medium leading-tight" style={{ color: 'var(--text)' }}>Upload Project</h1>
          <p className="mt-1.5 max-w-2xl text-[13.5px]" style={{ color: 'var(--text-muted)' }}>
            Bring in a takeoff or estimate from ChatGPT, Grok, Claude, or another estimating system.
            CSV, XLSX, and JSON save with no AI call. Pasted chat text and PDFs can be read by Nous Portal or Google Gemini.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a href="/api/estimates/upload/template" className="btn btn-sm">
            <Download size={14} /> CSV template
          </a>
          <button type="button" className="btn btn-sm" onClick={copyPrompt}>
            {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? 'Prompt copied' : 'Copy prompt'}
          </button>
        </div>
      </div>

      <div className="card mb-4">
        <div className="card-head">
          <div className="card-title">Estimate file</div>
          <div className="flex gap-1">
            <button type="button" className="btn btn-sm" onClick={() => setMode('file')} style={{ color: mode === 'file' ? 'var(--text)' : 'var(--text-muted)' }}>
              <FileUp size={13} /> File
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setMode('paste')} style={{ color: mode === 'paste' ? 'var(--text)' : 'var(--text-muted)' }}>
              <ClipboardPaste size={13} /> Paste
            </button>
          </div>
        </div>
        <div className="space-y-4 p-[18px]">
          {mode === 'file' ? (
            <div>
              <input
                ref={fileRef}
                type="file"
                accept=".csv,.tsv,.xlsx,.xlsm,.json,.pdf,.txt,text/csv,application/json,application/pdf"
                className="block w-full text-[13px]"
                style={{ color: 'var(--text)' }}
                onChange={event => {
                  setFile(event.target.files?.[0] ?? null);
                  setPreview(null);
                }}
              />
              <p className="mt-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                {file ? file.name : 'CSV and XLSX use the template columns. A different header can be mapped on the next step. PDF is optional and uses Gemini when the file has no text layer.'}
              </p>
            </div>
          ) : (
            <textarea
              value={text}
              onChange={event => { setText(event.target.value); setPreview(null); }}
              rows={10}
              placeholder="Paste a CSV or JSON block from the prompt, or the assistant's estimate text."
              className="w-full rounded border px-3 py-2 text-[13px] outline-none"
              style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
            />
          )}
          <label className="flex items-center gap-2 text-[13px]" style={{ color: 'var(--text-2)' }}>
            <input type="checkbox" checked={useAi} onChange={event => setUseAi(event.target.checked)} />
            Parse pasted text and PDFs with Nous or Gemini when they are not already a table
          </label>
          <button type="button" className="btn btn-accent" onClick={() => runPreview()} disabled={loading}>
            {loading ? <Loader2 size={14} className="animate-spin" /> : <FileUp size={14} />} Preview
          </button>
        </div>
      </div>

      {preview?.needs_mapping && (
        <div className="card mb-4">
          <div className="card-head"><div className="card-title">Match columns</div></div>
          <div className="grid gap-3 p-[18px] sm:grid-cols-2">
            {fields.map(field => (
              <label key={field.key} className="text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
                <span className="mb-1 block">{field.label}{field.required ? ' (required)' : ''}</span>
                <select
                  value={mapping[field.key] ?? ''}
                  onChange={event => setMapping(prev => ({ ...prev, [field.key]: event.target.value || null }))}
                  className="w-full rounded border px-2 py-1.5 text-[13px]"
                  style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
                >
                  <option value="">Not in this file</option>
                  {preview.headers.map(header => (
                    <option key={header} value={header}>{header}</option>
                  ))}
                </select>
              </label>
            ))}
            <div className="sm:col-span-2">
              <button type="button" className="btn btn-sm" onClick={() => runPreview(mapping)} disabled={loading}>
                Apply mapping
              </button>
            </div>
          </div>
        </div>
      )}

      {(error || (preview?.errors?.length ?? 0) > 0) && (
        <div className="mb-4 rounded px-4 py-3 text-[13px]" style={{ background: 'var(--bad-soft)', color: 'var(--bad)' }}>
          {error && <p>{error}</p>}
          {preview?.errors?.map((item, index) => (
            <p key={`${item.row}-${index}`}>{item.row ? `Row ${item.row}: ` : ''}{item.message}</p>
          ))}
        </div>
      )}

      {(preview?.warnings?.length ?? 0) > 0 && (
        <div className="mb-4 rounded px-4 py-3 text-[13px]" style={{ background: 'var(--warn-soft)', color: 'var(--warn)' }}>
          {preview!.warnings.map(warning => (
            <p key={warning} className="flex items-start gap-2"><AlertTriangle size={14} className="mt-0.5 shrink-0" />{warning}</p>
          ))}
        </div>
      )}

      {preview?.draft && (
        <div className="card mb-4">
          <div className="card-head">
            <div className="card-title">{preview.draft.name}</div>
            <span className="label-mono">{preview.draft.line_items.length} lines · {money(preview.draft.totals.grandTotal)}</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr>
                  {['Trade', 'Description', 'Qty', 'Unit', 'Unit Price', 'Total'].map(label => (
                    <th key={label} className="px-3 py-2 text-left font-medium" style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border)' }}>{label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((line, index) => (
                  <tr key={`${line.description}-${index}`}>
                    <td className="px-3 py-2" style={{ color: 'var(--text)' }}>{line.trade}</td>
                    <td className="px-3 py-2" style={{ color: 'var(--text)' }}>{line.description}</td>
                    <td className="px-3 py-2 mono" style={{ color: 'var(--text)' }}>{line.qty}</td>
                    <td className="px-3 py-2" style={{ color: 'var(--text)' }}>{line.unit}</td>
                    <td className="px-3 py-2 mono" style={{ color: 'var(--text)' }}>{money(line.unit_price)}</td>
                    <td className="px-3 py-2 mono" style={{ color: 'var(--text)' }}>{money(line.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {lines.length > shown.length && (
            <p className="px-[18px] py-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>
              Showing {shown.length} of {lines.length} lines. All of them are saved.
            </p>
          )}
          <div className="space-y-1 px-[18px] py-3 text-[13px]" style={{ color: 'var(--text-2)', borderTop: '1px solid var(--border)' }}>
            <p>Subtotal {money(preview.draft.totals.subtotal)}</p>
            <p>Markup {preview.draft.markup_pct}% · {money(preview.draft.totals.markupAmount)}</p>
            <p>Margin {preview.draft.margin_pct}% · {money(preview.draft.totals.marginAmount)}</p>
            <p className="font-medium" style={{ color: 'var(--text)' }}>Grand total {money(preview.draft.totals.grandTotal)}</p>
          </div>
        </div>
      )}

      {preview?.draft && (
        <div className="card">
          <div className="card-head"><div className="card-title">Where to attach it</div></div>
          <div className="space-y-4 p-[18px]">
            <label className="flex items-center gap-2 text-[13px]" style={{ color: 'var(--text)' }}>
              <input type="radio" checked={destination === 'existing'} onChange={() => setDestination('existing')} />
              Existing bid
            </label>
            {destination === 'existing' && (
              <select
                value={bidId}
                onChange={event => setBidId(event.target.value)}
                className="w-full rounded border px-2 py-2 text-[13px]"
                style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
              >
                <option value="">Select a bid</option>
                {bids.map(bid => (
                  <option key={bid.id} value={bid.id}>{bid.id} — {bid.project_name}</option>
                ))}
              </select>
            )}
            <label className="flex items-center gap-2 text-[13px]" style={{ color: 'var(--text)' }}>
              <input type="radio" checked={destination === 'new'} onChange={() => setDestination('new')} />
              New project
            </label>
            {destination === 'new' && (
              <input
                value={projectName}
                onChange={event => setProjectName(event.target.value)}
                placeholder="Project name"
                className="w-full rounded border px-3 py-2 text-[13px] outline-none"
                style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
              />
            )}
            <button
              type="button"
              className="btn btn-accent"
              disabled={saving || !preview.can_save || (destination === 'existing' && !bidId) || (destination === 'new' && !projectName.trim() && !preview.draft.project_name)}
              onClick={save}
            >
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save estimate
            </button>
            {!preview.can_save && (
              <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                Fix the validation errors above before saving. The estimate stays a Draft and can feed a proposal after it is saved.
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default function UploadProjectPage() {
  return (
    <Suspense fallback={<div className="px-7 py-10 text-[13px]" style={{ color: 'var(--text-muted)' }}>Loading upload…</div>}>
      <UploadProjectForm />
    </Suspense>
  );
}
