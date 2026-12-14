'use client';

/**
 * Small, dependency-free inline-SVG charts for the Cost Intelligence views.
 * Theme-aware: all colors come from CSS custom properties so light/dark and the
 * app's palette remap cleanly. Responsive via a fixed viewBox + width:100%.
 */

interface Pt {
  period: string;
  value: number;
}

function extent(values: number[]): [number, number] {
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (min === max) return [min - 1, max + 1];
  const pad = (max - min) * 0.08;
  return [min - pad, max + pad];
}

/** Single-series trend line with a soft area fill. */
export function TrendLine({
  points,
  color = 'var(--navy)',
  height = 64,
  width = 240,
}: {
  points: Pt[];
  color?: string;
  height?: number;
  width?: number;
}) {
  if (!points || points.length < 2) {
    return (
      <div
        className="grid place-items-center text-[11px]"
        style={{ height, color: 'var(--text-subtle)' }}
      >
        Not enough data
      </div>
    );
  }
  const values = points.map((p) => p.value);
  const [lo, hi] = extent(values);
  const dx = width / (points.length - 1);
  const y = (v: number) => height - ((v - lo) / (hi - lo)) * height;
  const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${(i * dx).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const area = `${line} L${width},${height} L0,${height} Z`;
  const gid = `grad-${Math.round(y(values[0]))}-${points.length}`;

  return (
    <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" width="100%" height={height} role="img" aria-label="trend">
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.22" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gid})`} />
      <path d={line} fill="none" stroke={color} strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/**
 * S-curve: cumulative area/line with monthly cash-flow bars beneath. `points`
 * come straight from buildScurve (month, cumulative, period).
 */
export function SCurveChart({
  points,
  total,
  height = 200,
}: {
  points: Array<{ month: number; cumulative: number; period: number; periodEnd?: string | null }>;
  total: number;
  height?: number;
}) {
  const width = 640;
  const padL = 8;
  const padR = 8;
  const plotW = width - padL - padR;
  const barsH = height * 0.32;
  const lineH = height - barsH - 8;

  if (!points || points.length < 2 || !total) {
    return <div className="grid place-items-center text-[12px]" style={{ height, color: 'var(--text-subtle)' }}>No forecast</div>;
  }

  const n = points.length;
  const stepX = plotW / (n - 1);
  const maxPeriod = Math.max(...points.map((p) => p.period), 1);
  const cy = (v: number) => lineH - (v / total) * lineH;

  const cumLine = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${(padL + i * stepX).toFixed(1)},${cy(p.cumulative).toFixed(1)}`).join(' ');
  const cumArea = `${cumLine} L${padL + (n - 1) * stepX},${lineH} L${padL},${lineH} Z`;
  const barW = Math.max(2, (plotW / n) * 0.6);

  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} role="img" aria-label="cash-flow forecast">
      <defs>
        <linearGradient id="scurve-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--navy)" stopOpacity="0.20" />
          <stop offset="100%" stopColor="var(--navy)" stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* Cumulative curve */}
      <path d={cumArea} fill="url(#scurve-fill)" />
      <path d={cumLine} fill="none" stroke="var(--navy)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      {/* Monthly cash-flow bars */}
      <g transform={`translate(0, ${lineH + 8})`}>
        {points.slice(1).map((p, i) => {
          const h = (p.period / maxPeriod) * barsH;
          const x = padL + (i + 1) * stepX - barW / 2;
          return <rect key={p.month} x={x.toFixed(1)} y={(barsH - h).toFixed(1)} width={barW.toFixed(1)} height={Math.max(0, h).toFixed(1)} rx="1" fill="var(--orange)" opacity="0.85" />;
        })}
      </g>
    </svg>
  );
}
