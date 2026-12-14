'use client';

/**
 * Inline-SVG charts for the risk and bid-decision views.
 *
 * Same rules as CostCharts: no chart library, no external requests, every
 * colour from a CSS custom property so light and dark themes remap cleanly,
 * and a fixed viewBox with width 100% so they scale on a phone.
 */

const money0 = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

const moneyCompact = (n: number) => {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `$${Math.round(n / 1_000)}k`;
  return `$${Math.round(n)}`;
};

/* ------------------------------------------------------------------ *
 * Cost distribution with confidence markers
 * ------------------------------------------------------------------ */

/**
 * The Monte Carlo cost distribution, with the base estimate and each
 * confidence level marked on it. This is the single most informative picture
 * in the app: it shows at a glance how far right of the estimate the mass of
 * probability actually sits.
 */
export function CostDistributionChart({
  histogram,
  baseTotal,
  markers = [],
  height = 190,
}: {
  histogram: Array<{ from: number; to: number; count: number; density: number }>;
  baseTotal: number;
  markers?: Array<{ value: number; label: string; color?: string }>;
  height?: number;
}) {
  const width = 660;
  const padL = 6;
  const padR = 6;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padB;

  if (!histogram?.length) {
    return (
      <div className="grid place-items-center text-[12px]" style={{ height, color: 'var(--text-subtle)' }}>
        No distribution
      </div>
    );
  }

  const lo = histogram[0].from;
  const hi = histogram[histogram.length - 1].to;
  const span = hi - lo || 1;
  const x = (v: number) => padL + ((v - lo) / span) * plotW;
  const barW = plotW / histogram.length;

  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} role="img" aria-label="cost distribution">
      <defs>
        <linearGradient id="dist-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--navy)" stopOpacity="0.55" />
          <stop offset="100%" stopColor="var(--navy)" stopOpacity="0.12" />
        </linearGradient>
      </defs>

      {histogram.map((bin, i) => {
        const h = bin.density * (plotH - 8);
        return (
          <rect
            key={i}
            x={(padL + i * barW).toFixed(2)}
            y={(plotH - h).toFixed(2)}
            width={Math.max(1, barW - 0.6).toFixed(2)}
            height={Math.max(0, h).toFixed(2)}
            fill="url(#dist-fill)"
          />
        );
      })}

      {/* Base estimate — where the estimator's number sits in the distribution */}
      {baseTotal >= lo && baseTotal <= hi && (
        <g>
          <line
            x1={x(baseTotal)}
            x2={x(baseTotal)}
            y1={0}
            y2={plotH}
            stroke="var(--text-2)"
            strokeWidth="1.5"
            strokeDasharray="4 3"
            vectorEffect="non-scaling-stroke"
          />
          <text x={x(baseTotal) + 4} y={11} fontSize="9.5" fill="var(--text-2)" fontFamily="ui-monospace, monospace">
            BASE
          </text>
        </g>
      )}

      {markers
        .filter((m) => m.value >= lo && m.value <= hi)
        .map((m) => (
          <g key={m.label}>
            <line
              x1={x(m.value)}
              x2={x(m.value)}
              y1={0}
              y2={plotH}
              stroke={m.color ?? 'var(--orange)'}
              strokeWidth="1.5"
              vectorEffect="non-scaling-stroke"
            />
            <text
              x={x(m.value) + 4}
              y={24}
              fontSize="9.5"
              fill={m.color ?? 'var(--orange)'}
              fontFamily="ui-monospace, monospace"
            >
              {m.label}
            </text>
          </g>
        ))}

      <line x1={padL} x2={width - padR} y1={plotH} y2={plotH} stroke="var(--border)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      <text x={padL} y={height - 8} fontSize="10" fill="var(--text-subtle)" fontFamily="ui-monospace, monospace">
        {moneyCompact(lo)}
      </text>
      <text x={width - padR} y={height - 8} fontSize="10" fill="var(--text-subtle)" textAnchor="end" fontFamily="ui-monospace, monospace">
        {moneyCompact(hi)}
      </text>
    </svg>
  );
}

