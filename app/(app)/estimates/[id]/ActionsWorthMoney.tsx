'use client';

import { useCallback, useEffect, useState } from 'react';
import { Banknote, Check, ChevronRight, Info, Shield, Sparkles, X, Zap } from 'lucide-react';

const money = (n: number | null | undefined) =>
  n == null || !Number.isFinite(n) ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

/**
 * How each kind of value is presented. Keeping these visually distinct is the
 * point — profit, accelerated cash and freed contingency are three different
 * things and the UI must never let them read as one pile of money.
 */
const KINDS: Record<string, { label: string; color: string; icon: typeof Zap; note: string }> = {
  profit: {
    label: 'Profit',
    color: 'var(--ok)',
    icon: Zap,
    note: 'Real expected earnings.',
  },
  cash: {
    label: 'Cash sooner',
    color: 'var(--info)',
    icon: Banknote,
    note: 'The same money, arriving earlier. Not extra profit.',
  },
  reserve: {
    label: 'Reserve freed',
    color: 'var(--warn)',
    icon: Shield,
    note: 'Contingency you no longer need to carry — capital and pricing room, not earnings.',
  },
};

const EFFORT_LABEL: Record<string, string> = { low: 'quick', medium: 'some work', high: 'hard' };

/**
 * The payoff surface: what to actually do about everything the models found.
 *
 * Every figure here is a difference between two runs of the same model, so the
 * page can state a dollar value for an action without any of it being an
 * assertion. The AI brief is optional narration layered on top — the numbers
 * load without it and never depend on it.
 */
