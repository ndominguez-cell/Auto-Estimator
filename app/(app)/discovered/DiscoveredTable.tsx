'use client';

import { useMemo, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { RefreshCw, ExternalLink, Check, X, AlertTriangle } from 'lucide-react';
import type { DiscoveredProject } from '@/lib/types';

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'urgent', label: 'Urgent' },
  { key: 'action', label: 'Actionable 60+' },
  { key: 'prime', label: 'Prime' },
  { key: 'verify', label: 'Needs verification' },
] as const;

function daysLeft(date: string | null): number | null {
  if (!date) return null;
  const d = new Date(`${date}T00:00:00`);
  const today = new Date(new Date().toDateString());
  return Math.round((d.getTime() - today.getTime()) / 86_400_000);
}

function scoreColor(n: number | null) {
  if (n === null) return { color: 'var(--text-muted)' };
  if (n >= 80) return { color: 'var(--bad)', background: 'var(--bad-soft)' };
  if (n >= 60) return { color: 'var(--ok)', background: 'var(--ok-soft)' };
  return { color: 'var(--text-muted)', background: 'transparent' };
}

export default function DiscoveredTable({
  projects,
  lastRun,
}: {
  projects: DiscoveredProject[];
  lastRun: { id: string; finished_at: string | null; blocked_sources: unknown } | null;
}) {
  const router = useRouter();
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['key']>('all');
  const [busy, setBusy] = useState<string | null>(null);
  const [runMsg, setRunMsg] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const rows = useMemo(() => projects.filter((p) => {
    if (filter === 'urgent') return p.urgent;
    if (filter === 'action') return (p.fit_score ?? 0) >= 60;
    if (filter === 'prime') return p.role === 'prime';
    if (filter === 'verify') return p.needs_verification;
    return true;
  }), [projects, filter]);

  async function runSweep() {
    setRunMsg('Sweeping…');
    const res = await fetch('/api/vacuum/run', { method: 'POST' });
    const json = await res.json();
    if (!res.ok) {
      const detail = typeof json.error === 'string' ? json.error : '';
      setProblem(detail.length > 0 && detail.length < 180 ? detail : 'The search did not finish. Try again in a minute.');
      setRunMsg(null);
      return;
    }
    setProblem(null);
    const d = json.data;
    setRunMsg(
      `${d.inserted} new invitation${d.inserted === 1 ? '' : 's'} · ${d.updated} still open` +
      (d.urgent ? ` · ${d.urgent} due soon` : ''),
    );
    startTransition(() => router.refresh());
  }

  async function promote(id: string) {
    setBusy(id);
    const res = await fetch('/api/vacuum/promote', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    const json = await res.json();
    setBusy(null);
    if (!res.ok) {
      const detail = typeof json.error === 'string' ? json.error : '';
      setProblem(detail.length > 0 && detail.length < 180 ? detail : 'Could not turn that row into a bid.');
      return;
    }
    setProblem(null);
    router.push(`/bids/${json.data.bid_id}`);
  }

  async function triage(id: string, triage_status: string) {
    setBusy(id);
    await fetch('/api/vacuum/promote', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, triage_status }),
    });
    setBusy(null);
    startTransition(() => router.refresh());
  }

  const blocked = Array.isArray(lastRun?.blocked_sources) ? lastRun!.blocked_sources as { source: string; reason: string }[] : [];

  return (
    <div className="mx-auto w-full max-w-[1480px] px-4 pb-20 pt-6 sm:px-7">
      <div className="mb-[22px] flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[28px] font-medium leading-tight" style={{ color: 'var(--text)' }}>Discovered</h1>
          <p className="mt-1.5 text-[13.5px]" style={{ color: 'var(--text-muted)' }}>
            Public invitations from city and state bid boards. Promote a row to make it a bid. Nothing here is a commitment.
            {lastRun?.finished_at && ` Last checked ${new Date(lastRun.finished_at).toLocaleString()}.`}
          </p>
        </div>
        <button
          onClick={runSweep}
          disabled={pending}
          className="btn flex items-center gap-1.5"
        >
          <RefreshCw size={14} className={pending ? 'animate-spin' : ''} /> Refresh
        </button>
      </div>

      {problem && (
        <div className="mb-4 rounded-lg border px-3 py-2 text-sm" style={{ borderColor: 'var(--bad)', background: 'var(--bad-soft)', color: 'var(--bad)' }}>
          {problem}
        </div>
      )}

      {runMsg && (
        <div className="mb-4 rounded-lg border px-3 py-2 text-sm" style={{ borderColor: 'var(--border)' }}>
          {runMsg}
        </div>
      )}

      {blocked.length > 0 && (
        <div className="mb-4 rounded-lg border px-3 py-2 text-sm" style={{ borderColor: 'var(--border)' }}>
          <div className="flex items-center gap-2 font-medium">
            <AlertTriangle size={14} /> {blocked.length} sources could not be read
          </div>
          <div className="mt-1" style={{ color: 'var(--text-muted, #6b6b6b)' }}>
            {blocked.slice(0, 4).map((b) => b.source).join(' · ')}
            {blocked.length > 4 && ` +${blocked.length - 4} more`} — these are blind spots, not empty portals.
          </div>
        </div>
      )}

      <div className="flex flex-wrap gap-2 mb-4">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            onClick={() => setFilter(f.key)}
            className="rounded-full border px-3 py-1.5 text-xs font-medium"
            style={{
              borderColor: 'var(--border)',
              background: filter === f.key ? 'var(--text, #1c1b18)' : 'var(--surface)',
              color: filter === f.key ? 'var(--surface, #fff)' : 'inherit',
            }}
          >
            {f.label}
          </button>
        ))}
        <span className="self-center text-xs" style={{ color: 'var(--text-muted, #6b6b6b)' }}>
          {rows.length} of {projects.length}
        </span>
      </div>

      {rows.length === 0 ? (
        <div className="rounded-lg border p-8 text-center text-sm" style={{ borderColor: 'var(--border)', color: 'var(--text-muted, #6b6b6b)' }}>
          No public invitations yet. Refresh to check the bid boards.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border" style={{ borderColor: 'var(--border)' }}>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide" style={{ color: 'var(--text-muted, #6b6b6b)' }}>
                <th className="px-3 py-2.5">Fit</th>
                <th className="px-3 py-2.5">Bid date</th>
                <th className="px-3 py-2.5">Project</th>
                <th className="px-3 py-2.5">Owner</th>
                <th className="px-3 py-2.5">County</th>
                <th className="px-3 py-2.5">Trades</th>
                <th className="px-3 py-2.5">Source</th>
                <th className="px-3 py-2.5"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => {
                const dl = daysLeft(p.bid_due_date);
                return (
                  <tr key={p.id} className="border-t" style={{ borderColor: 'var(--border)' }}>
                    <td className="px-3 py-3">
                      <span className="rounded px-2 py-1 text-sm font-semibold tabular-nums" style={scoreColor(p.fit_score)}>
                        {p.fit_score ?? '—'}
                      </span>
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap tabular-nums">
                      {p.bid_due_date ?? <span style={{ color: 'var(--warn)' }}>unknown</span>}
                      {dl !== null && (
                        <div className="text-xs" style={{ color: dl <= 5 ? 'var(--bad)' : 'var(--text-muted)' }}>
                          {dl === 0 ? 'today' : dl === 1 ? '1 day' : `${dl} days`}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-3 max-w-[380px]">
                      <div className="font-medium">{p.project_name}</div>
                      {p.scope_summary && (
                        <div className="text-xs mt-0.5 line-clamp-2" style={{ color: 'var(--text-muted, #6b6b6b)' }}>
                          {p.scope_summary}
                        </div>
                      )}
                      {p.urgent && <span className="text-xs font-semibold" style={{ color: 'var(--bad)' }}>URGENT</span>}
                      {p.needs_verification && <span className="ml-2 text-xs" style={{ color: 'var(--warn)' }}>verify</span>}
                    </td>
                    <td className="px-3 py-3">{p.owner_name}</td>
                    <td className="px-3 py-3">{p.county}</td>
                    <td className="px-3 py-3 text-xs">{(p.trades ?? []).join(', ')}</td>
                    <td className="px-3 py-3">
                      <a href={p.primary_source_url} target="_blank" rel="noopener noreferrer"
                         className="inline-flex items-center gap-1 text-xs underline">
                        {p.primary_source} <ExternalLink size={11} />
                      </a>
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap">
                      <button onClick={() => promote(p.id)} disabled={busy === p.id}
                              className="rounded border px-2 py-1 text-xs font-medium"
                              style={{ borderColor: 'var(--border)' }}>
                        <Check size={12} className="inline mr-1" />Promote
                      </button>
                      <button onClick={() => triage(p.id, 'ignored')} disabled={busy === p.id}
                              className="ml-1 rounded border px-2 py-1 text-xs"
                              style={{ borderColor: 'var(--border)' }} title="Not for us">
                        <X size={12} />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
