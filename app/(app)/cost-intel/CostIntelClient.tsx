'use client';

import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, TrendingUp, TrendingDown, Minus, Upload, Sigma, Info } from 'lucide-react';
import { TrendLine } from '@/components/charts/CostCharts';

interface IndexSeries {
  code: string;
  label: string;
  category: string;
  unit: string | null;
  source: string;
  latest: { period: string; value: number } | null;
  yoyPct: number | null;
  points: Array<{ period: string; value: number }>;
}

interface CerModel {
  trade: string;
  itemKey: string;
  unit: string;
  a: number;
  b: number;
  r2: number;
  sampleSize: number;
  scaleEffect: string;
  qtyRange: { min: number; max: number };
}

function fmtNum(n: number | null | undefined, digits = 2) {
  if (n == null || !Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function YoyChip({ pct }: { pct: number | null }) {
  if (pct == null) return <span className="font-mono text-[11px]" style={{ color: 'var(--text-subtle)' }}>no YoY</span>;
  const up = pct > 0.05;
  const down = pct < -0.05;
  const color = up ? 'var(--bad)' : down ? 'var(--ok)' : 'var(--text-muted)';
  const Icon = up ? TrendingUp : down ? TrendingDown : Minus;
  return (
    <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold" style={{ color }}>
      <Icon size={12} />
      {pct > 0 ? '+' : ''}{fmtNum(pct, 1)}% YoY
    </span>
  );
}

const SCALE_LABEL: Record<string, string> = {
  economies_of_scale: 'economies of scale',
  diseconomies_of_scale: 'diseconomies of scale',
  linear: 'roughly linear',
};

export default function CostIntelClient() {
  const [indices, setIndices] = useState<IndexSeries[]>([]);
  const [synced, setSynced] = useState(false);
  const [models, setModels] = useState<CerModel[]>([]);
  const [evidenceCount, setEvidenceCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [idxRes, cerRes] = await Promise.all([fetch('/api/indices'), fetch('/api/cost-models')]);
      if (idxRes.ok) {
        const j = await idxRes.json();
        setIndices(j.indices ?? []);
        setSynced(Boolean(j.synced));
      }
      if (cerRes.ok) {
        const j = await cerRes.json();
        setModels(j.models ?? []);
        setEvidenceCount(j.evidenceCount ?? 0);
      }
    } catch {
      setError('Could not load cost intelligence data.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function sync() {
    setSyncing(true);
    setError(null);
    try {
      const res = await fetch('/api/indices/refresh', { method: 'POST' });
      const j = await res.json();
      if (!res.ok) setError(j.error ?? 'Sync failed.');
      await load();
    } catch {
      setError('Sync request failed.');
    } finally {
      setSyncing(false);
    }
  }

  return (
    <div className="p-6 max-w-5xl mx-auto">
      <div className="flex items-start justify-between mb-1 flex-wrap gap-3">
        <div>
          <h1 className="text-[22px] font-semibold leading-tight" style={{ color: 'var(--text)' }}>Cost Intelligence</h1>
          <p className="text-[13px] mt-1" style={{ color: 'var(--text-muted)' }}>
            Material price trends, your historical cost models, and the evidence behind them — tuned for site work &amp; paving.
          </p>
        </div>
        <button onClick={sync} disabled={syncing} className="btn btn-ghost btn-sm flex items-center gap-1.5">
          <RefreshCw size={13} className={syncing ? 'animate-spin' : ''} />
          {syncing ? 'Syncing…' : 'Sync prices'}
        </button>
      </div>

      {error && (
        <div className="rounded-lg p-3 my-4 text-[13px]" style={{ background: 'var(--bad-soft)', color: 'var(--bad)' }}>{error}</div>
      )}

      {/* Material price indices */}
      <section className="mt-5">
        <h2 className="font-mono text-[11px] uppercase tracking-wider mb-3" style={{ color: 'var(--text-subtle)' }}>Material price indices</h2>
        {loading ? (
          <div className="text-[13px]" style={{ color: 'var(--text-subtle)' }}>Loading…</div>
        ) : !synced ? (
          <div className="card p-5 flex gap-3 items-start">
            <Info size={16} className="mt-0.5 shrink-0" style={{ color: 'var(--info)' }} />
            <div>
              <p className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>Price data not synced yet</p>
              <p className="text-[12.5px] mt-1 leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                The catalog is ready (asphalt binder, aggregate, diesel, ready-mix concrete, rebar) but no index values have been pulled.
                Click <span className="font-medium">Sync prices</span> to fetch the latest from BLS/EIA. Until then, estimate escalation is a safe no-op.
              </p>
            </div>
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {indices.map((s) => (
              <div key={s.code} className="card p-4">
                <div className="flex items-start justify-between gap-2 mb-2">
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-semibold truncate" style={{ color: 'var(--text)' }}>{s.label}</div>
                    <div className="font-mono text-[10.5px] uppercase tracking-wider mt-0.5" style={{ color: 'var(--text-subtle)' }}>{s.source}</div>
                  </div>
                  <YoyChip pct={s.yoyPct} />
                </div>
                <TrendLine points={s.points} />
                <div className="flex items-baseline justify-between mt-2">
                  <span className="font-mono text-[15px] font-semibold" style={{ color: 'var(--text)' }}>
                    {s.latest ? fmtNum(s.latest.value) : '—'}
                    {s.unit === 'usd_gal' && s.latest ? <span className="text-[11px] font-normal" style={{ color: 'var(--text-muted)' }}> $/gal</span> : null}
                  </span>
                  <span className="font-mono text-[11px]" style={{ color: 'var(--text-subtle)' }}>{s.latest?.period ?? 'no data'}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Parametric cost models */}
      <section className="mt-7">
        <div className="flex items-center gap-2 mb-3">
          <Sigma size={14} style={{ color: 'var(--navy)' }} />
          <h2 className="font-mono text-[11px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>
            Cost models learned from your history
          </h2>
        </div>
        {models.length === 0 ? (
          <div className="card p-5">
            <p className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>No models yet</p>
            <p className="text-[12.5px] mt-1 leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              A parametric model (cost = a × qty<sup>b</sup>) needs several past data points for the same item before it means anything.
              You have <span className="font-medium">{evidenceCount}</span> cost observation{evidenceCount === 1 ? '' : 's'} on file.
              Import your history below to start building models.
            </p>
          </div>
        ) : (
          <div className="card overflow-hidden">
            <table className="w-full text-[13px]">
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border)' }}>
                  {['Item', 'Model', 'Fit (R²)', 'Samples', 'Scale'].map((h) => (
                    <th key={h} className="text-left font-mono text-[10.5px] uppercase tracking-wider px-3 py-2" style={{ color: 'var(--text-subtle)' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {models.map((m, i) => (
                  <tr key={`${m.trade}-${m.itemKey}-${m.unit}`} style={i ? { borderTop: '1px solid var(--border)' } : undefined}>
                    <td className="px-3 py-2">
                      <div className="font-medium" style={{ color: 'var(--text)' }}>{m.itemKey.replace(/-/g, ' ')}</div>
                      <div className="text-[11px]" style={{ color: 'var(--text-subtle)' }}>{m.trade} · {m.unit}</div>
                    </td>
                    <td className="px-3 py-2 font-mono text-[12px]" style={{ color: 'var(--text-2)' }}>
                      {fmtNum(m.a)}·q<sup>{fmtNum(m.b)}</sup>
                    </td>
                    <td className="px-3 py-2 font-mono" style={{ color: m.r2 >= 0.8 ? 'var(--ok)' : 'var(--warn)' }}>{fmtNum(m.r2)}</td>
                    <td className="px-3 py-2 font-mono" style={{ color: 'var(--text-2)' }}>{m.sampleSize}</td>
                    <td className="px-3 py-2 text-[12px]" style={{ color: 'var(--text-muted)' }}>{SCALE_LABEL[m.scaleEffect] ?? m.scaleEffect}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ImportPanel onImported={load} />
    </div>
  );
}

function ImportPanel({ onImported }: { onImported: () => void }) {
  const [csv, setCsv] = useState('');
  const [sourceRef, setSourceRef] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [isError, setIsError] = useState(false);

  async function submit() {
    setBusy(true);
    setResult(null);
    setIsError(false);
    try {
      const res = await fetch('/api/cost-evidence/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceRef: sourceRef.trim() || 'manual-paste', csv }),
      });
      const j = await res.json();
      if (!res.ok) {
        setIsError(true);
        const issues = j.receipt?.issues?.length ? ` (${j.receipt.issues.length} issue${j.receipt.issues.length === 1 ? '' : 's'})` : '';
        setResult((j.error ?? 'Import failed.') + issues);
      } else {
        setResult(`Imported ${j.receipt.imported} row${j.receipt.imported === 1 ? '' : 's'}.`);
        setCsv('');
        onImported();
      }
    } catch {
      setIsError(true);
      setResult('Import request failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mt-7">
      <div className="flex items-center gap-2 mb-3">
        <Upload size={14} style={{ color: 'var(--navy)' }} />
        <h2 className="font-mono text-[11px] uppercase tracking-wider" style={{ color: 'var(--text-subtle)' }}>Import cost history</h2>
      </div>
      <div className="card p-4">
        <p className="text-[12.5px] mb-3 leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          Paste CSV from your past bids or supplier quotes. Header row with columns:
          <span className="font-mono text-[11.5px]" style={{ color: 'var(--text-2)' }}> trade, description, unit, quantity, unit_cost, observed_on</span>
          {' '}(optional: <span className="font-mono text-[11.5px]" style={{ color: 'var(--text-2)' }}>kind, region_code, confidence</span>). All-or-nothing: any invalid row blocks the batch.
        </p>
        <input
          value={sourceRef}
          onChange={(e) => setSourceRef(e.target.value)}
          placeholder="Source label (e.g. 2025-actuals.csv) — re-importing the same label overwrites"
          className="w-full rounded-md px-3 py-2 text-[13px] mb-2"
          style={{ background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--text)' }}
        />
        <textarea
          value={csv}
          onChange={(e) => setCsv(e.target.value)}
          rows={6}
          placeholder={'trade,description,unit,quantity,unit_cost,observed_on\nConcrete,Sidewalk 4 inch,SF,1200,9.75,2025-06-01\nAsphalt/Paving,HMA Type D,TON,850,96.50,2025-07-10'}
          className="w-full rounded-md px-3 py-2 text-[12.5px] font-mono"
          style={{ background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--text)' }}
        />
        <div className="flex items-center justify-between mt-3 gap-3">
          {result ? (
            <span className="text-[12.5px]" style={{ color: isError ? 'var(--bad)' : 'var(--ok)' }}>{result}</span>
          ) : <span />}
          <button onClick={submit} disabled={busy || !csv.trim()} className="btn btn-accent btn-sm flex items-center gap-1.5">
            <Upload size={13} />
            {busy ? 'Importing…' : 'Import evidence'}
          </button>
        </div>
      </div>
    </section>
  );
}