export default function ActionsWorthMoney({ estimateId }: { estimateId: string }) {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [briefing, setBriefing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [done, setDone] = useState<Record<string, boolean>>({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/estimates/${estimateId}/prescriptions`);
      const json = await res.json();
      if (!res.ok) setError(json.error ?? 'Could not compute actions.');
      else setData(json);
    } catch {
      setError('Request failed.');
    } finally {
      setLoading(false);
    }
  }, [estimateId]);

  useEffect(() => {
    load();
  }, [load]);

  async function generateBrief() {
    setBriefing(true);
    try {
      const res = await fetch(`/api/estimates/${estimateId}/prescriptions`, { method: 'POST' });
      const json = await res.json();
      if (res.ok) setData(json);
      else setError(json.error ?? 'Could not generate the brief.');
    } catch {
      setError('Request failed.');
    } finally {
      setBriefing(false);
    }
  }

  if (loading) {
    return (
      <div className="card p-4 mb-5">
        <p className="text-[12.5px]" style={{ color: 'var(--text-subtle)' }}>Pricing the options…</p>
      </div>
    );
  }
  if (error) {
    return (
      <div className="card p-4 mb-5">
        <p className="text-[12.5px]" style={{ color: 'var(--bad)' }}>{error}</p>
      </div>
    );
  }
  if (!data || data.status !== 'ok') {
    return (
      <div className="card p-4 mb-5">
        <p className="text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
          {data?.reason ?? 'Not enough on this estimate yet to price any actions.'}
        </p>
      </div>
    );
  }

  const list: any[] = data.prescriptions ?? [];
  const briefById = new Map((data.brief?.actions ?? []).map((a: any) => [a.id, a]));

  return (
    <div className="card p-4 mb-5">
      <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
        <div className="flex items-center gap-2">
          <Zap size={15} style={{ color: 'var(--orange)' }} />
          <h2 className="card-title">Actions worth money</h2>
        </div>
        <button onClick={generateBrief} disabled={briefing || !list.length} className="btn btn-ghost btn-sm flex items-center gap-1.5">
          <Sparkles size={12} />
          {briefing ? 'Writing…' : data.brief ? 'Re-brief' : 'Write me a brief'}
        </button>
      </div>

      {list.length === 0 ? (
        <p className="text-[12.5px]" style={{ color: 'var(--ok)' }}>
          Nothing on this bid clears a threshold worth acting on. The pricing, terms and schedule all look reasonable
          against the models.
        </p>
      ) : (
        <>
          {/* Three separate totals — deliberately never summed */}
          <div className="grid gap-2 mb-3 grid-cols-1 sm:grid-cols-3">
            {(['profit', 'cash', 'reserve'] as const).map((kind) => {
              const value = kind === 'reserve' ? data.totals.reserveRelease : data.totals[kind];
              const meta = KINDS[kind];
              const Icon = meta.icon;
              return (
                <div key={kind} className="rounded-md p-2.5" style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}>
                  <div className="flex items-center gap-1.5 mb-1">
                    <Icon size={11} style={{ color: meta.color }} />
                    <span className="font-mono text-[9.5px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>
                      {meta.label}
                    </span>
                  </div>
                  <div className="text-[19px] font-semibold leading-tight" style={{ color: meta.color }}>
                    {value > 0 ? '+' : ''}{money(value)}
                  </div>
                  <div className="text-[10px] mt-0.5 leading-snug" style={{ color: 'var(--text-subtle)' }}>{meta.note}</div>
                </div>
              );
            })}
          </div>
          <p className="text-[11px] mb-3" style={{ color: 'var(--text-subtle)' }}>
            Kept apart on purpose — these are three different currencies and adding them would overstate the payoff.
          </p>

          {data.brief?.headline && (
            <div className="rounded-md p-2.5 mb-3" style={{ background: 'var(--bg)', border: '1px solid var(--orange)' }}>
              <p className="text-[13px] font-medium" style={{ color: 'var(--text)' }}>{data.brief.headline}</p>
            </div>
          )}
          {data.briefError && (
            <p className="text-[11.5px] mb-2" style={{ color: 'var(--warn)' }}>
              The written brief failed ({data.briefError}) — the computed figures below are unaffected.
            </p>
          )}

          {/* The actions */}
          <ul className="space-y-1.5">
            {list.map((p: any) => {
              const meta = KINDS[p.kind] ?? KINDS.profit;
              const Icon = meta.icon;
              const value = p.netImpact ?? p.impact;
              const open = expanded === p.id;
              const brief: any = briefById.get(p.id);
              const isDone = done[p.id];

              return (
                <li
                  key={p.id}
                  className="rounded-md"
                  style={{
                    background: 'var(--bg)',
                    border: `1px solid ${open ? meta.color : 'var(--border)'}`,
                    opacity: isDone ? 0.55 : 1,
                  }}
                >
                  <button
                    onClick={() => setExpanded(open ? null : p.id)}
                    className="w-full text-left p-2.5 flex items-start gap-2"
                  >
                    <Icon size={13} className="mt-0.5 shrink-0" style={{ color: meta.color }} />
                    <span className="flex-1 min-w-0">
                      <span className="flex items-baseline gap-2 flex-wrap">
                        <span
                          className="text-[13px] font-semibold"
                          style={{ color: 'var(--text)', textDecoration: isDone ? 'line-through' : 'none' }}
                        >
                          {p.title}
                        </span>
                        <span className="text-[10.5px] px-1.5 rounded" style={{ color: 'var(--text-subtle)', border: '1px solid var(--border)' }}>
                          {EFFORT_LABEL[p.effort] ?? p.effort}
                        </span>
                        {p.confidence === 'low' && (
                          <span className="text-[10.5px] px-1.5 rounded" style={{ color: 'var(--warn)', border: '1px solid var(--warn)' }}>
                            assumption
                          </span>
                        )}
                      </span>
                      <span className="block text-[11.5px] mt-0.5" style={{ color: 'var(--text-subtle)' }}>
                        {meta.label}
                      </span>
                    </span>
                    <span className="shrink-0 text-right">
                      <span className="block text-[15px] font-semibold tabular-nums" style={{ color: meta.color }}>
                        +{money(value)}
                      </span>
                      {p.cost > 0 && (
                        <span className="block text-[10px]" style={{ color: 'var(--text-subtle)' }}>
                          {money(p.impact)} less {money(p.cost)} cost
                        </span>
                      )}
                    </span>
                    <ChevronRight
                      size={13}
                      className="mt-1 shrink-0"
                      style={{ color: 'var(--text-subtle)', transform: open ? 'rotate(90deg)' : 'none' }}
                    />
                  </button>

                  {open && (
                    <div className="px-2.5 pb-2.5 pl-[30px]">
                      <p className="text-[12.5px] leading-relaxed mb-2" style={{ color: 'var(--text-muted)' }}>
                        {brief?.do_this ?? p.action}
                      </p>
                      {brief?.why && (
                        <p className="text-[12.5px] leading-relaxed mb-2" style={{ color: 'var(--text-2)' }}>{brief.why}</p>
                      )}
                      {brief?.caveat && (
                        <p className="text-[11.5px] mb-2" style={{ color: 'var(--warn)' }}>{brief.caveat}</p>
                      )}
                      <p className="text-[11px] leading-relaxed mb-2" style={{ color: 'var(--text-subtle)' }}>
                        <span className="font-medium">How this number was worked out: </span>
                        {p.basis}
                      </p>
                      <button
                        onClick={() => setDone((d) => ({ ...d, [p.id]: !d[p.id] }))}
                        className="btn btn-ghost btn-sm flex items-center gap-1.5"
                      >
                        <Check size={12} />
                        {isDone ? 'Not done after all' : 'Mark handled'}
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}

      {/* Levers evaluated and rejected — showing the work */}
      {data.considered?.length > 0 && (
        <details className="mt-3">
          <summary className="cursor-pointer font-mono text-[10.5px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>
            Checked and not recommended ({data.considered.length})
          </summary>
          <ul className="mt-2 space-y-1.5">
            {data.considered.map((c: any) => (
              <li key={c.id} className="flex items-start gap-2 text-[12px]">
                <X size={12} className="mt-0.5 shrink-0" style={{ color: 'var(--text-subtle)' }} />
                <span>
                  <span className="font-medium" style={{ color: 'var(--text-2)' }}>{c.title}</span>
                  <span style={{ color: 'var(--text-muted)' }}> — {c.reason}</span>
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className="flex items-start gap-1.5 mt-3">
        <Info size={11} className="mt-0.5 shrink-0" style={{ color: 'var(--text-subtle)' }} />
        <p className="text-[11px]" style={{ color: 'var(--text-subtle)' }}>{data.method}</p>
      </div>
    </div>
  );
}
