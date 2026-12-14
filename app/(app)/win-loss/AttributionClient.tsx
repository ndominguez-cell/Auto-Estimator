'use client';

import { useEffect, useState } from 'react';
import { Activity, FlaskConical, Info, Trophy } from 'lucide-react';

const pct = (n: number | null | undefined, d = 1) =>
  n == null || !Number.isFinite(n) ? '—' : `${n.toFixed(d)}%`;

/** Format a p-value the way a statistician would read it. */
const pValue = (p: number | null | undefined) => {
  if (p == null || !Number.isFinite(p)) return 'n/a';
  if (p < 0.001) return 'p < 0.001';
  return `p = ${p.toFixed(3)}`;
};

function ModelPanel({ model, title, blurb }: { model: any; title: string; blurb: string }) {
  if (!model) return null;

  if (model.status !== 'ok') {
    const reason: Record<string, string> = {
      insufficient_data: 'Not enough decided bids yet to test anything reliably.',
      no_variation: 'Every outcome in this sample is identical, so there is nothing to explain.',
      invalid_context: 'Missing the fields this model needs.',
      failed: 'The fit did not converge.',
    };
    return (
      <div className="card p-4">
        <h2 className="card-title mb-1">{title}</h2>
        <p className="text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
          {reason[model.status] ?? model.status}
          {model.sampleSize != null ? ` (${model.sampleSize} usable rows)` : ''}
        </p>
      </div>
    );
  }

  const significant = model.drivers.filter((d: any) => d.significant);

  return (
    <div className="card p-4">
      <div className="flex items-center gap-2 mb-1">
        <FlaskConical size={14} style={{ color: 'var(--navy)' }} />
        <h2 className="card-title">{title}</h2>
      </div>
      <p className="text-[11.5px] mb-3" style={{ color: 'var(--text-subtle)' }}>{blurb}</p>

      {/* Omnibus */}
      <div className="rounded-md p-2.5 mb-3" style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}>
        <p className="text-[12.5px]" style={{ color: 'var(--text)' }}>
          {model.omnibus.significant ? (
            <>
              These factors <span className="font-semibold" style={{ color: 'var(--ok)' }}>do</span> explain a real share of
              the variation — {pct(model.omnibus.r2 * 100)} of it, {pValue(model.omnibus.pValue)} on a likelihood-ratio test
              with {model.omnibus.df} degrees of freedom.
            </>
          ) : (
            <>
              None of these factors explains the variation to a statistically meaningful degree
              ({pValue(model.omnibus.pValue)}). What is driving it is something not captured here.
            </>
          )}
        </p>
        <p className="text-[11px] mt-1" style={{ color: 'var(--text-subtle)' }}>
          n = {model.sampleSize} · adjusted R² {model.omnibus.adjR2?.toFixed(3)} · AIC {model.models.full.aic} ·
          BIC {model.models.full.bic} · BIC keeps [{model.selection.bic.selected.join(', ') || 'nothing'}]
        </p>
      </div>

      {/* Drivers */}
      <div className="space-y-1.5">
        {model.drivers.map((driver: any) => (
          <div key={driver.driver} className="flex items-center gap-2">
            <span className="text-[12px] shrink-0 truncate" style={{ width: 118, color: 'var(--text)' }}>
              {driver.driver}
            </span>
            <div className="flex-1 rounded-sm overflow-hidden" style={{ height: 18, background: 'var(--bg)' }}>
              <div
                className="h-full"
                style={{
                  width: `${Math.max(1, driver.contributionPct ?? 0)}%`,
                  background: driver.significant ? 'var(--navy)' : 'var(--text-subtle)',
                  opacity: driver.significant ? 0.85 : 0.35,
                }}
              />
            </div>
            <span className="font-mono text-[11px] shrink-0 text-right" style={{ width: 44, color: 'var(--text-2)' }}>
              {pct(driver.contributionPct, 0)}
            </span>
            <span
              className="font-mono text-[10.5px] shrink-0 text-right"
              style={{ width: 74, color: driver.significant ? 'var(--ok)' : 'var(--text-subtle)' }}
            >
              {driver.df === 0 ? 'aliased' : pValue(driver.pValue)}
            </span>
          </div>
        ))}
      </div>

      <p className="text-[11px] mt-2" style={{ color: 'var(--text-subtle)' }}>
        Shares are an order-free Shapley decomposition of R², so they sum to the model&apos;s explanatory power. A driver
        marked <span style={{ color: 'var(--ok)' }}>significant</span> survives a likelihood-ratio test against the model
        without it; the greyed ones do not, and should not be acted on. &ldquo;Aliased&rdquo; means that driver duplicates another
        and carries no independent information.
      </p>

      {significant.length > 0 && (
        <div className="mt-3 pt-3" style={{ borderTop: '1px solid var(--border)' }}>
          <p className="text-[12.5px] font-medium mb-1" style={{ color: 'var(--text)' }}>
            What the coefficients say
          </p>
          <ul className="space-y-0.5">
            {model.coefficients
              .filter((c: any) => c.driver && significant.some((d: any) => d.driver === c.driver) && !c.aliased)
              .slice(0, 8)
              .map((c: any) => (
                <li key={c.term} className="text-[11.5px] flex justify-between gap-3" style={{ color: 'var(--text-muted)' }}>
                  <span className="truncate">{c.term}</span>
                  <span className="font-mono shrink-0" style={{ color: c.coefficient >= 0 ? 'var(--bad)' : 'var(--ok)' }}>
                    {c.coefficient >= 0 ? '+' : ''}
                    {c.coefficient.toFixed(4)}
                  </span>
                </li>
              ))}
          </ul>
        </div>
      )}

      {model.skipped?.length > 0 && (
        <p className="text-[11px] mt-2" style={{ color: 'var(--text-subtle)' }}>
          Left out for lack of data: {model.skipped.map((s: any) => s.driver).join(', ')}.
        </p>
      )}
    </div>
  );
}

