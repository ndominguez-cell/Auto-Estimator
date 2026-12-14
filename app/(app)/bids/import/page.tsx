'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ClipboardPaste,
  Copy,
  Link2,
  Loader2,
  Save,
  Sparkles,
} from 'lucide-react';
import { TRADES, BID_STATUSES } from '@/lib/utils';
import {
  FieldInput,
  FieldLabel,
  FieldSelect,
  FieldTextarea,
  FormSection,
  TradeChips,
} from '@/components/bids/BidFormFields';

const SOURCES = ['Paste', 'Web', 'PlanHub', 'Procore', 'Novel', 'BuildingConnected', 'QuestCDN', 'Gmail', 'Direct', 'Other'];
const MAX_NOTE_EXCERPT = 1200;

interface Draft {
  project_name: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  gc_name: string | null;
  gc_email: string | null;
  gc_contact_name: string | null;
  gc_contact_phone: string | null;
  bid_due_date: string | null;
  bid_due_time: string | null;
  proposed_start_date: string | null;
  submit_to: string | null;
  scope: string | null;
  trades: string[];
  plans_link: string | null;
  source: string | null;
  notes: string | null;
  status: string;
}

interface DuplicateBid {
  id: string;
  project_name: string | null;
  gc_name: string | null;
  bid_due_date: string | null;
  status: string | null;
  reason: string;
}

interface ImportResponse {
  draft: Draft;
  is_bid: boolean;
  confidence: 'high' | 'medium' | 'low';
  warnings: string[];
  missing: string[];
  duplicates: DuplicateBid[];
  fetched: { url: string; title: string | null; chars: number } | null;
}

/** The review form — every field a string the inputs can bind to, plus trades. */
interface FormState {
  project_name: string;
  address: string;
  city: string;
  state: string;
  gc_name: string;
  gc_email: string;
  gc_contact_name: string;
  gc_contact_phone: string;
  bid_due_date: string;
  bid_due_time: string;
  proposed_start_date: string;
  submit_to: string;
  scope: string;
  plans_link: string;
  source: string;
  status: string;
  notes: string;
  trades: string[];
}

type TextField = Exclude<keyof FormState, 'trades'>;

function toForm(draft: Draft): FormState {
  return {
    project_name: draft.project_name ?? '',
    address: draft.address ?? '',
    city: draft.city ?? '',
    state: draft.state ?? 'TX',
    gc_name: draft.gc_name ?? '',
    gc_email: draft.gc_email ?? '',
    gc_contact_name: draft.gc_contact_name ?? '',
    gc_contact_phone: draft.gc_contact_phone ?? '',
    bid_due_date: draft.bid_due_date ?? '',
    bid_due_time: draft.bid_due_time ?? '',
    proposed_start_date: draft.proposed_start_date ?? '',
    submit_to: draft.submit_to ?? '',
    scope: draft.scope ?? '',
    plans_link: draft.plans_link ?? '',
    source: draft.source ?? 'Paste',
    status: draft.status ?? 'New',
    notes: draft.notes ?? '',
    trades: draft.trades ?? [],
  };
}

