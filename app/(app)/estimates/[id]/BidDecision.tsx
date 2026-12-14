'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Crosshair,
  Info,
  Landmark,
  RefreshCw,
  ShieldCheck,
  Target,
  TrendingDown,
} from 'lucide-react';
import {
  BidDecisionChart,
  CashExposureChart,
  CostDistributionChart,
  VarianceTornado,
  WinRateChart,
} from '@/components/charts/RiskCharts';

const money = (n: number | null | undefined) =>
  n == null || !Number.isFinite(n) ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const pct = (n: number | null | undefined, d = 1) =>
  n == null || !Number.isFinite(n) ? '—' : `${n.toFixed(d)}%`;
const pct01 = (n: number | null | undefined, d = 0) =>
  n == null || !Number.isFinite(n) ? '—' : `${(n * 100).toFixed(d)}%`;

const GRADE_COPY: Record<string, { label: string; color: string }> = {
  strong: { label: 'Strong evidence', color: 'var(--ok)' },
  moderate: { label: 'Moderate evidence', color: 'var(--ok)' },
  thin: { label: 'Thin evidence', color: 'var(--warn)' },
  assumption_only: { label: 'No cost history', color: 'var(--bad)' },
};

/** One headline figure. */
function Stat({
  label,
  value,
  sub,
  color,
  emphasis,
}: {
  label: string;
  value: string;
  sub?: string;
  color?: string;
  emphasis?: boolean;
}) {
  return (
    <div className="rounded-md p-2.5" style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}>
      <div className="font-mono text-[9.5px] uppercase tracking-wider mb-1" style={{ color: 'var(--text-subtle)' }}>
        {label}
      </div>
      <div
        className={emphasis ? 'text-[19px] font-semibold leading-tight' : 'text-[15px] font-semibold leading-tight'}
        style={{ color: color ?? 'var(--text)' }}
      >
        {value}
      </div>
      {sub && (
        <div className="text-[10.5px] mt-0.5" style={{ color: 'var(--text-subtle)' }}>
          {sub}
        </div>
      )}
    </div>
  );
}

/**
 * The bid decision surface.
 *
 * One control — the price — and every consequence updates: what it wins, what
 * it earns after the money actually arrives, and how likely the job is to lose
 * money. The point of putting them on one screen is that they cannot be
 * traded off against each other in separate tabs.
 */