/**
 * Workspace-level root-cause attribution.
 *
 * Answers "why do we lose?" with a test rather than an anecdote. The design
 * priority is that a NON-finding reads as clearly as a finding — the most
 * common failure of an analytics page is implying a pattern the data does not
 * support.
 */
export default function AttributionClient() {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch('/api/analytics/attribution')
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) setError(json.error ?? 'Could not load the analysis.');
        else setData(json);
      })
      .catch(() => setError('Request failed.'))
      .finally(() => setLoading(false));
  }, []);

  if (loading) {
    return <p className="text-[12.5px]" style={{ color: 'var(--text-subtle)' }}>Fitting models…</p>;
  }
  if (error) {
    return <p className="text-[12.5px]" style={{ color: 'var(--bad)' }}>{error}</p>;
  }

  const sizes = data?.sampleSizes ?? {};

  return (
    <div className="space-y-4">
      <div className="card p-4">
        <div className="flex items-center gap-2 mb-2">
          <Trophy size={15} style={{ color: 'var(--navy)' }} />
          <h2 className="card-title">Win / loss record</h2>
        </div>
        <div className="grid gap-2 grid-cols-2 lg:grid-cols-5">
          {[
            ['Decided bids', sizes.decidedBids],
            ['Won', sizes.wins],
            ['Lost', sizes.losses],
            ['Losses with the winning number', sizes.lossesWithKnownAward],
            ['Bids linked to an estimate', sizes.bidsLinkedToEstimates],
          ].map(([label, value]) => (
            <div key={String(label)} className="rounded-md p-2.5" style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}>
              <div className="font-mono text-[9.5px] uppercase tracking-wider mb-1" style={{ color: 'var(--text-subtle)' }}>
                {label}
              </div>
              <div className="text-[18px] font-semibold" style={{ color: 'var(--text)' }}>{String(value ?? 0)}</div>
            </div>
          ))}
        </div>
        {data?.guidance && (
          <div className="flex items-start gap-2 mt-3">
            <Info size={13} className="mt-0.5 shrink-0" style={{ color: 'var(--warn)' }} />
            <p className="text-[12.5px]" style={{ color: 'var(--text-muted)' }}>{data.guidance}</p>
          </div>
        )}
      </div>

      <ModelPanel
        model={data?.models?.pricingGap}
        title="Why our number was off"
        blurb="On bids we lost where the award is known, what predicts how far above the winner we were? Response is ln(our bid ÷ awarded)."
      />

      <ModelPanel
        model={data?.models?.outcome}
        title="What separates the bids we win"
        blurb="Across every decided bid, which factors actually move the odds of winning?"
      />

      {data?.models?.outcome?.note && (
        <div className="flex items-start gap-2">
          <Activity size={13} className="mt-0.5 shrink-0" style={{ color: 'var(--text-subtle)' }} />
          <p className="text-[11.5px]" style={{ color: 'var(--text-subtle)' }}>{data.models.outcome.note}</p>
        </div>
      )}
    </div>
  );
}
