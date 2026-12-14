'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Save, Loader2, ChevronDown, Sparkles, Database, AlertTriangle, Lock, Unlock } from 'lucide-react';
import { formatCurrency } from '@/lib/utils';
import TradeScopePicker from '@/components/ui/TradeScopePicker';
import { isJobActive, JobStartError, useBackgroundJobs } from '@/components/jobs/BackgroundJobsProvider';
import LineItemGrid from '@/components/estimates/LineItemGrid';
import { DEFAULT_TRADE_SCOPE, mergeTrades } from '@/lib/trades';
import { computeEstimateTotals, reconcileLineItems, adjustmentDelta, type LineItem } from '@/lib/estimate-math';
import { clearRetryRequest, createRetryRequest, loadRetryRequest, saveRetryRequest, shouldAbandonRequest } from '@/lib/durable-request.mjs';

type EstimateStatus = 'Draft' | 'In Review' | 'Approved' | 'Submitted' | 'Archived';

interface EstimateEditorProps {
  estimateId: string;
  initialLineItems: LineItem[];
  initialMarkup: number;
  initialMargin?: number;
  initialStatus: EstimateStatus;
  initialNotes: string | null;
  initialTrades?: string[] | null;
  initialLockedAt?: string | null;
  initialLockedTotal?: number | null;
  bidId: string | null;
  defaultMarkup?: number;
  defaultMargin?: number;
  defaultTrades?: string[];
}

interface EvidenceReceipt {
  V: number;
  published: number;
  removedStale: number;
}

const STATUSES: EstimateStatus[] = ['Draft', 'In Review', 'Approved', 'Submitted', 'Archived'];

