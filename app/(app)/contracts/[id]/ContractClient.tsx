'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle, Check, FileText, Loader2, Lock, Plus, Save, Trash2, X,
} from 'lucide-react';
import { formatCurrency, formatDate } from '@/lib/utils';
import { money, toNumber } from '@/lib/sov-math';

interface SovLineRow {
  id?: string;
  item_no: string;
  section: string | null;
  description: string;
  scheduled_value: number;
  change_order_id?: string | null;
}

interface ChangeOrder {
  id: string;
  co_number: string;
  description: string;
  amount: number;
  status: 'Pending' | 'Approved' | 'Rejected';
  approved_at: string | null;
}

interface Application {
  id: string;
  application_no: number;
  period_from: string | null;
  period_to: string | null;
  status: string;
  application_date: string;
}

const CO_STATUS_STYLE: Record<string, { bg: string; color: string }> = {
  Pending:  { bg: 'var(--warn-soft)', color: 'var(--warn)' },
  Approved: { bg: 'var(--ok-soft)',   color: 'var(--ok)' },
  Rejected: { bg: 'var(--surface-2)', color: 'var(--text-subtle)' },
};

const APP_STATUS_STYLE: Record<string, { bg: string; color: string }> = {
  Draft:     { bg: 'var(--surface-2)', color: 'var(--text-muted)' },
  Submitted: { bg: 'var(--info-soft)', color: 'var(--info)' },
  Approved:  { bg: 'var(--ok-soft)',   color: 'var(--ok)' },
  Paid:      { bg: 'var(--ok-soft)',   color: 'var(--ok)' },
};