export default function ImportBidPage() {
  const router = useRouter();
  const [content, setContent] = useState('');
  const [phase, setPhase] = useState<'input' | 'extracting' | 'review' | 'saving'>('input');
  const [error, setError] = useState('');
  const [result, setResult] = useState<ImportResponse | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [keepSource, setKeepSource] = useState(true);

  const isUrlOnly = useMemo(() => /^https?:\/\/\S+$/i.test(content.trim()), [content]);
  const tradeOptions = useMemo(() => {
    const extra = (form?.trades ?? []).filter(t => !TRADES.includes(t as typeof TRADES[number]));
    return [...TRADES, ...extra];
  }, [form?.trades]);

  function set(field: TextField, value: string) {
    setForm(prev => (prev ? { ...prev, [field]: value } : prev));
  }

  function toggleTrade(trade: string) {
    setForm(prev => prev
      ? { ...prev, trades: prev.trades.includes(trade) ? prev.trades.filter(t => t !== trade) : [...prev.trades, trade] }
      : prev);
  }

  async function pasteFromClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) setContent(text);
    } catch {
      setError('Your browser blocked clipboard access — paste with Ctrl+V instead.');
    }
  }

  async function handleExtract() {
    const text = content.trim();
    if (!text) { setError('Paste an email, some page text, or a link first.'); return; }
    setPhase('extracting');
    setError('');
    try {
      const res = await fetch('/api/bids/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isUrlOnly ? { url: text } : { content: text }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not read that.');
      setResult(data as ImportResponse);
      setForm(toForm((data as ImportResponse).draft));
      setPhase('review');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not read that.');
      setPhase('input');
    }
  }

  async function handleCreate() {
    if (!form) return;
    if (!form.project_name.trim()) { setError('Project name is required.'); return; }
    setPhase('saving');
    setError('');

    let notes = form.notes.trim();
    if (keepSource) {
      const excerpt = (result?.fetched?.url ? `${result.fetched.url}\n\n` : '') + content.trim();
      const trimmed = excerpt.length > MAX_NOTE_EXCERPT ? `${excerpt.slice(0, MAX_NOTE_EXCERPT)}…` : excerpt;
      notes = `${notes ? `${notes}\n\n` : ''}--- Imported source ---\n${trimmed}`;
    }

    const payload: Record<string, unknown> = {
      project_name: form.project_name.trim(),
      address: form.address || null,
      city: form.city || null,
      state: form.state || null,
      gc_name: form.gc_name || null,
      gc_email: form.gc_email || null,
      gc_contact_name: form.gc_contact_name || null,
      gc_contact_phone: form.gc_contact_phone || null,
      bid_due_date: form.bid_due_date || null,
      bid_due_time: form.bid_due_time || null,
      proposed_start_date: form.proposed_start_date || null,
      submit_to: form.submit_to || null,
      scope: form.scope || null,
      plans_link: form.plans_link || null,
      source: form.source || 'Paste',
      status: form.status || 'New',
      notes: notes || null,
      trades: form.trades,
    };

    try {
      const res = await fetch('/api/bids', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to create bid');
      router.push(`/bids/${data.data.id}`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to create bid');
      setPhase('review');
    }
  }

  function startOver() {
    setResult(null);
    setForm(null);
    setError('');
    setPhase('input');
  }

  const busy = phase === 'extracting' || phase === 'saving';

  return (
    <div className="mx-auto w-full max-w-3xl px-7 pb-20 pt-6">
      <Link href="/bids" className="inline-flex items-center gap-1.5 text-[13px] mb-5 transition-colors" style={{ color: 'var(--text-muted)' }}>
        <ArrowLeft size={13} /> Bids
      </Link>
      <h1 className="text-[28px] font-medium leading-tight mb-1" style={{ color: 'var(--text)' }}>Import a Bid</h1>
      <p className="text-[13.5px] mb-6" style={{ color: 'var(--text-muted)' }}>
        Paste a bid invitation email, the text of a web page, or just a link. AI pulls out the project, GC, due date and
        scope — you review it before anything is saved.
      </p>

      {phase !== 'review' && phase !== 'saving' && (
        <div className="card p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="card-title">Paste it here</h2>
            <button
              type="button"
              onClick={pasteFromClipboard}
              className="btn btn-sm flex items-center gap-1.5"
              disabled={busy}
            >
              <Copy size={12} /> Paste from clipboard
            </button>
          </div>

          <FieldTextarea
            rows={14}
            autoFocus
            value={content}
            disabled={busy}
            onChange={e => setContent(e.target.value)}
            placeholder={'Paste the whole email — headers, body, links and all.\n\nOr paste a single link:\nhttps://www.sanantonio.gov/purchasing/bids/…\n\nOr paste the text off a plan-room page.'}
          />

          <div className="flex items-center justify-between gap-3">
            <div className="text-[12px] flex items-center gap-2" style={{ color: 'var(--text-subtle)' }}>
              {isUrlOnly
                ? <><Link2 size={12} /> That&apos;s a link — the page will be fetched and read.</>
                : <><ClipboardPaste size={12} /> {content.trim() ? `${content.trim().length.toLocaleString()} characters ready` : 'Emails, portal notifications, solicitation pages — all work.'}</>}
            </div>
            <div className="flex gap-2">
              {content && !busy && (
                <button type="button" onClick={() => setContent('')} className="btn btn-ghost btn-sm">Clear</button>
              )}
              <button
                type="button"
                onClick={handleExtract}
                disabled={busy || !content.trim()}
                className="btn btn-accent flex items-center gap-1.5 disabled:opacity-60"
              >
                {phase === 'extracting'
                  ? <><Loader2 size={14} className="animate-spin" /> {isUrlOnly ? 'Reading the page…' : 'Reading…'}</>
                  : <><Sparkles size={14} /> Extract bid info</>}
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div
          className="mt-4 text-[13px] rounded px-3 py-2"
          style={{ background: 'var(--bad-soft)', color: 'var(--bad)', border: '1px solid var(--bad-soft)' }}
        >
          {error}
        </div>
      )}

      {form && result && (
        <div className="space-y-5 mt-5">
          {/* What we found */}
          <div className="card p-5 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h2 className="card-title">Review what we found</h2>
              <ConfidencePill confidence={result.confidence} isBid={result.is_bid} />
            </div>

            {result.fetched && (
              <div className="text-[12.5px] flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
                <Link2 size={12} />
                <span className="truncate">Read {result.fetched.chars.toLocaleString()} characters from {result.fetched.url}</span>
              </div>
            )}

            {result.missing.length > 0 && (
              <div className="text-[13px]" style={{ color: 'var(--text-2)' }}>
                Not found in the source — fill these in if you have them:{' '}
                {result.missing.map(m => (
                  <span
                    key={m}
                    className="inline-block mr-1.5 mb-1 rounded px-2 py-0.5 text-[11.5px] font-semibold"
                    style={{ background: 'var(--surface-3)', color: 'var(--text-muted)' }}
                  >
                    {m}
                  </span>
                ))}
              </div>
            )}

            {result.warnings.map(w => (
              <div key={w} className="text-[13px] flex items-start gap-2" style={{ color: 'var(--warn, var(--orange))' }}>
                <AlertTriangle size={13} className="mt-0.5 shrink-0" /> <span>{w}</span>
              </div>
            ))}

            {result.duplicates.length > 0 && (
              <div
                className="rounded px-3 py-2.5 text-[13px] space-y-1"
                style={{ background: 'var(--bad-soft)', color: 'var(--bad)' }}
              >
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertTriangle size={13} /> You may already have this job
                </div>
                {result.duplicates.map(d => (
                  <div key={d.id}>
                    <Link href={`/bids/${d.id}`} className="underline" style={{ color: 'inherit' }}>
                      {d.id} — {d.project_name ?? 'Untitled'}
                    </Link>
                    <span style={{ opacity: 0.8 }}> ({d.reason}{d.status ? `, ${d.status}` : ''})</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Project */}
          <FormSection title="Project">
            <div className="col-span-2">
              <FieldLabel>Project Name *</FieldLabel>
              <FieldInput required value={form.project_name} onChange={e => set('project_name', e.target.value)} placeholder="e.g. Brake Masters McKinney" />
            </div>
            <div>
              <FieldLabel>Source</FieldLabel>
              <FieldSelect value={form.source} onChange={e => set('source', e.target.value)}>
                {Array.from(new Set([form.source, ...SOURCES])).filter(Boolean).map(s => <option key={s}>{s}</option>)}
              </FieldSelect>
            </div>
            <div>
              <FieldLabel>Status</FieldLabel>
              <FieldSelect value={form.status} onChange={e => set('status', e.target.value)}>
                {BID_STATUSES.map(s => <option key={s}>{s}</option>)}
              </FieldSelect>
            </div>
            <div>
              <FieldLabel>Address</FieldLabel>
              <FieldInput value={form.address} onChange={e => set('address', e.target.value)} placeholder="123 Main St" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <FieldLabel>City</FieldLabel>
                <FieldInput value={form.city} onChange={e => set('city', e.target.value)} placeholder="San Antonio" />
              </div>
              <div>
                <FieldLabel>State</FieldLabel>
                <FieldInput value={form.state} onChange={e => set('state', e.target.value)} placeholder="TX" />
              </div>
            </div>
            <div className="col-span-2">
              <FieldLabel>Scope of Work</FieldLabel>
              <FieldTextarea rows={3} value={form.scope} onChange={e => set('scope', e.target.value)} placeholder="Describe the work to be performed…" />
            </div>
            <div className="col-span-2">
              <FieldLabel>Plans Link</FieldLabel>
              <FieldInput type="url" value={form.plans_link} onChange={e => set('plans_link', e.target.value)} placeholder="https://…" />
            </div>
          </FormSection>

          {/* GC */}
          <FormSection title="General Contractor">
            <div>
              <FieldLabel>GC / Company Name</FieldLabel>
              <FieldInput value={form.gc_name} onChange={e => set('gc_name', e.target.value)} placeholder="ABC Construction" />
            </div>
            <div>
              <FieldLabel>GC Email</FieldLabel>
              <FieldInput type="email" value={form.gc_email} onChange={e => set('gc_email', e.target.value)} placeholder="estimating@abc.com" />
            </div>
            <div>
              <FieldLabel>Contact Name</FieldLabel>
              <FieldInput value={form.gc_contact_name} onChange={e => set('gc_contact_name', e.target.value)} placeholder="John Smith" />
            </div>
            <div>
              <FieldLabel>Contact Phone</FieldLabel>
              <FieldInput type="tel" value={form.gc_contact_phone} onChange={e => set('gc_contact_phone', e.target.value)} placeholder="210-555-0100" />
            </div>
            <div className="col-span-2">
              <FieldLabel>Submit To</FieldLabel>
              <FieldInput value={form.submit_to} onChange={e => set('submit_to', e.target.value)} placeholder="email or portal" />
            </div>
          </FormSection>

          {/* Dates */}
          <FormSection title="Dates" cols={3}>
            <div>
              <FieldLabel>Bid Due Date</FieldLabel>
              <FieldInput type="date" value={form.bid_due_date} onChange={e => set('bid_due_date', e.target.value)} />
            </div>
            <div>
              <FieldLabel>Due Time</FieldLabel>
              <FieldInput value={form.bid_due_time} onChange={e => set('bid_due_time', e.target.value)} placeholder="2:00 PM CT" />
            </div>
            <div>
              <FieldLabel>Proposed Start</FieldLabel>
              <FieldInput type="date" value={form.proposed_start_date} onChange={e => set('proposed_start_date', e.target.value)} />
            </div>
          </FormSection>

          {/* Trades */}
          <div className="card p-5">
            <h2 className="card-title mb-3">Trades</h2>
            <TradeChips trades={tradeOptions} selected={form.trades} onToggle={toggleTrade} />
          </div>

          {/* Notes */}
          <div className="card p-5 space-y-3">
            <div>
              <FieldLabel>Notes</FieldLabel>
              <FieldTextarea rows={3} value={form.notes} onChange={e => set('notes', e.target.value)} placeholder="Bid number, pre-bid meeting, bonding…" />
            </div>
            <label className="flex items-center gap-2 text-[13px] cursor-pointer" style={{ color: 'var(--text-2)' }}>
              <input type="checkbox" checked={keepSource} onChange={e => setKeepSource(e.target.checked)} />
              Keep a copy of what I pasted in the notes
            </label>
          </div>

          <div className="flex gap-3">
            <button
              type="button"
              onClick={handleCreate}
              disabled={phase === 'saving'}
              className="btn btn-primary flex items-center gap-1.5 disabled:opacity-60"
            >
              {phase === 'saving' ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
              {phase === 'saving' ? 'Creating…' : 'Create bid'}
            </button>
            <button type="button" onClick={startOver} className="btn btn-ghost" disabled={phase === 'saving'}>
              Start over
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function ConfidencePill({ confidence, isBid }: { confidence: 'high' | 'medium' | 'low'; isBid: boolean }) {
  const label = !isBid ? 'Not sure this is a bid' : `${confidence} confidence`;
  const good = isBid && confidence === 'high';
  return (
    <span
      className="inline-flex items-center gap-1 rounded px-2 py-0.5 font-mono text-[10.5px] font-bold uppercase tracking-wider"
      style={good
        ? { background: 'var(--ok-soft, var(--surface-3))', color: 'var(--ok)' }
        : { background: 'var(--surface-3)', color: 'var(--text-muted)' }}
    >
      {good ? <Check size={11} /> : <AlertTriangle size={11} />} {label}
    </span>
  );
}