export default function EstimateEditor({
  estimateId,
  initialLineItems,
  initialMarkup,
  initialMargin,
  initialStatus,
  initialNotes,
  initialTrades,
  initialLockedAt = null,
  initialLockedTotal = null,
  bidId,
  defaultMarkup = 10,
  defaultMargin = 8,
  defaultTrades = DEFAULT_TRADE_SCOPE,
}: EstimateEditorProps) {
  const router = useRouter();
  const { jobs, startJob, getJob } = useBackgroundJobs();
  const [lineItems, setLineItems] = useState<LineItem[]>(initialLineItems);
  const [markup, setMarkup] = useState(initialMarkup);
  const [margin, setMargin] = useState(initialMargin ?? defaultMargin);
  const [status, setStatus] = useState<EstimateStatus>(initialStatus);
  const [notes, setNotes] = useState(initialNotes ?? '');
  // Scope for this estimate: the workspace defaults unless it was priced
  // against its own list, which the picker below can add on to.
  const [trades, setTrades] = useState<string[]>(
    initialTrades?.length ? initialTrades : defaultTrades
  );
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [error, setError] = useState('');
  const [reEvalJobId, setReEvalJobId] = useState<string | null>(null);
  const [publishingEvidence, setPublishingEvidence] = useState(false);
  const [lockedAt, setLockedAt] = useState<string | null>(initialLockedAt);
  const [lockedTotal, setLockedTotal] = useState<number | null>(initialLockedTotal);
  const [lockPending, setLockPending] = useState(false);
  const [evidenceReceipt, setEvidenceReceipt] = useState<EvidenceReceipt | null>(null);
  const reEvalRetryScope = `paid-reanalyze-scope:${estimateId}`;

  // Re-evaluation runs as a background job, so it survives navigation. Adopt
  // one that is already running for this estimate (another tab, or a reload).
  useEffect(() => {
    if (reEvalJobId) return;
    const running = jobs.find(
      job => job.kind === 'estimate_reanalyze' && job.resource_id === estimateId && isJobActive(job)
    );
    if (running) setReEvalJobId(running.id);
  }, [estimateId, jobs, reEvalJobId]);

  const reEvalJob = getJob(reEvalJobId);
  const reEvalLoading = isJobActive(reEvalJob);

  useEffect(() => {
    if (!reEvalJob || isJobActive(reEvalJob)) return;
    if (reEvalJob.status === 'failed') setError(reEvalJob.error_message || 'Re-evaluation failed');
    setReEvalJobId(null);
  }, [reEvalJob]);

  const { subtotal, markupAmount, subtotalWithMarkup, marginAmount, grandTotal } =
    computeEstimateTotals(lineItems, markup, margin);

  // A locked estimate is the accepted budget: its numbers are the baseline for
  // the schedule of values, so nothing about it may drift underneath.
  const isLocked = !!lockedAt;

  async function toggleLock(lock: boolean) {
    if (lock && hasUnsavedChanges) {
      setError('Save your changes before locking this estimate as the budget.');
      return;
    }
    setLockPending(true);
    setError('');
    try {
      const res = await fetch(`/api/estimates/${estimateId}/lock`, {
        method: lock ? 'POST' : 'DELETE',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not update the budget lock');
      setLockedAt(data.locked_at ?? null);
      setLockedTotal(data.locked_total ?? null);
      router.refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not update the budget lock');
    } finally {
      setLockPending(false);
    }
  }

  // Estimates saved before the math fix can still hold priced-but-unquantified
  // lines (a unit price with qty 0), which contribute nothing to the total.
  // Surface exactly how much scope is sitting uncounted and offer the fix.
  const uncounted = useMemo(() => {
    const { items, adjustments } = reconcileLineItems(lineItems);
    const allowances = adjustments.filter(a => a.kind === 'allowance');
    const corrections = adjustments.filter(a => a.kind === 'total_corrected');
    return {
      items,
      allowances,
      corrections,
      amount: adjustmentDelta(adjustments),
      count: adjustments.length,
    };
  }, [lineItems]);

  function applyReconciliation() {
    setLineItems(uncounted.items);
    markDirty();
  }

  // Trade cost breakdown
  const tradeTotals = lineItems.reduce<Record<string, number>>((acc, li) => {
    acc[li.trade] = (acc[li.trade] ?? 0) + (li.total || 0);
    return acc;
  }, {});
  const tradeEntries = Object.entries(tradeTotals).sort((a, b) => b[1] - a[1]);

  // Trade options for the line-item dropdowns: the estimate's scope, plus any
  // trade already sitting on a line item so nothing silently loses its label.
  const tradeOptions = mergeTrades(trades, lineItems.map(li => li.trade), ['Other']);

  function markDirty() {
    setSaved(false);
    setHasUnsavedChanges(true);
    setEvidenceReceipt(null);
  }

  async function handleSave() {
    setSaving(true);
    setError('');
    try {
      const res = await fetch(`/api/estimates/${estimateId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ line_items: lineItems, markup_pct: markup, margin_pct: margin, status, notes, trades }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Save failed');
      setSaved(true);
      setHasUnsavedChanges(false);
      setEvidenceReceipt(null);
      router.refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  async function handlePublishEvidence() {
    setPublishingEvidence(true);
    setError('');
    setEvidenceReceipt(null);
    try {
      const res = await fetch(`/api/estimates/${estimateId}/observations`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Evidence publication failed');
      setEvidenceReceipt(data.receipt);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Evidence publication failed');
    } finally {
      setPublishingEvidence(false);
    }
  }

  async function handleReEvaluate() {
    setError('');
    try {
      // No files: the job re-runs the takeoff against the plans already
      // attached to this estimate, using the scope selected above. The page
      // refreshes itself when the job lands, here or wherever the user is.
      let attempt = loadRetryRequest(sessionStorage, reEvalRetryScope);
      if (!attempt) {
        const requestKey = crypto.randomUUID();
        attempt = createRetryRequest({
          idempotencyKey: requestKey,
          storagePaths: [],
          body: { request_key: requestKey, trades },
        });
        saveRetryRequest(sessionStorage, reEvalRetryScope, attempt);
      }
      const started = await startJob({
        url: `/api/estimates/${estimateId}/reanalyze`,
        serializedBody: attempt.body,
      });
      clearRetryRequest(sessionStorage, reEvalRetryScope);
      setReEvalJobId(started.id);
      setEvidenceReceipt(null);
    } catch (err: unknown) {
      const status = err instanceof JobStartError ? err.status : null;
      if (shouldAbandonRequest(status)) clearRetryRequest(sessionStorage, reEvalRetryScope);
      setError(err instanceof Error ? err.message : 'Re-evaluation failed');
    }
  }

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      {/* overflow-visible so the trade/scope dropdown is not clipped by .card */}
      <div className="card flex items-center gap-4 flex-wrap p-4 overflow-visible">
        <div className="flex items-center gap-2">
          <span className="label-mono">Status</span>
          <div className="relative">
            <select
              value={status}
              onChange={e => { setStatus(e.target.value as EstimateStatus); markDirty(); }}
              disabled={isLocked}
              className="appearance-none text-[12px] font-semibold rounded px-2.5 py-1 pr-6 cursor-pointer outline-none border-0"
              style={{ background: 'var(--surface-2)', color: 'var(--text)' }}
            >
              {STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
            <ChevronDown size={11} className="absolute right-1.5 top-1/2 -translate-y-1/2 pointer-events-none" style={{ color: 'var(--text-subtle)' }} />
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="label-mono">Markup</span>
          <div className="flex items-center rounded border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
            <input
              type="number"
              min={0} max={100} step={0.5}
              value={markup}
              onChange={e => { setMarkup(Number(e.target.value)); markDirty(); }}
              readOnly={isLocked}
              className="w-12 text-[13px] font-semibold text-center outline-none px-2 py-1"
              style={{ background: 'var(--surface)', color: 'var(--text)' }}
            />
            <span className="px-2 py-1 text-[12px]" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>%</span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="label-mono">Margin</span>
          <div className="flex items-center rounded border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
            <input
              type="number"
              min={0} max={100} step={0.5}
              value={margin}
              onChange={e => { setMargin(Number(e.target.value)); markDirty(); }}
              readOnly={isLocked}
              className="w-12 text-[13px] font-semibold text-center outline-none px-2 py-1"
              style={{ background: 'var(--surface)', color: 'var(--text)' }}
            />
            <span className="px-2 py-1 text-[12px]" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>%</span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="label-mono">Scope</span>
          <TradeScopePicker
            value={trades}
            onChange={next => { setTrades(next); markDirty(); }}
            defaults={defaultTrades}
            compact
            buttonLabel="Trades"
          />
        </div>

        <div className="ml-auto flex items-center gap-3">
          {status === 'Approved' && (
            <button
              onClick={handlePublishEvidence}
              disabled={publishingEvidence || hasUnsavedChanges}
              className="btn btn-ghost btn-sm flex items-center gap-1.5"
              title={hasUnsavedChanges ? 'Save this Approved estimate before publishing evidence' : 'Publish reviewed line-item costs as private workspace evidence'}
            >
              {publishingEvidence ? <Loader2 size={13} className="animate-spin" /> : <Database size={13} />}
              {publishingEvidence ? 'Publishing…' : 'Publish Cost Evidence'}
            </button>
          )}
          {!isLocked && (
            <button
              onClick={() => toggleLock(true)}
              disabled={lockPending || lineItems.length === 0}
              className="btn btn-ghost btn-sm flex items-center gap-1.5"
              title="Lock these numbers in as the approved budget"
            >
              {lockPending ? <Loader2 size={13} className="animate-spin" /> : <Lock size={13} />}
              Lock Budget
            </button>
          )}
          <button
            onClick={handleReEvaluate}
            disabled={reEvalLoading || isLocked}
            className="btn btn-ghost btn-sm flex items-center gap-1.5"
            title={
              reEvalLoading
                ? 'Running in the background — you can leave this page'
                : "Re-run the AI takeoff on this estimate's plans using the selected trade scope"
            }
          >
            {reEvalLoading ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
            {reEvalLoading ? 'Re-evaluating in background…' : 'Re-evaluate Plan via AI'}
          </button>
          <div className="text-right">
            <div className="text-[11px]" style={{ color: 'var(--text-subtle)' }}>Grand Total</div>
            <div className="text-[17px] font-bold" style={{ color: 'var(--navy)' }}>{formatCurrency(grandTotal)}</div>
          </div>
          {error && <span className="text-[12px]" style={{ color: 'var(--bad)' }}>{error}</span>}
          {evidenceReceipt && !error && (
            <span className="text-[12px] font-semibold" style={{ color: 'var(--ok)' }}>
              Evidence: {evidenceReceipt.published} lines · V={evidenceReceipt.V}
            </span>
          )}
          {saved && !error && <span className="text-[12px] font-semibold" style={{ color: 'var(--ok)' }}>Saved</span>}
          <button onClick={handleSave} disabled={saving || isLocked} className="btn btn-primary btn-sm flex items-center gap-1.5">
            {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>

      {/* Budget lock — the accepted baseline for a schedule of values */}
      {isLocked && (
        <div
          className="card flex flex-wrap items-center gap-3 p-4"
          style={{ background: 'var(--ok-soft)', borderColor: 'var(--ok)' }}
        >
          <Lock size={15} className="shrink-0" style={{ color: 'var(--ok)' }} />
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-semibold" style={{ color: 'var(--ok)' }}>
              Locked in as the approved budget
            </p>
            <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-2)' }}>
              Baseline {formatCurrency(lockedTotal ?? grandTotal)} · locked{' '}
              {new Date(lockedAt!).toLocaleDateString()}. Line items are read-only so the schedule of
              values cannot drift from what was accepted.
            </p>
          </div>
          <button
            onClick={() => toggleLock(false)}
            disabled={lockPending}
            className="btn btn-sm flex shrink-0 items-center gap-1.5"
          >
            {lockPending ? <Loader2 size={13} className="animate-spin" /> : <Unlock size={13} />}
            Unlock to edit
          </button>
        </div>
      )}

      {/* Uncounted pricing — scope that carries a price but adds $0 to the total */}
      {!isLocked && uncounted.count > 0 && (
        <div
          className="card p-4"
          style={{ background: 'var(--warn-soft)', borderColor: 'var(--warn)' }}
        >
          <div className="flex items-start gap-3">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" style={{ color: 'var(--warn)' }} />
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-semibold" style={{ color: 'var(--warn)' }}>
                {uncounted.allowances.length > 0
                  ? `${uncounted.allowances.length} priced line ${uncounted.allowances.length === 1 ? 'item is' : 'items are'} not counted in the total`
                  : `${uncounted.corrections.length} line ${uncounted.corrections.length === 1 ? 'total does' : 'totals do'} not match qty × unit price`}
              </p>
              <p className="mt-1 text-[12px]" style={{ color: 'var(--text-2)' }}>
                {uncounted.allowances.length > 0 && (
                  <>
                    These carry a unit price with no quantity, so they add <strong>$0</strong> to this
                    estimate. Counting them as lump-sum allowances adds{' '}
                    <strong>{formatCurrency(uncounted.amount)}</strong> to the subtotal.{' '}
                  </>
                )}
                Review each one against the plans before submitting.
              </p>

              <ul className="mt-2 space-y-1">
                {uncounted.allowances.slice(0, 6).map((a, i) => (
                  <li key={i} className="flex items-baseline gap-2 text-[12px]" style={{ color: 'var(--text-2)' }}>
                    <span
                      className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold"
                      style={{ background: 'var(--surface)', color: 'var(--text-muted)' }}
                    >
                      {a.trade}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{a.description}</span>
                    <span className="mono shrink-0 font-semibold" style={{ color: 'var(--warn)' }}>
                      +{formatCurrency(a.now)}
                    </span>
                  </li>
                ))}
                {uncounted.allowances.length > 6 && (
                  <li className="text-[11px]" style={{ color: 'var(--text-subtle)' }}>
                    …and {uncounted.allowances.length - 6} more
                  </li>
                )}
              </ul>

              <button
                onClick={applyReconciliation}
                className="btn btn-primary btn-sm mt-3"
              >
                {uncounted.allowances.length > 0
                  ? 'Count these as lump-sum allowances'
                  : 'Recalculate line totals'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Line items table */}
      <div className="card overflow-hidden p-0">
        <div className="card-head flex items-center justify-between">
          <h2 className="card-title">Line Items</h2>
          <div className="flex items-center gap-4 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            <span>Subtotal: <span className="font-semibold" style={{ color: 'var(--navy)' }}>{formatCurrency(subtotal)}</span></span>
          </div>
        </div>

        <LineItemGrid
          items={lineItems}
          onChange={next => { setLineItems(next); markDirty(); }}
          tradeOptions={tradeOptions}
          readOnly={isLocked}
          defaultTrade={trades[0]}
        />

        {/* Totals — markup then margin, matching lib/estimate-math */}
        <div className="flex justify-end px-4 py-3" style={{ borderTop: '2px solid var(--border)' }}>
          <dl className="w-full max-w-[340px] space-y-1.5 text-[13px]">
            <TotalRow label="Subtotal" value={formatCurrency(subtotal)} />
            <TotalRow label={`Markup (${markup}%)`} value={formatCurrency(markupAmount)} />
            <TotalRow label="Subtotal + Markup" value={formatCurrency(subtotalWithMarkup)} dashed />
            <TotalRow label={`Margin (${margin}%)`} value={formatCurrency(marginAmount)} />
            <div
              className="flex items-center justify-between pt-2"
              style={{ borderTop: '2px solid var(--border)' }}
            >
              <dt className="text-[13px] font-bold" style={{ color: 'var(--text)' }}>Grand Total</dt>
              <dd className="mono text-[16px] font-bold" style={{ color: 'var(--navy)' }}>
                {formatCurrency(grandTotal)}
              </dd>
            </div>
          </dl>
        </div>
      </div>

      {/* Trade Cost Breakdown Widget */}
      {tradeEntries.length > 0 && (
        <div className="card overflow-hidden p-0">
          <div className="card-head">
            <h2 className="card-title">Cost by Trade</h2>
            <span className="label-mono">{tradeEntries.length} trades</span>
          </div>
          <div className="p-4">
            <div className="space-y-3">
              {tradeEntries.map(([trade, total]) => {
                const pct = subtotal > 0 ? (total / subtotal) * 100 : 0;
                return (
                  <div key={trade}>
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-[13px] font-medium" style={{ color: 'var(--text)' }}>{trade}</span>
                      <div className="flex items-center gap-3">
                        <span className="mono text-[12px]" style={{ color: 'var(--text-muted)' }}>
                          {pct.toFixed(1)}%
                        </span>
                        <span className="mono text-[13px] font-semibold" style={{ color: 'var(--navy)' }}>
                          {formatCurrency(total)}
                        </span>
                      </div>
                    </div>
                    <div className="h-2 rounded-full overflow-hidden" style={{ background: 'var(--surface-3)' }}>
                      <div
                        className="h-full rounded-full transition-[width] duration-300"
                        style={{ width: `${pct}%`, background: 'var(--orange)' }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
            <div
              className="mt-4 pt-3 flex justify-between text-[13px] font-semibold"
              style={{ borderTop: '1px solid var(--border)', color: 'var(--text)' }}
            >
              <span>Total (all trades)</span>
              <span className="mono" style={{ color: 'var(--navy)' }}>{formatCurrency(subtotal)}</span>
            </div>
          </div>
        </div>
      )}

      {/* Notes */}
      <div className="card p-4">
        <h2 className="card-title mb-2">Notes / Assumptions</h2>
        <textarea
          value={notes}
          onChange={e => { setNotes(e.target.value); markDirty(); }}
          rows={3}
          placeholder="Key assumptions, exclusions, qualifications…"
          className="w-full text-[13px] rounded border px-3 py-2 outline-none resize-none"
          style={{
            background: 'var(--surface)',
            borderColor: 'var(--border)',
            color: 'var(--text)',
          }}
        />
      </div>

      {/* Footer actions */}
      <div className="flex flex-wrap gap-2">
        <button onClick={handleSave} disabled={saving || isLocked} className="btn btn-primary flex items-center gap-1.5">
          {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
          {saving ? 'Saving…' : 'Save Changes'}
        </button>
        <a href={`/estimates/${estimateId}/print`} target="_blank" rel="noopener noreferrer" className="btn btn-ghost">
          Export PDF
        </a>
        {bidId && (
          <a href={`/proposals/new?bid=${bidId}&estimate=${estimateId}`} className="btn btn-accent flex items-center gap-1.5">
            Draft Proposal →
          </a>
        )}
        {bidId && (
          <a href={`/bids/${bidId}`} className="btn btn-ghost">View Bid</a>
        )}
      </div>
    </div>
  );
}

function TotalRow({ label, value, dashed }: { label: string; value: string; dashed?: boolean }) {
  return (
    <div
      className="flex items-center justify-between py-1"
      style={dashed ? { borderTop: '1px dashed var(--border)' } : undefined}
    >
      <dt style={{ color: 'var(--text-muted)' }}>{label}</dt>
      <dd className="mono font-semibold" style={{ color: 'var(--navy)' }}>{value}</dd>
    </div>
  );
}