export default function ContractClient({ sovId }: { sovId: string }) {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [sov, setSov] = useState<Record<string, unknown> | null>(null);
  const [lines, setLines] = useState<SovLineRow[]>([]);
  const [changeOrders, setChangeOrders] = useState<ChangeOrder[]>([]);
  const [applications, setApplications] = useState<Application[]>([]);
  const [balance, setBalance] = useState<{ scheduled_total: number; contract_sum_to_date: number; difference: number; balanced: boolean } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [newCo, setNewCo] = useState({ co_number: '', description: '', amount: '' });

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/sov/${sovId}`);
      if (!res.ok) throw new Error((await res.json()).error || 'Could not load this contract');
      const data = await res.json();
      setSov(data.sov);
      setLines(data.lines ?? []);
      setChangeOrders(data.change_orders ?? []);
      setApplications(data.applications ?? []);
      setBalance(data.balance);
      setDirty(false);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not load this contract');
    } finally {
      setLoading(false);
    }
  }, [sovId]);

  useEffect(() => { load(); }, [load]);

  const executed = sov?.status !== 'Draft';
  const retainagePct = Number(sov?.retainage_pct ?? 10);

  function updateLine(index: number, field: keyof SovLineRow, value: string) {
    setLines(prev => {
      const next = [...prev];
      next[index] = {
        ...next[index],
        [field]: field === 'scheduled_value' ? toNumber(value) : value,
      };
      return next;
    });
    setDirty(true);
  }

  async function saveLines() {
    setSaving(true);
    setError('');
    try {
      const res = await fetch(`/api/sov/${sovId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lines: lines.filter(l => !l.change_order_id) }),
      });
      if (!res.ok) throw new Error((await res.json()).error || 'Save failed');
      await load();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  async function setStatus(status: string) {
    setSaving(true);
    try {
      const res = await fetch(`/api/sov/${sovId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw new Error((await res.json()).error || 'Could not update status');
      await load();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not update status');
    } finally {
      setSaving(false);
    }
  }

  async function addChangeOrder() {
    if (!newCo.co_number.trim()) { setError('A change order number is required'); return; }
    setSaving(true);
    setError('');
    try {
      const res = await fetch(`/api/sov/${sovId}/change-orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...newCo, amount: toNumber(newCo.amount) }),
      });
      if (!res.ok) throw new Error((await res.json()).error || 'Could not add the change order');
      setNewCo({ co_number: '', description: '', amount: '' });
      await load();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not add the change order');
    } finally {
      setSaving(false);
    }
  }

  async function setCoStatus(co: ChangeOrder, status: ChangeOrder['status']) {
    setSaving(true);
    try {
      const res = await fetch(`/api/sov/${sovId}/change-orders?co=${co.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw new Error((await res.json()).error || 'Could not update the change order');
      await load();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not update the change order');
    } finally {
      setSaving(false);
    }
  }

  async function startApplication() {
    setSaving(true);
    setError('');
    try {
      const res = await fetch(`/api/sov/${sovId}/applications`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        if (data.application_id) { router.push(`/contracts/${sovId}/applications/${data.application_id}`); return; }
        throw new Error(data.error || 'Could not start an application');
      }
      router.push(`/contracts/${sovId}/applications/${data.application.id}`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not start an application');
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

  const scheduledTotal = money(lines.reduce((s, l) => s + toNumber(l.scheduled_value), 0));

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded px-3 py-2 text-[13px]" style={{ background: 'var(--bad-soft)', color: 'var(--bad)' }}>
          {error}
        </div>
      )}

      {/* Contract summary */}
      <div className="card flex flex-wrap items-center gap-6 p-4">
        <Figure label="Original contract sum" value={formatCurrency(Number(sov?.original_contract_sum ?? 0))} />
        <Figure
          label="Approved change orders"
          value={formatCurrency(money(changeOrders.filter(c => c.status === 'Approved').reduce((s, c) => s + Number(c.amount), 0)))}
        />
        <Figure label="Contract sum to date" value={formatCurrency(balance?.contract_sum_to_date ?? 0)} strong />
        <Figure label="Retainage" value={`${retainagePct}%`} />
        <div className="ml-auto flex items-center gap-2">
          {sov?.status === 'Draft' ? (
            <button onClick={() => setStatus('Executed')} disabled={saving} className="btn btn-sm flex items-center gap-1.5">
              <Lock size={13} /> Mark Executed
            </button>
          ) : (
            <span className="rounded px-2.5 py-1 text-[11px] font-semibold" style={{ background: 'var(--ok-soft)', color: 'var(--ok)' }}>
              {String(sov?.status)}
            </span>
          )}
          <button onClick={startApplication} disabled={saving} className="btn btn-primary btn-sm flex items-center gap-1.5">
            <Plus size={13} /> New Pay Application
          </button>
        </div>
      </div>

      {/* Reconciliation — the G703 must foot to the G702 */}
      {balance && !balance.balanced && (
        <div className="card flex items-start gap-3 p-4" style={{ background: 'var(--warn-soft)', borderColor: 'var(--warn)' }}>
          <AlertTriangle size={16} className="mt-0.5 shrink-0" style={{ color: 'var(--warn)' }} />
          <div>
            <p className="text-[13px] font-semibold" style={{ color: 'var(--warn)' }}>
              The schedule of values does not foot to the contract sum
            </p>
            <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-2)' }}>
              Scheduled values total {formatCurrency(balance.scheduled_total)} against a contract sum to date of{' '}
              {formatCurrency(balance.contract_sum_to_date)} — a difference of{' '}
              <strong>{formatCurrency(Math.abs(balance.difference))}</strong>. A GC will reject the
              continuation sheet until these agree.
            </p>
          </div>
        </div>
      )}

      {/* Schedule of values */}
      <div className="card overflow-hidden p-0">
        <div className="card-head">
          <div className="flex items-center gap-2">
            <h2 className="card-title">Schedule of Values</h2>
            <span className="label-mono">{lines.length} items</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="mono text-[12.5px] font-semibold" style={{ color: 'var(--navy)' }}>
              {formatCurrency(scheduledTotal)}
            </span>
            {!executed && (
              <button onClick={saveLines} disabled={saving || !dirty} className="btn btn-sm flex items-center gap-1.5">
                {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} Save
              </button>
            )}
          </div>
        </div>

        {executed && (
          <p className="px-4 py-2 text-[12px]" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>
            This schedule is executed — the breakdown is contractual. Raise a change order to alter it.
          </p>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead>
              <tr style={{ background: 'var(--surface-2)', borderBottom: '1px solid var(--border)' }}>
                <th className="w-24 px-3 py-2.5 label-mono text-left">Item No.</th>
                <th className="w-40 px-3 py-2.5 label-mono text-left">Section</th>
                <th className="px-3 py-2.5 label-mono text-left">Description of Work</th>
                <th className="w-36 px-3 py-2.5 label-mono text-right">Scheduled Value</th>
                <th className="w-8" />
              </tr>
            </thead>
            <tbody>
              {lines.map((line, i) => (
                <tr key={line.id ?? i} className="group" style={{ borderBottom: '1px solid var(--border)' }}>
                  <td className="px-2 py-1">
                    <input
                      value={line.item_no}
                      onChange={e => updateLine(i, 'item_no', e.target.value)}
                      readOnly={executed || !!line.change_order_id}
                      className="w-full rounded border border-transparent bg-transparent px-2 py-1 outline-none focus:border-[var(--orange)]"
                      style={{ color: 'var(--text-2)' }}
                    />
                  </td>
                  <td className="px-2 py-1">
                    <input
                      value={line.section ?? ''}
                      onChange={e => updateLine(i, 'section', e.target.value)}
                      readOnly={executed || !!line.change_order_id}
                      className="w-full rounded border border-transparent bg-transparent px-2 py-1 outline-none focus:border-[var(--orange)]"
                      style={{ color: 'var(--text-muted)' }}
                    />
                  </td>
                  <td className="px-2 py-1">
                    <input
                      value={line.description}
                      onChange={e => updateLine(i, 'description', e.target.value)}
                      readOnly={executed || !!line.change_order_id}
                      className="w-full rounded border border-transparent bg-transparent px-2 py-1 outline-none focus:border-[var(--orange)]"
                      style={{ color: 'var(--text)' }}
                    />
                  </td>
                  <td className="px-2 py-1">
                    <input
                      value={line.scheduled_value || ''}
                      onChange={e => updateLine(i, 'scheduled_value', e.target.value)}
                      readOnly={executed || !!line.change_order_id}
                      inputMode="decimal"
                      className="w-full rounded border border-transparent bg-transparent px-2 py-1 text-right outline-none focus:border-[var(--orange)]"
                      style={{ color: 'var(--navy)', fontWeight: 600 }}
                    />
                  </td>
                  <td className="px-2 py-1">
                    {!executed && !line.change_order_id && (
                      <button
                        onClick={() => { setLines(prev => prev.filter((_, j) => j !== i)); setDirty(true); }}
                        className="opacity-0 transition-opacity group-hover:opacity-100"
                        style={{ color: 'var(--bad)' }}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {!executed && (
          <div className="px-4 py-3" style={{ borderTop: '1px solid var(--border)' }}>
            <button
              onClick={() => {
                setLines(prev => [...prev, {
                  item_no: String((prev.length + 1) * 10), section: null, description: '', scheduled_value: 0,
                }]);
                setDirty(true);
              }}
              className="flex items-center gap-1.5 text-[12px] font-medium"
              style={{ color: 'var(--text-muted)' }}
            >
              <Plus size={13} /> Add scheduled value
            </button>
          </div>
        )}
      </div>

      {/* Change orders */}
      <div className="card overflow-hidden p-0">
        <div className="card-head">
          <h2 className="card-title">Change Orders</h2>
          <span className="label-mono">{changeOrders.length}</span>
        </div>

        <div className="p-3.5">
          {changeOrders.length === 0 ? (
            <p className="py-2 text-[12.5px]" style={{ color: 'var(--text-subtle)' }}>
              None yet. An approved change order is the only thing that moves the contract sum — it is
              added to the schedule as its own line so the continuation sheet keeps footing.
            </p>
          ) : (
            <div className="space-y-1.5">
              {changeOrders.map(co => {
                const style = CO_STATUS_STYLE[co.status];
                return (
                  <div key={co.id} className="flex items-center gap-3 rounded border p-2.5" style={{ borderColor: 'var(--border)' }}>
                    <span className="mono w-16 shrink-0 text-[12px] font-semibold" style={{ color: 'var(--text)' }}>
                      {co.co_number}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12.5px]" style={{ color: 'var(--text-2)' }}>
                      {co.description || '—'}
                    </span>
                    <span className="mono shrink-0 text-[12.5px] font-semibold" style={{ color: Number(co.amount) < 0 ? 'var(--bad)' : 'var(--navy)' }}>
                      {formatCurrency(Number(co.amount))}
                    </span>
                    <span className="shrink-0 rounded px-2 py-0.5 text-[11px] font-semibold" style={{ background: style.bg, color: style.color }}>
                      {co.status}
                    </span>
                    {co.status !== 'Approved' && (
                      <button onClick={() => setCoStatus(co, 'Approved')} disabled={saving} title="Approve" style={{ color: 'var(--ok)' }}>
                        <Check size={14} />
                      </button>
                    )}
                    {co.status === 'Approved' && (
                      <button onClick={() => setCoStatus(co, 'Pending')} disabled={saving} title="Un-approve" style={{ color: 'var(--text-subtle)' }}>
                        <X size={14} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input
              value={newCo.co_number}
              onChange={e => setNewCo({ ...newCo, co_number: e.target.value })}
              placeholder="CO-1"
              className="w-24 rounded border px-2.5 py-1.5 text-[12.5px] outline-none"
              style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
            />
            <input
              value={newCo.description}
              onChange={e => setNewCo({ ...newCo, description: e.target.value })}
              placeholder="Description"
              className="min-w-[180px] flex-1 rounded border px-2.5 py-1.5 text-[12.5px] outline-none"
              style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
            />
            <input
              value={newCo.amount}
              onChange={e => setNewCo({ ...newCo, amount: e.target.value })}
              placeholder="Amount"
              inputMode="decimal"
              className="w-32 rounded border px-2.5 py-1.5 text-right text-[12.5px] outline-none"
              style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
            />
            <button onClick={addChangeOrder} disabled={saving} className="btn btn-sm flex items-center gap-1.5">
              <Plus size={12} /> Add
            </button>
          </div>
        </div>
      </div>

      {/* Pay applications */}
      <div className="card overflow-hidden p-0">
        <div className="card-head">
          <h2 className="card-title">Pay Applications</h2>
          <span className="label-mono">{applications.length}</span>
        </div>
        <div className="p-3.5">
          {applications.length === 0 ? (
            <p className="py-2 text-[12.5px]" style={{ color: 'var(--text-subtle)' }}>
              No applications yet. Each one bills against the schedule above and prints as the
              subcontractor&apos;s application and certificate for payment.
            </p>
          ) : (
            <div className="space-y-1.5">
              {[...applications].sort((a, b) => b.application_no - a.application_no).map(app => {
                const style = APP_STATUS_STYLE[app.status] ?? APP_STATUS_STYLE.Draft;
                return (
                  <Link
                    key={app.id}
                    href={`/contracts/${sovId}/applications/${app.id}`}
                    className="flex items-center gap-3 rounded border p-2.5 transition-colors hover:border-[var(--border-strong)]"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <div className="grid h-7 w-7 shrink-0 place-items-center rounded" style={{ background: 'var(--navy-soft)', color: 'var(--navy)' }}>
                      <FileText size={13} />
                    </div>
                    <span className="text-[13px] font-medium" style={{ color: 'var(--text)' }}>
                      Application #{app.application_no}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12px]" style={{ color: 'var(--text-muted)' }}>
                      {app.period_from || app.period_to
                        ? `${app.period_from ? formatDate(app.period_from, 'MMM d') : '—'} → ${app.period_to ? formatDate(app.period_to, 'MMM d, yyyy') : '—'}`
                        : 'Period not set'}
                    </span>
                    <span className="shrink-0 rounded px-2 py-0.5 text-[11px] font-semibold" style={{ background: style.bg, color: style.color }}>
                      {app.status}
                    </span>
                  </Link>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Figure({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div>
      <div className="label-mono">{label}</div>
      <div
        className="mono mt-0.5 font-semibold"
        style={{ color: strong ? 'var(--navy)' : 'var(--text)', fontSize: strong ? 17 : 14 }}
      >
        {value}
      </div>
    </div>
  );
}