export default function BidDecision({ estimateId }: { estimateId: string }) {
  const [data, setData] = useState<any>(null);
  const [reserve, setReserve] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Assumptions the estimator can move.
  const [months, setMonths] = useState(6);
  const [shape, setShape] = useState('front');
  const [estimateClass, setEstimateClass] = useState('class2');
  const [discountRate, setDiscountRate] = useState(0.12);
  const [retainagePct, setRetainagePct] = useState(0.1);
  const [paymentLagDays, setPaymentLagDays] = useState(45);
  const [showAssumptions, setShowAssumptions] = useState(false);

  // The price slider, as a multiple of the reference bid.
  const [priceRatio, setPriceRatio] = useState<number | null>(null);

  const query = useMemo(
    () =>
      new URLSearchParams({
        months: String(months),
        shape,
        class: estimateClass,
        discountRate: String(discountRate),
        retainagePct: String(retainagePct),
        paymentLagDays: String(paymentLagDays),
      }).toString(),
    [months, shape, estimateClass, discountRate, retainagePct, paymentLagDays]
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [optRes, resRes] = await Promise.all([
        fetch(`/api/estimates/${estimateId}/bid-optimizer?${query}`),
        fetch(`/api/estimates/${estimateId}/reserve?${query}`),
      ]);
      const opt = await optRes.json();
      const res = await resRes.json();
      if (!optRes.ok) setError(opt.error ?? 'Could not run the model.');
      else setData(opt);
      if (resRes.ok) setReserve(res);
    } catch {
      setError('Request failed.');
    } finally {
      setLoading(false);
    }
  }, [estimateId, query]);

  useEffect(() => {
    load();
  }, [load]);

  const optimizer = data?.optimizer;
  const hasOptimizer = optimizer?.status === 'ok';

  // Default the slider to the optimum the first time a model arrives.
  useEffect(() => {
    if (hasOptimizer && priceRatio === null && optimizer.optimum) {
      setPriceRatio(optimizer.optimum.priceRatio);
    }
  }, [hasOptimizer, optimizer, priceRatio]);

  const selected = useMemo(() => {
    if (!hasOptimizer || priceRatio === null) return null;
    return optimizer.curve.reduce((best: any, p: any) =>
      Math.abs(p.priceRatio - priceRatio) < Math.abs(best.priceRatio - priceRatio) ? p : best
    );
  }, [hasOptimizer, optimizer, priceRatio]);

  const useNpv = optimizer?.npv?.applicable ?? false;
  const profitKey = useNpv ? 'expectedNpvProfit' : 'expectedProfit';

  if (loading && !data) {
    return (
      <div className="card p-4 mb-5">
        <p className="text-[12.5px]" style={{ color: 'var(--text-subtle)' }}>
          Running the risk model…
        </p>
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

  if (data?.status === 'no_total') {
    return (
      <div className="card p-4 mb-5">
        <p className="text-[12.5px]" style={{ color: 'var(--text-muted)' }}>{data.reason}</p>
      </div>
    );
  }

  const quality = data?.cost?.quality;
  const grade = GRADE_COPY[quality?.grade] ?? GRADE_COPY.assumption_only;

  return (
    <div className="card p-4 mb-5">
      <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
        <div className="flex items-center gap-2">
          <Target size={15} style={{ color: 'var(--navy)' }} />
          <h2 className="card-title">Bid Decision</h2>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => setShowAssumptions((v) => !v)} className="btn btn-ghost btn-sm flex items-center gap-1.5">
            <Info size={12} />
            Assumptions
          </button>
          <button onClick={load} disabled={loading} className="btn btn-ghost btn-sm flex items-center gap-1.5">
            <RefreshCw size={12} />
            {loading ? 'Running…' : 'Re-run'}
          </button>
        </div>
      </div>
      <p className="text-[11.5px] mb-3" style={{ color: 'var(--text-subtle)' }}>
        {Number(data?.cost?.coefficientOfVariation) > 0
          ? `${Number(reserve?.inputs?.draws ?? 20000).toLocaleString()} simulated outcomes · `
          : ''}
        cost distribution, win probability from your own bid history, and cash value after retainage.
      </p>

      {/* ---------------- assumptions ---------------- */}
      {showAssumptions && (
        <div className="rounded-md p-3 mb-4 grid gap-3 sm:grid-cols-3" style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}>
          <label className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            Estimate class
            <select
              value={estimateClass}
              onChange={(e) => setEstimateClass(e.target.value)}
              className="mt-1 w-full rounded px-2 py-1 text-[12px]"
              style={{ background: 'var(--card)', border: '1px solid var(--border)', color: 'var(--text)' }}
            >
              <option value="class1">Class 1 — IFC drawings</option>
              <option value="class2">Class 2 — hard bid</option>
              <option value="class3">Class 3 — budget</option>
              <option value="class4">Class 4 — feasibility</option>
              <option value="class5">Class 5 — concept</option>
            </select>
          </label>
          <label className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            Duration (months)
            <input
              type="number"
              min={1}
              max={60}
              value={months}
              onChange={(e) => setMonths(Math.max(1, Math.min(60, parseInt(e.target.value) || 1)))}
              className="mt-1 w-full rounded px-2 py-1 text-[12px]"
              style={{ background: 'var(--card)', border: '1px solid var(--border)', color: 'var(--text)' }}
            />
          </label>
          <label className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            Spend curve
            <select
              value={shape}
              onChange={(e) => setShape(e.target.value)}
              className="mt-1 w-full rounded px-2 py-1 text-[12px]"
              style={{ background: 'var(--card)', border: '1px solid var(--border)', color: 'var(--text)' }}
            >
              <option value="front">Front-loaded (earthwork heavy)</option>
              <option value="even">Even S-curve</option>
              <option value="back">Back-loaded (paving heavy)</option>
              <option value="linear">Linear</option>
            </select>
          </label>
          <label className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            Cost of capital
            <input
              type="number"
              step={0.01}
              min={0}
              max={1}
              value={discountRate}
              onChange={(e) => setDiscountRate(Math.max(0, Math.min(1, parseFloat(e.target.value) || 0)))}
              className="mt-1 w-full rounded px-2 py-1 text-[12px]"
              style={{ background: 'var(--card)', border: '1px solid var(--border)', color: 'var(--text)' }}
            />
          </label>
          <label className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            Retainage
            <input
              type="number"
              step={0.01}
              min={0}
              max={0.5}
              value={retainagePct}
              onChange={(e) => setRetainagePct(Math.max(0, Math.min(0.5, parseFloat(e.target.value) || 0)))}
              className="mt-1 w-full rounded px-2 py-1 text-[12px]"
              style={{ background: 'var(--card)', border: '1px solid var(--border)', color: 'var(--text)' }}
            />
          </label>
          <label className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            Payment lag (days)
            <input
              type="number"
              min={0}
              max={365}
              value={paymentLagDays}
              onChange={(e) => setPaymentLagDays(Math.max(0, Math.min(365, parseInt(e.target.value) || 0)))}
              className="mt-1 w-full rounded px-2 py-1 text-[12px]"
              style={{ background: 'var(--card)', border: '1px solid var(--border)', color: 'var(--text)' }}
            />
          </label>
        </div>
      )}

      {/* ---------------- the decision ---------------- */}
      {hasOptimizer && selected ? (
        <>
          <div className="mb-3">
            <div className="flex items-baseline justify-between gap-3 flex-wrap mb-1.5">
              <div className="flex items-baseline gap-2">
                <span className="font-mono text-[10.5px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>
                  Bid price
                </span>
                <span className="text-[24px] font-semibold tabular-nums" style={{ color: 'var(--text)' }}>
                  {money(selected.price)}
                </span>
                <span className="text-[12px]" style={{ color: 'var(--text-subtle)' }}>
                  {selected.priceRatio.toFixed(3)}× your normal number · {pct(selected.marginPct)} margin
                </span>
              </div>
              {optimizer.optimum && (
                <button
                  onClick={() => setPriceRatio(optimizer.optimum.priceRatio)}
                  className="btn btn-ghost btn-sm flex items-center gap-1.5"
                >
                  <Crosshair size={12} />
                  Jump to optimum
                </button>
              )}
            </div>
            <input
              type="range"
              min={optimizer.curve[0].priceRatio}
              max={optimizer.curve[optimizer.curve.length - 1].priceRatio}
              step={0.001}
              value={priceRatio ?? 1}
              onChange={(e) => setPriceRatio(parseFloat(e.target.value))}
              className="w-full"
              style={{ accentColor: 'var(--orange)' }}
              aria-label="Bid price"
            />
          </div>

          <div className="grid gap-2 mb-4 grid-cols-2 lg:grid-cols-4">
            <Stat
              label="Win probability"
              value={pct01(selected.winProbability)}
              sub={`from ${data.historyCount} decided bids`}
              color="var(--navy)"
              emphasis
            />
            <Stat
              label={useNpv ? 'Expected profit (NPV)' : 'Expected profit'}
              value={money(selected[profitKey])}
              sub={`${money(useNpv ? selected.npvProfit : selected.nominalProfit)} if you win it`}
              color={selected[profitKey] >= 0 ? 'var(--ok)' : 'var(--bad)'}
              emphasis
            />
            <Stat
              label="Chance this job loses money"
              value={pct01(selected.probabilityOfLoss)}
              sub={`cost could exceed ${money(selected.price)}`}
              color={selected.probabilityOfLoss > 0.25 ? 'var(--bad)' : selected.probabilityOfLoss > 0.12 ? 'var(--warn)' : 'var(--ok)'}
              emphasis
            />
            <Stat
              label="Win AND lose money"
              value={pct01(selected.probabilityWinAndLose)}
              sub="the outcome that actually hurts"
              color={selected.probabilityWinAndLose > 0.12 ? 'var(--bad)' : 'var(--text)'}
              emphasis
            />
          </div>

          <BidDecisionChart
            curve={optimizer.curve}
            optimumPrice={optimizer.optimum?.price}
            selectedPrice={selected.price}
            useNpv={useNpv}
          />
          <div className="flex items-center gap-4 flex-wrap mb-4 text-[11px]" style={{ color: 'var(--text-subtle)' }}>
            <span className="flex items-center gap-1.5">
              <span className="inline-block w-4 h-0.5" style={{ background: 'var(--navy)' }} /> win probability
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block w-4 h-0.5" style={{ background: 'var(--ok)' }} /> expected profit{useNpv ? ' (NPV)' : ''}
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block w-4 h-0.5" style={{ background: 'var(--bad)' }} /> chance of losing money
            </span>
          </div>

          {/* ---------------- optimum callout ---------------- */}
          {optimizer.optimum && (
            <div className="rounded-md p-3 mb-4" style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}>
              <div className="flex items-start gap-2">
                <ShieldCheck size={14} className="mt-0.5 shrink-0" style={{ color: 'var(--ok)' }} />
                <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text)' }}>
                  Expected profit peaks at{' '}
                  <span className="font-semibold">{money(optimizer.optimum.price)}</span> — winning{' '}
                  {pct01(optimizer.optimum.winProbability)} of the time for{' '}
                  <span className="font-semibold" style={{ color: 'var(--ok)' }}>
                    {money(optimizer.optimum[profitKey])}
                  </span>{' '}
                  expected{useNpv ? ' NPV' : ''} profit.
                  {optimizer.atReference && Math.abs(optimizer.upliftVsReference ?? 0) > 1 && (
                    <>
                      {' '}Bidding your usual {money(optimizer.atReference.price)} instead returns{' '}
                      <span style={{ color: optimizer.atReference[profitKey] >= 0 ? 'var(--text-2)' : 'var(--bad)' }}>
                        {money(optimizer.atReference[profitKey])}
                      </span>
                      , a difference of{' '}
                      <span className="font-semibold" style={{ color: 'var(--ok)' }}>
                        {money(optimizer.optimum.upliftVsReference)}
                      </span>
                      .
                    </>
                  )}
                </p>
              </div>
              <div className="flex gap-4 flex-wrap mt-2 pl-6 text-[11.5px]" style={{ color: 'var(--text-subtle)' }}>
                <span>Break even at {money(optimizer.breakEvenPrice)}</span>
                <span>1-in-10 loss risk above {money(optimizer.tenPercentLossPrice)}</span>
                <span>
                  Competitors historically land {((optimizer.competitive.medianCompetitorRatio - 1) * 100).toFixed(1)}% off your number
                  (±{optimizer.competitive.spreadPct.toFixed(0)}%)
                </span>
              </div>
            </div>
          )}
        </>
      ) : (
        <div className="rounded-md p-3 mb-4" style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}>
          <div className="flex items-start gap-2">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" style={{ color: 'var(--warn)' }} />
            <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              No win/loss history yet, so the price side of the decision cannot be modelled. Mark bids Won or Lost — and
              record the awarded amount on the ones you lose — and this becomes a live win-probability curve. The cost
              distribution below works regardless.
            </p>
          </div>
        </div>
      )}

      {/* ---------------- cost distribution ---------------- */}
      {reserve?.status === 'ok' && (
        <div className="mb-4">
          <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
            <span className="font-mono text-[10.5px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>
              What this job will actually cost
            </span>
            <span className="text-[11px] px-1.5 py-0.5 rounded" style={{ color: grade.color, border: `1px solid ${grade.color}` }}>
              {grade.label} · {pct(quality?.evidenceCoveragePct, 0)} of value priced off history
            </span>
          </div>

          <div className="grid gap-2 mb-3 grid-cols-2 lg:grid-cols-4">
            <Stat label="Your estimate" value={money(reserve.baseTotal)} sub="line items as priced" />
            <Stat label="Expected cost" value={money(reserve.distribution.mean)} sub={`P50 ${money(reserve.distribution.percentiles.p50)}`} />
            <Stat
              label="P80 reserve"
              value={money(reserve.reserves.p80?.reserve)}
              sub={`${pct(reserve.reserves.p80?.reservePct)} · funded 4 times in 5`}
              color="var(--orange)"
            />
            <Stat
              label="Chance you come in at or under"
              value={pct01(reserve.distribution.probabilityAtOrUnderBase)}
              sub="at the estimate as written"
              color={reserve.distribution.probabilityAtOrUnderBase < 0.3 ? 'var(--bad)' : 'var(--text)'}
            />
          </div>

          <CostDistributionChart
            histogram={reserve.distribution.histogram}
            baseTotal={reserve.baseTotal}
            markers={[
              { value: reserve.distribution.percentiles.p50, label: 'P50', color: 'var(--text-2)' },
              { value: reserve.distribution.percentiles.p80, label: 'P80', color: 'var(--orange)' },
              { value: reserve.distribution.percentiles.p90, label: 'P90', color: 'var(--bad)' },
            ]}
          />

          {reserve.recommended && (
            <p className="text-[11.5px] mt-1" style={{ color: 'var(--text-subtle)' }}>
              Carry {money(reserve.recommended.contingency)} as contingency inside the estimate and{' '}
              {money(reserve.recommended.managementReserve)} as management reserve held above the line for the discrete
              risks below ({pct(reserve.recommended.managementSharePct, 0)} of the P80 reserve).
            </p>
          )}
          <p className="text-[11.5px] mt-1" style={{ color: 'var(--text-subtle)' }}>{quality?.note}</p>
        </div>
      )}

      {/* ---------------- where the risk comes from ---------------- */}
      {reserve?.status === 'ok' && reserve.drivers?.length > 0 && (
        <div className="mb-4">
          <div className="flex items-center gap-1.5 mb-2">
            <TrendingDown size={13} style={{ color: 'var(--navy)' }} />
            <span className="font-mono text-[10.5px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>
              Where the risk comes from
            </span>
          </div>
          <VarianceTornado drivers={reserve.drivers} />
          <p className="text-[11px] mt-1.5" style={{ color: 'var(--text-subtle)' }}>
            Exact share of total variance — these sum to 100%, so a driver at 30% genuinely owns 30% of your uncertainty.
          </p>
        </div>
      )}

      {/* ---------------- regional risks ---------------- */}
      {reserve?.status === 'ok' && reserve.regionalRisks?.length > 0 && (
        <details className="mb-4">
          <summary className="cursor-pointer font-mono text-[10.5px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>
            South-Central Texas risk register ({reserve.regionalRisks.length})
          </summary>
          <p className="text-[11.5px] mt-2 mb-2" style={{ color: 'var(--text-muted)' }}>
            Regional assumptions, not measurements. Each assumes the risk is <em>not</em> already carried in your unit
            prices — if you routinely price rock into trench excavation, that one is double counted and should be turned off.
          </p>
          <ul className="space-y-1.5">
            {reserve.regionalRisks.map((risk: any) => (
              <li key={risk.id} className="rounded-md p-2" style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}>
                <div className="flex items-baseline gap-2 flex-wrap">
                  <span className="text-[12.5px] font-medium" style={{ color: 'var(--text)' }}>{risk.label}</span>
                  <span className="font-mono text-[11px]" style={{ color: 'var(--warn)' }}>
                    {pct01(risk.probability)} likely
                  </span>
                  <span className="font-mono text-[11px]" style={{ color: 'var(--text-subtle)' }}>
                    {risk.impactRangePct.min}–{risk.impactRangePct.max}% of {money(risk.base)}
                  </span>
                  <span className="ml-auto font-mono text-[11.5px] font-semibold" style={{ color: 'var(--text-2)' }}>
                    {money(risk.expectedCost)} expected
                  </span>
                </div>
                <p className="text-[11.5px] mt-1 leading-relaxed" style={{ color: 'var(--text-muted)' }}>{risk.rationale}</p>
              </li>
            ))}
          </ul>
        </details>
      )}

      {/* ---------------- cash ---------------- */}
      {data?.evaluated?.valuation?.status === 'ok' && (
        <div className="mb-4">
          <div className="flex items-center gap-1.5 mb-2">
            <Landmark size={13} style={{ color: 'var(--navy)' }} />
            <span className="font-mono text-[10.5px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>
              What the money is really worth
            </span>
          </div>
          <div className="grid gap-2 mb-2 grid-cols-2 lg:grid-cols-4">
            <Stat label="Nominal margin" value={pct(data.evaluated.valuation.nominalMarginPct)} sub={money(data.evaluated.valuation.nominalProfit)} />
            <Stat
              label="After waiting to get paid"
              value={pct(data.evaluated.valuation.npvMarginPct)}
              sub={money(data.evaluated.valuation.npv)}
              color="var(--ok)"
            />
            <Stat
              label="Cost of carry"
              value={money(data.evaluated.valuation.carryCost)}
              sub={`${pct(data.evaluated.valuation.carryCostPct, 0)} of the margin`}
              color="var(--warn)"
            />
            <Stat
              label="Peak cash exposure"
              value={money(data.evaluated.peakCashExposure)}
              sub={`retainage held ${money(data.evaluated.retainageHeld)}`}
              color="var(--bad)"
            />
          </div>
          <CashExposureChart schedule={data.evaluated.schedule} />
          <p className="text-[11.5px] mt-1" style={{ color: 'var(--text-subtle)' }}>
            {pct(retainagePct * 100, 0)} retainage, paid {paymentLagDays} days after each pay app, financed at{' '}
            {pct(discountRate * 100, 0)}. IRR {data.evaluated.valuation.irr != null ? pct(data.evaluated.valuation.irr * 100) : '—'}
            {data.evaluated.valuation.mirr != null ? ` · MIRR ${pct(data.evaluated.valuation.mirr * 100)}` : ''}.
          </p>
        </div>
      )}

      {/* ---------------- win-rate reality check ---------------- */}
      {hasOptimizer && optimizer.empiricalWinCurve?.status === 'ok' && (
        <details className="mb-3">
          <summary className="cursor-pointer font-mono text-[10.5px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>
            Your actual win rate by markup ({optimizer.empiricalWinCurve.sampleSize} linked bids)
          </summary>
          <div className="mt-2">
            <WinRateChart points={optimizer.empiricalWinCurve.points} />
            <p className="text-[11.5px] mt-1" style={{ color: 'var(--text-subtle)' }}>
              Dots are your raw win rate per markup bucket, sized by how many bids sit in each. The line is the same data
              after PDE smoothing, which removes bucket noise without flattening a genuine drop-off. If the line and the
              dots disagree badly, trust the dots and get more history.
            </p>
          </div>
        </details>
      )}

      {/* ---------------- caveats ---------------- */}
      {hasOptimizer && optimizer.caveats?.length > 0 && (
        <ul className="space-y-1">
          {optimizer.caveats.map((caveat: string, i: number) => (
            <li key={i} className="flex items-start gap-1.5 text-[11.5px]" style={{ color: 'var(--text-subtle)' }}>
              <Info size={11} className="mt-0.5 shrink-0" />
              <span>{caveat}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
