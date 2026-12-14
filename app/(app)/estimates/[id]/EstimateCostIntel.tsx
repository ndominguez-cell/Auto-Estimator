'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, TrendingUp, Activity, Sparkles, ChevronRight } from 'lucide-react';
import { SCurveChart } from '@/components/charts/CostCharts';

const money = (n: number | null | undefined) =>
  n == null || !Number.isFinite(n) ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const pct = (n: number | null | undefined, d = 1) =>
  n == null || !Number.isFinite(n) ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(d)}%`;

const SEV_COLOR: Record<string, string> = { high: 'var(--bad)', watch: 'var(--warn)', info: 'var(--info)' };

export default function EstimateCostIntel({ estimateId }: { estimateId: string }) {
  const [variance, setVariance] = useState<any>(null);
  const [escalation, setEscalation] = useState<any>(null);
  const [scurve, setScurve] = useState<any>(null);
  const [shape, setShape] = useState('even');
  const [months, setMonths] = useState(6);
  const [recs, setRecs] = useState<any>(null);
  const [recsBusy, setRecsBusy] = useState(false);
  const [recsError, setRecsError] = useState<string | null>(null);

  useEffect(() => {
    fetch(`/api/estimates/${estimateId}/variance`).then((r) => r.ok && r.json()).then((j) => j && setVariance(j)).catch(() => {});
    fetch(`/api/estimates/${estimateId}/escalation`).then((r) => r.ok && r.json()).then((j) => j && setEscalation(j)).catch(() => {});
  }, [estimateId]);

  const loadScurve = useCallback(() => {
    fetch(`/api/estimates/${estimateId}/scurve?shape=${shape}&months=${months}`)
      .then((r) => r.ok && r.json()).then((j) => j && setScurve(j)).catch(() => {});
  }, [estimateId, shape, months]);
  useEffect(() => { loadScurve(); }, [loadScurve]);

  async function generateRecs() {
    setRecsBusy(true);
    setRecsError(null);
    try {
      const res = await fetch(`/api/estimates/${estimateId}/recommendations`, { method: 'POST' });
      const j = await res.json();
      if (!res.ok) setRecsError(j.error ?? 'Could not generate recommendations.');
      else setRecs(j);
    } catch {
      setRecsError('Request failed.');
    } finally {
      setRecsBusy(false);
    }
  }

  const flagged = (variance?.rows ?? []).filter((r: any) => r.status === 'evaluated' && r.severity !== 'ok');

  return (
    <div className="card p-4 mb-5">
      <div className="flex items-center gap-2 mb-3">
        <Activity size={15} style={{ color: 'var(--navy)' }} />
        <h2 className="card-title">Cost Intelligence</h2>
      </div>

      {/* Variance vs history */}
      <div className="mb-5">
        <div className="flex items-center gap-1.5 mb-2">
          <AlertTriangle size={13} style={{ color: 'var(--warn)' }} />
          <span className="font-mono text-[10.5px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>Variance vs your history</span>
        </div>
        {!variance ? (
          <p className="text-[12.5px]" style={{ color: 'var(--text-subtle)' }}>Checking…</p>
        ) : variance.evidenceCount === 0 ? (
          <p className="text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
            No cost history yet — import past actuals in Cost Intel to enable variance checks.
          </p>
        ) : flagged.length === 0 ? (
          <p className="text-[12.5px]" style={{ color: 'var(--ok)' }}>
            Every comparable line sits within your historical band ({variance.summary.evaluated} checked).
          </p>
        ) : (
          <ul className="space-y-1.5">
            {flagged.map((r: any) => (
              <li key={r.line} className="flex items-start gap-2 text-[12.5px]">
                <span className="mt-1.5 h-1.5 w-1.5 rounded-full shrink-0" style={{ background: SEV_COLOR[r.severity] }} />
                <span style={{ color: 'var(--text)' }}>
                  <span className="font-medium">L{r.line} {r.description}</span> — {money(r.unitPrice)} is{' '}
                  <span style={{ color: SEV_COLOR[r.severity] }}>{pct(r.deviationPct)} vs median {money(r.band.median)}</span>{' '}
                  <span style={{ color: 'var(--text-subtle)' }}>(band {money(r.band.low)}–{money(r.band.high)}, n={r.sampleSize})</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Material escalation */}
      <div className="mb-5">
        <div className="flex items-center gap-1.5 mb-2">
          <TrendingUp size={13} style={{ color: 'var(--navy)' }} />
          <span className="font-mono text-[10.5px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>Material escalation to start date</span>
        </div>
        {!escalation ? (
          <p className="text-[12.5px]" style={{ color: 'var(--text-subtle)' }}>Checking…</p>
        ) : !escalation.applicable ? (
          <p className="text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
            {escalation.reason === 'no_proposed_start_date' ? 'Set a proposed start date on the bid to project material escalation.' : 'Not applicable.'}
          </p>
        ) : !escalation.synced ? (
          <p className="text-[12.5px]" style={{ color: 'var(--text-muted)' }}>Sync material prices in Cost Intel to project escalation.</p>
        ) : (
          <div className="flex items-baseline gap-3 flex-wrap">
            <span className="text-[13px]" style={{ color: 'var(--text)' }}>
              Projected drift: <span className="font-semibold" style={{ color: escalation.totalDelta >= 0 ? 'var(--bad)' : 'var(--ok)' }}>
                {escalation.totalDelta >= 0 ? '+' : ''}{money(escalation.totalDelta)}
              </span>
              {' '}(×{escalation.blendedFactor?.toFixed(3)})
            </span>
            <span className="text-[11.5px]" style={{ color: 'var(--text-subtle)' }}>
              {escalation.window.from?.slice(0, 10)} → {escalation.window.to?.slice(0, 10)}
            </span>
          </div>
        )}
      </div>

      {/* S-curve cash flow */}
      <div className="mb-5">
        <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
          <span className="font-mono text-[10.5px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>Projected cash flow (S-curve)</span>
          <div className="flex items-center gap-2">
            <select value={shape} onChange={(e) => setShape(e.target.value)} className="rounded px-2 py-1 text-[12px]" style={{ background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--text)' }}>
              <option value="linear">Linear</option>
              <option value="even">Even S-curve</option>
              <option value="front">Front-loaded</option>
              <option value="back">Back-loaded</option>
            </select>
            <input type="number" min={1} max={60} value={months} onChange={(e) => setMonths(Math.max(1, Math.min(60, parseInt(e.target.value) || 1)))}
              className="w-16 rounded px-2 py-1 text-[12px]" style={{ background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--text)' }} />
            <span className="text-[11.5px]" style={{ color: 'var(--text-subtle)' }}>months</span>
          </div>
        </div>
        {scurve?.status === 'ok' ? (
          <>
            <SCurveChart points={scurve.points} total={scurve.total} />
            <p className="text-[11.5px] mt-1" style={{ color: 'var(--text-subtle)' }}>
              {money(scurve.total)} over {scurve.durationMonths} months · peak spend in month {scurve.peakMonth} ({money(scurve.peakPeriod)}).
              Planning forecast — not a comparison against actuals.
            </p>
          </>
        ) : (
          <p className="text-[12.5px]" style={{ color: 'var(--text-muted)' }}>Add a total to forecast cash flow.</p>
        )}
      </div>

      {/* AI recommendations */}
      <div>
        <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            <Sparkles size={13} style={{ color: 'var(--navy)' }} />
            <span className="font-mono text-[10.5px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>AI recommendations</span>
          </div>
          <button onClick={generateRecs} disabled={recsBusy} className="btn btn-ghost btn-sm flex items-center gap-1.5">
            <Sparkles size={12} />
            {recsBusy ? 'Analyzing…' : recs ? 'Re-analyze' : 'Analyze estimate'}
          </button>
        </div>
        {recsError && <p className="text-[12.5px]" style={{ color: 'var(--bad)' }}>{recsError}</p>}
        {recs && (
          <div>
            {recs.headline && <p className="text-[13px] mb-2 font-medium" style={{ color: 'var(--text)' }}>{recs.headline}</p>}
            {(recs.recommendations ?? []).length === 0 ? (
              <p className="text-[12.5px]" style={{ color: 'var(--ok)' }}>No material concerns — the estimate looks consistent with your history.</p>
            ) : (
              <ul className="space-y-2">
                {recs.recommendations.map((rec: any, i: number) => (
                  <li key={i} className="rounded-md p-2.5" style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}>
                    <div className="flex items-center gap-2 mb-0.5">
                      <ChevronRight size={12} style={{ color: SEV_COLOR[rec.severity] ?? 'var(--text-muted)' }} />
                      <span className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>{rec.title}</span>
                      {rec.estimated_impact_usd != null && (
                        <span className="ml-auto font-mono text-[11.5px] font-semibold" style={{ color: 'var(--text-2)' }}>{money(rec.estimated_impact_usd)}</span>
                      )}
                    </div>
                    <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>{rec.rationale}</p>
                    <p className="text-[12.5px] mt-1" style={{ color: 'var(--text-2)' }}><span className="font-medium">Action:</span> {rec.suggested_action}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {!recs && !recsError && (
          <p className="text-[12.5px]" style={{ color: 'var(--text-subtle)' }}>
            Grounded in your variance bands, material indices, and cost models — no invented numbers.
          </p>
        )}
      </div>
    </div>
  );
}
