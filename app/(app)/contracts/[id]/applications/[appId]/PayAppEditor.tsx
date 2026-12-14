'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, Loader2, Printer, Save, Send, Undo2, Unlock } from 'lucide-react';
import { formatCurrency } from '@/lib/utils';
import { releaseRemainingRetainage, toNumber } from '@/lib/sov-math';

interface Row {
  sov_line_id: string;
  item_no: string;
  section: string | null;
  description: string;
  scheduled_value: number;
  previous_completed: number;
  this_period: number;
  stored_materials: number;
  completed_and_stored: number;
  percent_complete: number;
  balance_to_finish: number;
  retainage_earned: number;
  retainage_released_prior: number;
  retainage_released_this_period: number;
  retainage_released: number;
  retainage: number;
}

type Edit = { this_period: number; stored_materials: number; retainage_released: number };

interface Summary {
  original_contract_sum: number;
  net_change_orders: number;
  contract_sum_to_date: number;
  total_completed_and_stored: number;
  retainage_completed_work: number;
  retainage_stored_material: number;
  retainage_released: number;
  total_retainage: number;
  total_earned_less_retainage: number;
  less_previous_certificates: number;
  current_payment_due: number;
  balance_to_finish: number;
}

export default function PayAppEditor({ sovId, appId }: { sovId: string; appId: string }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [app, setApp] = useState<Record<string, unknown> | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [edits, setEdits] = useState<Record<string, Edit>>({});

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/applications/${appId}`);
      if (!res.ok) throw new Error((await res.json()).error || 'Could not load this application');
      const data = await res.json();
      setApp(data.application);
      setRows(data.rows ?? []);
      setSummary(data.summary ?? null);
      setEdits({});
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not load this application');
    } finally {
      setLoading(false);
    }
  }, [appId]);

  useEffect(() => { load(); }, [load]);

  const isDraft = app?.status === 'Draft';
  const retainagePct = Number(app?.retainage_pct ?? 10);

  const baseEdit = useCallback((lineId: string): Edit => {
    const row = rows.find(r => r.sov_line_id === lineId);
    return {
      this_period: row?.this_period ?? 0,
      stored_materials: row?.stored_materials ?? 0,
      retainage_released: row?.retainage_released_this_period ?? 0,
    };
  }, [rows]);

  function edit(lineId: string, field: keyof Edit, value: string) {
    setEdits(prev => ({
      ...prev,
      [lineId]: { ...(prev[lineId] ?? baseEdit(lineId)), [field]: Math.max(0, toNumber(value)) },
    }));
  }

  /** Live preview so the certificate updates as amounts are typed. */
  const preview = useMemo(() => {
    const merged = rows.map(r => {
      const e = edits[r.sov_line_id];
      const thisPeriod = e ? e.this_period : r.this_period;
      const stored = e ? e.stored_materials : r.stored_materials;
      const releasedNow = e ? e.retainage_released : r.retainage_released_this_period;
      const g = r.previous_completed + thisPeriod + stored;

      // Mirrors computePayApplication: a release can only give back retainage
      // this line actually holds, so it is capped at what has been earned.
      const earned = g * (retainagePct / 100);
      const released = Math.min(r.retainage_released_prior + releasedNow, earned);
      return {
        ...r,
        this_period: thisPeriod,
        stored_materials: stored,
        completed_and_stored: g,
        percent_complete: r.scheduled_value > 0 ? g / r.scheduled_value : 0,
        balance_to_finish: r.scheduled_value - g,
        retainage_earned: earned,
        retainage_released_this_period: releasedNow,
        retainage_released: released,
        retainage: earned - released,
      };
    });

    if (!summary) return { merged, summary: null as Summary | null };

    const completedWork = merged.reduce((s, r) => s + r.previous_completed + r.this_period, 0);
    const stored = merged.reduce((s, r) => s + r.stored_materials, 0);
    const total = completedWork + stored;
    const retComp = completedWork * (retainagePct / 100);
    const retStored = stored * (retainagePct / 100);
    const released = merged.reduce((s, r) => s + r.retainage_released, 0);
    const totalRet = retComp + retStored - released;
    const earned = total - totalRet;

    return {
      merged,
      summary: {
        ...summary,
        total_completed_and_stored: total,
        retainage_completed_work: retComp,
        retainage_stored_material: retStored,
        retainage_released: released,
        total_retainage: totalRet,
        total_earned_less_retainage: earned,
        current_payment_due: earned - summary.less_previous_certificates,
        balance_to_finish: summary.contract_sum_to_date - earned,
      } as Summary,
    };
  }, [rows, edits, summary, retainagePct]);

  /**
   * Final application: give back everything still held. Adds to whatever release
   * is already typed, because the remaining figure already nets it out.
   */
  function releaseAll() {
    const entered = Object.fromEntries(
      preview.merged.map(r => [r.sov_line_id, r.retainage_released_this_period])
    );
    const releases = releaseRemainingRetainage(preview.merged, entered);
    setEdits(prev => {
      const next = { ...prev };
      for (const [lineId, amount] of Object.entries(releases)) {
        next[lineId] = { ...(next[lineId] ?? baseEdit(lineId)), retainage_released: amount };
      }
      return next;
    });
  }

  async function save(extra: Record<string, unknown> = {}) {
    setSaving(true);
    setError('');
    try {
      const res = await fetch(`/api/applications/${appId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entries: Object.entries(edits).map(([sov_line_id, v]) => ({ sov_line_id, ...v })),
          ...extra,
        }),
      });
      if (!res.ok) throw new Error((await res.json()).error || 'Save failed');
      await load();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 size={20} className="animate-spin" style={{ color: 'var(--text-subtle)' }} />
      </div>
    );
  }

  const s = preview.summary;
  const dirty = Object.keys(edits).length > 0;

  return (
    <div className="space-y-4">
      <Link href={`/contracts/${sovId}`} className="inline-flex items-center gap-1.5 text-[13px]" style={{ color: 'var(--text-muted)' }}>
        <ArrowLeft size={13} /> Contract
      </Link>

      {error && (
        <div className="rounded px-3 py-2 text-[13px]" style={{ background: 'var(--bad-soft)', color: 'var(--bad)' }}>
          {error}
        </div>
      )}

      {/* Header + actions */}
      <div className="card flex flex-wrap items-center gap-4 p-4">
        <div>
          <h1 className="text-[18px] font-semibold" style={{ color: 'var(--text)' }}>
            Application #{String(app?.application_no)}
          </h1>
          <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
            {retainagePct}% retainage · {String(app?.status)}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <PeriodField label="Period from" value={app?.period_from as string | null} disabled={!isDraft}
            onChange={v => save({ period_from: v })} />
          <PeriodField label="Period to" value={app?.period_to as string | null} disabled={!isDraft}
            onChange={v => save({ period_to: v })} />
        </div>

        <div className="ml-auto flex items-center gap-2">
          <a href={`/contracts/${sovId}/applications/${appId}/print`} target="_blank" rel="noopener noreferrer"
            className="btn btn-sm flex items-center gap-1.5">
            <Printer size={13} /> Print / PDF
          </a>
          {isDraft ? (
            <>
              <button onClick={() => save()} disabled={saving || !dirty} className="btn btn-sm flex items-center gap-1.5">
                {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} Save
              </button>
              <button onClick={() => save({ status: 'Submitted' })} disabled={saving} className="btn btn-primary btn-sm flex items-center gap-1.5">
                <Send size={12} /> Submit
              </button>
            </>
          ) : (
            <button onClick={() => save({ status: 'Draft' })} disabled={saving} className="btn btn-sm flex items-center gap-1.5">
              <Undo2 size={12} /> Reopen as draft
            </button>
          )}
        </div>
      </div>

      {!isDraft && (
        <p className="rounded px-3 py-2 text-[12.5px]" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>
          This certificate has been issued. Reopen it as a draft to change amounts — later applications
          are computed from it.
        </p>
      )}

      {/* G703 continuation sheet */}
      <div className="card overflow-hidden p-0">
        <div className="card-head">
          <h2 className="card-title">Continuation Sheet</h2>
          <div className="ml-auto flex items-center gap-3">
            {isDraft && (s?.total_retainage ?? 0) > 0 && (
              <button
                onClick={releaseAll}
                className="btn btn-ghost btn-sm flex items-center gap-1.5"
                title="Give back every dollar of retainage still held — the final application"
              >
                <Unlock size={12} /> Release all retainage
              </button>
            )}
            <span className="label-mono">Columns A–I</span>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[12.5px]">
            <thead>
              <tr style={{ background: 'var(--surface-2)', borderBottom: '1px solid var(--border)' }}>
                <th className="px-2 py-2 label-mono text-left">A · Item</th>
                <th className="px-2 py-2 label-mono text-left">B · Description</th>
                <th className="px-2 py-2 label-mono text-right">C · Scheduled</th>
                <th className="px-2 py-2 label-mono text-right">D · Previous</th>
                <th className="px-2 py-2 label-mono text-right">E · This Period</th>
                <th className="px-2 py-2 label-mono text-right">F · Stored</th>
                <th className="px-2 py-2 label-mono text-right">G · Completed</th>
                <th className="px-2 py-2 label-mono text-right">%</th>
                <th className="px-2 py-2 label-mono text-right">H · Balance</th>
                <th className="px-2 py-2 label-mono text-right" title="Retainage released back to NGU on this application">
                  Release
                </th>
                <th className="px-2 py-2 label-mono text-right">I · Retainage</th>
              </tr>
            </thead>
            <tbody>
              {preview.merged.map(r => (
                <tr key={r.sov_line_id} style={{ borderBottom: '1px solid var(--border)' }}>
                  <td className="px-2 py-1.5 mono" style={{ color: 'var(--text-muted)' }}>{r.item_no}</td>
                  <td className="px-2 py-1.5" style={{ color: 'var(--text)' }}>
                    {r.description}
                    {r.section && (
                      <span className="ml-1.5 text-[11px]" style={{ color: 'var(--text-subtle)' }}>{r.section}</span>
                    )}
                  </td>
                  <td className="px-2 py-1.5 text-right mono" style={{ color: 'var(--text-2)' }}>{formatCurrency(r.scheduled_value)}</td>
                  <td className="px-2 py-1.5 text-right mono" style={{ color: 'var(--text-muted)' }}>{formatCurrency(r.previous_completed)}</td>
                  <td className="px-1 py-1">
                    <input
                      value={r.this_period || ''}
                      onChange={e => edit(r.sov_line_id, 'this_period', e.target.value)}
                      readOnly={!isDraft}
                      inputMode="decimal"
                      className="w-full rounded border border-transparent bg-transparent px-1.5 py-1 text-right outline-none focus:border-[var(--orange)] focus:bg-[var(--surface)]"
                      style={{ color: 'var(--navy)', fontWeight: 600 }}
                    />
                  </td>
                  <td className="px-1 py-1">
                    <input
                      value={r.stored_materials || ''}
                      onChange={e => edit(r.sov_line_id, 'stored_materials', e.target.value)}
                      readOnly={!isDraft}
                      inputMode="decimal"
                      className="w-full rounded border border-transparent bg-transparent px-1.5 py-1 text-right outline-none focus:border-[var(--orange)] focus:bg-[var(--surface)]"
                      style={{ color: 'var(--text-2)' }}
                    />
                  </td>
                  <td className="px-2 py-1.5 text-right mono font-semibold" style={{ color: 'var(--navy)' }}>{formatCurrency(r.completed_and_stored)}</td>
                  <td className="px-2 py-1.5 text-right mono" style={{ color: 'var(--text-muted)' }}>{(r.percent_complete * 100).toFixed(0)}%</td>
                  <td className="px-2 py-1.5 text-right mono" style={{ color: 'var(--text-2)' }}>{formatCurrency(r.balance_to_finish)}</td>
                  <td className="px-1 py-1">
                    <input
                      value={r.retainage_released_this_period || ''}
                      onChange={e => edit(r.sov_line_id, 'retainage_released', e.target.value)}
                      readOnly={!isDraft}
                      inputMode="decimal"
                      title={
                        r.retainage_released_prior > 0
                          ? `${formatCurrency(r.retainage_released_prior)} already released on earlier applications`
                          : undefined
                      }
                      className="w-full rounded border border-transparent bg-transparent px-1.5 py-1 text-right outline-none focus:border-[var(--orange)] focus:bg-[var(--surface)]"
                      style={{ color: 'var(--ok)' }}
                    />
                  </td>
                  <td className="px-2 py-1.5 text-right mono" style={{ color: 'var(--text-muted)' }}>{formatCurrency(r.retainage)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* G702 certificate summary */}
      {s && (
        <div className="card p-4">
          <h2 className="card-title mb-3">Application &amp; Certificate for Payment</h2>
          <dl className="space-y-1 text-[13px]">
            <Line n="1" label="Original contract sum" value={s.original_contract_sum} />
            <Line n="2" label="Net change by approved change orders" value={s.net_change_orders} />
            <Line n="3" label="Contract sum to date (line 1 + 2)" value={s.contract_sum_to_date} rule />
            <Line n="4" label="Total completed & stored to date (column G)" value={s.total_completed_and_stored} />
            <Line n="5a" label={`Retainage — ${retainagePct}% of completed work (column D+E)`} value={s.retainage_completed_work} muted />
            <Line n="5b" label={`Retainage — ${retainagePct}% of stored material (column F)`} value={s.retainage_stored_material} muted />
            {s.retainage_released > 0 && (
              <Line n="5c" label="Less retainage released to date" value={-s.retainage_released} muted />
            )}
            <Line n="5" label="Total retainage (column I)" value={s.total_retainage} />
            <Line n="6" label="Total earned less retainage (line 4 less line 5)" value={s.total_earned_less_retainage} rule />
            <Line n="7" label="Less previous certificates for payment (line 6 from prior)" value={s.less_previous_certificates} />
            <Line n="8" label="Current payment due" value={s.current_payment_due} strong />
            <Line n="9" label="Balance to finish, plus retainage (line 3 less line 6)" value={s.balance_to_finish} />
          </dl>
        </div>
      )}
    </div>
  );
}

function Line({ n, label, value, strong, muted, rule }: {
  n: string; label: string; value: number; strong?: boolean; muted?: boolean; rule?: boolean;
}) {
  return (
    <div
      className="flex items-baseline gap-3 py-1"
      style={rule ? { borderTop: '1px solid var(--border)' } : undefined}
    >
      <dt className="w-7 shrink-0 mono text-[11px]" style={{ color: 'var(--text-subtle)' }}>{n}</dt>
      <dt className="min-w-0 flex-1" style={{ color: muted ? 'var(--text-muted)' : 'var(--text-2)' }}>{label}</dt>
      <dd
        className="mono shrink-0 font-semibold"
        style={{ color: strong ? 'var(--orange-ink, var(--orange))' : 'var(--navy)', fontSize: strong ? 16 : 13 }}
      >
        {formatCurrency(value)}
      </dd>
    </div>
  );
}

function PeriodField({ label, value, disabled, onChange }: {
  label: string; value: string | null; disabled?: boolean; onChange: (v: string) => void;
}) {
  return (
    <label className="flex flex-col gap-0.5">
      <span className="label-mono">{label}</span>
      <input
        type="date"
        defaultValue={value ?? ''}
        disabled={disabled}
        onBlur={e => e.target.value !== (value ?? '') && onChange(e.target.value)}
        className="rounded border px-2 py-1 text-[12.5px] outline-none"
        style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
      />
    </label>
  );
}