/* ------------------------------------------------------------------ *
 * Variance tornado
 * ------------------------------------------------------------------ */

/** Where the risk comes from, as exact shares of total variance. */
export function VarianceTornado({
  drivers,
  height = 20,
}: {
  drivers: Array<{ label: string; varianceSharePct: number | null; kind: string; expected: number }>;
  height?: number;
}) {
  const rows = drivers.filter((d) => (d.varianceSharePct ?? 0) > 0.5).slice(0, 9);
  if (!rows.length) {
    return <p className="text-[12.5px]" style={{ color: 'var(--text-subtle)' }}>No risk drivers to rank.</p>;
  }
  const max = Math.max(...rows.map((r) => r.varianceSharePct ?? 0), 1);
  const colorFor = (kind: string) =>
    kind === 'risk' ? 'var(--bad)' : kind === 'escalation' ? 'var(--warn)' : kind === 'weather' ? 'var(--info)' : 'var(--navy)';

  return (
    <div className="space-y-1">
      {rows.map((row) => (
        <div key={row.label} className="flex items-center gap-2">
          <span className="text-[11.5px] shrink-0 truncate" style={{ width: 150, color: 'var(--text-muted)' }} title={row.label}>
            {row.label}
          </span>
          <div className="flex-1 rounded-sm overflow-hidden" style={{ height, background: 'var(--bg)' }}>
            <div
              className="h-full rounded-sm"
              style={{
                width: `${Math.max(1, ((row.varianceSharePct ?? 0) / max) * 100)}%`,
                background: colorFor(row.kind),
                opacity: 0.85,
              }}
            />
          </div>
          <span className="font-mono text-[11px] shrink-0 text-right" style={{ width: 46, color: 'var(--text-2)' }}>
            {(row.varianceSharePct ?? 0).toFixed(1)}%
          </span>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Bid decision curve
 * ------------------------------------------------------------------ */

/**
 * The bid optimizer's core picture: win probability and expected profit
 * against price, with the optimum and the currently selected price marked.
 *
 * Two y-scales share the plot — probability on the left (0-1) and profit on
 * the right (scaled to its own range) — because the whole insight is where
 * the falling win curve crosses the rising margin, and that is only visible
 * when both are drawn together.
 */
export function BidDecisionChart({
  curve,
  optimumPrice,
  selectedPrice,
  useNpv = true,
  height = 220,
}: {
  curve: Array<{
    price: number;
    winProbability: number;
    expectedProfit: number;
    expectedNpvProfit: number;
    probabilityOfLoss: number;
  }>;
  optimumPrice?: number | null;
  selectedPrice?: number | null;
  useNpv?: boolean;
  height?: number;
}) {
  const width = 660;
  const padL = 6;
  const padR = 6;
  const padB = 24;
  const plotW = width - padL - padR;
  const plotH = height - padB;

  if (!curve?.length) {
    return <div className="grid place-items-center text-[12px]" style={{ height, color: 'var(--text-subtle)' }}>No curve</div>;
  }

  const profitKey = useNpv ? 'expectedNpvProfit' : 'expectedProfit';
  const lo = curve[0].price;
  const hi = curve[curve.length - 1].price;
  const span = hi - lo || 1;
  const x = (v: number) => padL + ((v - lo) / span) * plotW;

  const profits = curve.map((p) => p[profitKey] as number);
  const pMin = Math.min(...profits, 0);
  const pMax = Math.max(...profits, 1);
  const pSpan = pMax - pMin || 1;

  const yProb = (v: number) => plotH - v * plotH;
  const yProfit = (v: number) => plotH - ((v - pMin) / pSpan) * plotH;

  const path = (fn: (p: (typeof curve)[number]) => number) =>
    curve.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.price).toFixed(1)},${fn(p).toFixed(1)}`).join(' ');

  const zeroY = yProfit(0);

  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} role="img" aria-label="bid decision curve">
      <defs>
        <linearGradient id="profit-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--ok)" stopOpacity="0.25" />
          <stop offset="100%" stopColor="var(--ok)" stopOpacity="0" />
        </linearGradient>
      </defs>

      {/* Zero-profit line: everything below it loses money on average */}
      {pMin < 0 && (
        <line x1={padL} x2={width - padR} y1={zeroY} y2={zeroY} stroke="var(--bad)" strokeWidth="1" strokeDasharray="3 3" opacity="0.5" vectorEffect="non-scaling-stroke" />
      )}

      {/* Expected profit area + line */}
      <path d={`${path((p) => yProfit(p[profitKey] as number))} L${x(hi)},${zeroY} L${x(lo)},${zeroY} Z`} fill="url(#profit-fill)" />
      <path d={path((p) => yProfit(p[profitKey] as number))} fill="none" stroke="var(--ok)" strokeWidth="2.2" vectorEffect="non-scaling-stroke" />

      {/* Win probability */}
      <path d={path((p) => yProb(p.winProbability))} fill="none" stroke="var(--navy)" strokeWidth="1.8" vectorEffect="non-scaling-stroke" />

      {/* Probability this job loses money */}
      <path d={path((p) => yProb(p.probabilityOfLoss))} fill="none" stroke="var(--bad)" strokeWidth="1.4" strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />

      {optimumPrice != null && optimumPrice >= lo && optimumPrice <= hi && (
        <g>
          <line x1={x(optimumPrice)} x2={x(optimumPrice)} y1={0} y2={plotH} stroke="var(--ok)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
          <text x={x(optimumPrice) + 4} y={12} fontSize="9.5" fill="var(--ok)" fontFamily="ui-monospace, monospace">
            OPTIMUM
          </text>
        </g>
      )}

      {selectedPrice != null && selectedPrice >= lo && selectedPrice <= hi && (
        <line x1={x(selectedPrice)} x2={x(selectedPrice)} y1={0} y2={plotH} stroke="var(--orange)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      )}

      <line x1={padL} x2={width - padR} y1={plotH} y2={plotH} stroke="var(--border)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      <text x={padL} y={height - 7} fontSize="10" fill="var(--text-subtle)" fontFamily="ui-monospace, monospace">
        {moneyCompact(lo)}
      </text>
      <text x={width - padR} y={height - 7} fontSize="10" fill="var(--text-subtle)" textAnchor="end" fontFamily="ui-monospace, monospace">
        {moneyCompact(hi)}
      </text>
    </svg>
  );
}

/* ------------------------------------------------------------------ *
 * Cash-flow / exposure
 * ------------------------------------------------------------------ */

/** Running cash balance over the job — how deep the hole gets before payment. */
export function CashExposureChart({
  schedule,
  height = 150,
}: {
  schedule: Array<{ date: string; balance: number; amount: number; kind: string }>;
  height?: number;
}) {
  const width = 660;
  const padL = 6;
  const padR = 6;
  const padB = 22;
  const plotH = height - padB;
  const plotW = width - padL - padR;

  if (!schedule?.length) {
    return <div className="grid place-items-center text-[12px]" style={{ height, color: 'var(--text-subtle)' }}>No cash flows</div>;
  }

  const balances = schedule.map((s) => s.balance);
  const lo = Math.min(...balances, 0);
  const hi = Math.max(...balances, 0);
  const span = hi - lo || 1;
  const y = (v: number) => plotH - ((v - lo) / span) * plotH;
  const stepX = plotW / Math.max(1, schedule.length - 1);
  const zeroY = y(0);

  const line = schedule.map((s, i) => `${i === 0 ? 'M' : 'L'}${(padL + i * stepX).toFixed(1)},${y(s.balance).toFixed(1)}`).join(' ');
  const trough = schedule.reduce((worst, s) => (s.balance < worst.balance ? s : worst), schedule[0]);

  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} role="img" aria-label="cash exposure">
      <defs>
        <linearGradient id="exposure-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--bad)" stopOpacity="0.05" />
          <stop offset="100%" stopColor="var(--bad)" stopOpacity="0.28" />
        </linearGradient>
      </defs>
      <path d={`${line} L${padL + (schedule.length - 1) * stepX},${zeroY} L${padL},${zeroY} Z`} fill="url(#exposure-fill)" />
      <line x1={padL} x2={width - padR} y1={zeroY} y2={zeroY} stroke="var(--border)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      <path d={line} fill="none" stroke="var(--navy)" strokeWidth="2" vectorEffect="non-scaling-stroke" />

      <text x={padL} y={height - 6} fontSize="10" fill="var(--text-subtle)" fontFamily="ui-monospace, monospace">
        {schedule[0].date}
      </text>
      <text x={width - padR} y={height - 6} fontSize="10" fill="var(--text-subtle)" textAnchor="end" fontFamily="ui-monospace, monospace">
        {schedule[schedule.length - 1].date}
      </text>
      <text x={padL + 2} y={y(trough.balance) - 5} fontSize="10" fill="var(--bad)" fontFamily="ui-monospace, monospace">
        peak exposure {money0(trough.balance)}
      </text>
    </svg>
  );
}

/* ------------------------------------------------------------------ *
 * Win-rate reality check
 * ------------------------------------------------------------------ */

/**
 * Raw bucketed win rate against the PDE-smoothed curve. Bucket dots are sized
 * by how many bids they hold, so a 100% win rate resting on two jobs looks as
 * flimsy as it is.
 */
export function WinRateChart({
  points,
  height = 140,
}: {
  points: Array<{ priceRatio: number; bids: number; rawWinRate: number | null; smoothedWinRate: number | null }>;
  height?: number;
}) {
  const width = 660;
  const padL = 6;
  const padR = 6;
  const padB = 22;
  const plotH = height - padB;
  const plotW = width - padL - padR;

  const usable = points?.filter((p) => p.smoothedWinRate !== null) ?? [];
  if (usable.length < 2) {
    return <div className="grid place-items-center text-[12px]" style={{ height, color: 'var(--text-subtle)' }}>Not enough linked bid history</div>;
  }

  const lo = Math.min(...points.map((p) => p.priceRatio));
  const hi = Math.max(...points.map((p) => p.priceRatio));
  const span = hi - lo || 1;
  const x = (v: number) => padL + ((v - lo) / span) * plotW;
  const y = (v: number) => plotH - v * plotH;
  const maxBids = Math.max(...points.map((p) => p.bids), 1);

  const line = usable.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.priceRatio).toFixed(1)},${y(p.smoothedWinRate as number).toFixed(1)}`).join(' ');

  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} role="img" aria-label="win rate by markup">
      {[0.25, 0.5, 0.75].map((g) => (
        <line key={g} x1={padL} x2={width - padR} y1={y(g)} y2={y(g)} stroke="var(--border)" strokeWidth="0.7" opacity="0.6" vectorEffect="non-scaling-stroke" />
      ))}
      <path d={line} fill="none" stroke="var(--navy)" strokeWidth="2.2" vectorEffect="non-scaling-stroke" />
      {points
        .filter((p) => p.rawWinRate !== null)
        .map((p) => (
          <circle
            key={p.priceRatio}
            cx={x(p.priceRatio)}
            cy={y(p.rawWinRate as number)}
            r={3 + (p.bids / maxBids) * 4}
            fill="var(--orange)"
            opacity="0.55"
          />
        ))}
      <line x1={padL} x2={width - padR} y1={plotH} y2={plotH} stroke="var(--border)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      <text x={padL} y={height - 6} fontSize="10" fill="var(--text-subtle)" fontFamily="ui-monospace, monospace">
        {lo.toFixed(2)}x cost
      </text>
      <text x={width - padR} y={height - 6} fontSize="10" fill="var(--text-subtle)" textAnchor="end" fontFamily="ui-monospace, monospace">
        {hi.toFixed(2)}x cost
      </text>
    </svg>
  );
}
