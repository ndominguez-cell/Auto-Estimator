'use client';

import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import {
  Search,
  Loader2,
  CheckCircle2,
  AlertCircle,
  ExternalLink,
  FileText,
  ChevronDown,
  ChevronUp,
  Save,
} from 'lucide-react';

interface PlanFinderReport {
  result: 'Found complete docs' | 'Partial docs' | 'Gated only' | 'Not found';
  plans_url: string | null;
  confidence: 'high' | 'medium' | 'low';
  sources_checked: { url: string; status: string; notes?: string }[];
  search_queries_tried: string[];
  document_checklist: {
    drawings: string;
    specifications: string;
    addenda: string;
    bid_form: string;
  };
  recommended_next_step: string;
  notes: string;
  auto_saved?: boolean;
  error?: string;
}

interface PlanSearchUsage {
  model: string;
  api_calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}

interface PlanSearchJob {
  id: string;
  bid_id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  result: PlanFinderReport | null;
  usage: PlanSearchUsage | null;
  error_message: string | null;
}

const RESULT_STYLES: Record<string, { box: CSSProperties; badge: CSSProperties; icon: ReactNode }> = {
  'Found complete docs': {
    box: { background: 'var(--ok-soft)', borderColor: 'var(--ok)', color: 'var(--text)' },
    badge: { background: 'var(--ok-soft)', color: 'var(--ok)' },
    icon: <CheckCircle2 size={14} style={{ color: 'var(--ok)' }} />,
  },
  'Partial docs': {
    box: { background: 'var(--warn-soft)', borderColor: 'var(--warn)', color: 'var(--text)' },
    badge: { background: 'var(--warn-soft)', color: 'var(--warn)' },
    icon: <AlertCircle size={14} style={{ color: 'var(--warn)' }} />,
  },
  'Gated only': {
    box: { background: 'var(--orange-soft)', borderColor: 'var(--orange)', color: 'var(--text)' },
    badge: { background: 'var(--orange-soft)', color: 'var(--orange-ink)' },
    icon: <AlertCircle size={14} style={{ color: 'var(--orange)' }} />,
  },
  'Not found': {
    box: { background: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text)' },
    badge: { background: 'var(--surface-3)', color: 'var(--text-muted)' },
    icon: <AlertCircle size={14} style={{ color: 'var(--text-muted)' }} />,
  },
};

const STATUS_COLOR: Record<string, string> = {
  found: 'var(--ok)',
  current: 'var(--ok)',
  missing: 'var(--bad)',
  unknown: 'var(--text-subtle)',
};

const POLL_INTERVAL_MS = 2500;
const RETRY_INTERVAL_MS = 4000;

function failureReport(error: string): PlanFinderReport {
  return {
    result: 'Not found',
    plans_url: null,
    confidence: 'low',
    sources_checked: [],
    search_queries_tried: [],
    document_checklist: {
      drawings: 'unknown',
      specifications: 'unknown',
      addenda: 'unknown',
      bid_form: 'unknown',
    },
    recommended_next_step: '',
    notes: '',
    error,
  };
}

function formatNumber(value: number) {
  return new Intl.NumberFormat().format(value);
}

export default function FindPlansButton({
  bidId,
  hasPlansLink,
}: {
  bidId: string;
  hasPlansLink: boolean;
}) {
  const router = useRouter();
  const [state, setState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const [report, setReport] = useState<PlanFinderReport | null>(null);
  const [usage, setUsage] = useState<PlanSearchUsage | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [savingUrl, setSavingUrl] = useState('');
  const refreshedJobId = useRef<string | null>(null);

  const applyJob = useCallback(
    (job: PlanSearchJob) => {
      if (job.status === 'queued' || job.status === 'running') {
        setState('loading');
        setJobId(job.id);
        setReport(null);
        setUsage(job.usage);
        return;
      }

      setJobId(null);
      setUsage(job.usage);
      setExpanded(true);

      if (job.status === 'succeeded' && job.result) {
        setState('done');
        setReport(job.result);
        if (job.result.auto_saved && refreshedJobId.current !== job.id) {
          refreshedJobId.current = job.id;
          router.refresh();
        }
        return;
      }

      setState('error');
      setReport(failureReport(job.error_message || 'Plan search did not complete. Please retry.'));
    },
    [router],
  );

  useEffect(() => {
    let cancelled = false;

    async function loadLatestJob() {
      try {
        const response = await fetch(`/api/bids/${bidId}/find-plans`, { cache: 'no-store' });
        if (!response.ok) return;
        const data = await response.json();
        if (!cancelled && data.job) applyJob(data.job);
      } catch {
        // Job recovery is best effort; the search button remains usable.
      }
    }

    void loadLatestJob();
    return () => {
      cancelled = true;
    };
  }, [applyJob, bidId]);

  useEffect(() => {
    if (!jobId) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function pollJob() {
      try {
        const response = await fetch(
          `/api/bids/${bidId}/find-plans?jobId=${encodeURIComponent(jobId!)}`,
          { cache: 'no-store' },
        );
        if (!response.ok) throw new Error('Could not check search status');

        const data = await response.json();
        if (cancelled || !data.job) return;
        applyJob(data.job);

        if (data.job.status === 'queued' || data.job.status === 'running') {
          timer = setTimeout(pollJob, POLL_INTERVAL_MS);
        }
      } catch {
        if (!cancelled) timer = setTimeout(pollJob, RETRY_INTERVAL_MS);
      }
    }

    timer = setTimeout(pollJob, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [applyJob, bidId, jobId]);

  async function handleFind() {
    setState('loading');
    setReport(null);
    setUsage(null);
    setExpanded(false);

    try {
      const response = await fetch(`/api/bids/${bidId}/find-plans`, { method: 'POST' });
      const data = await response.json();
      if (!response.ok || !data.job) {
        throw new Error(data.error || 'Search could not be started');
      }
      applyJob(data.job);
    } catch (error: unknown) {
      setState('error');
      setJobId(null);
      setReport(
        failureReport(error instanceof Error ? error.message : 'Search could not be started'),
      );
      setExpanded(true);
    }
  }

  async function saveUrl(url: string) {
    setSavingUrl(url);
    try {
      const response = await fetch(`/api/bids/${bidId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plans_link: url }),
      });
      if (!response.ok) throw new Error('Could not save the plan link');
      setReport((current) => (current ? { ...current, auto_saved: true } : current));
      router.refresh();
    } catch (error: unknown) {
      setState('error');
      setReport(
        failureReport(error instanceof Error ? error.message : 'Could not save the plan link'),
      );
    } finally {
      setSavingUrl('');
    }
  }

  const resultStyle = report?.result
    ? RESULT_STYLES[report.result] ?? RESULT_STYLES['Not found']
    : null;

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={handleFind}
          disabled={state === 'loading'}
          className="btn btn-primary btn-sm flex items-center gap-1.5 disabled:opacity-60"
        >
          {state === 'loading' ? (
            <Loader2 size={13} className="animate-spin" />
          ) : (
            <Search size={13} />
          )}
          {state === 'loading'
            ? 'Searching public sources…'
            : hasPlansLink
              ? 'Search for More Plans'
              : 'Find Plans Online'}
        </button>

        {(state === 'done' || state === 'error') && report && (
          <button
            onClick={() => setExpanded((current) => !current)}
            className="flex items-center gap-1 text-xs font-semibold transition-colors hover:text-[var(--orange)]"
            style={{ color: 'var(--text-muted)' }}
          >
            {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            {expanded ? 'Hide results' : 'Show results'}
          </button>
        )}
      </div>

      {state === 'loading' && (
        <div className="mt-2 rounded-lg border px-3 py-2 text-[11px]" style={{ background: 'var(--info-soft)', borderColor: 'var(--info)', color: 'var(--text)' }}>
          <p className="font-semibold">Search is running in the background.</p>
          <p className="mt-0.5">
            You can leave this page. Returning will reconnect to this same search instead of
            starting another model run.
          </p>
        </div>
      )}

      {state !== 'idle' && state !== 'loading' && report && expanded && (
        <div
          className="mt-3 rounded-xl border p-4 text-sm"
          style={resultStyle?.box ?? { background: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
        >
          <div className="mb-3 flex items-center gap-2">
            {resultStyle?.icon}
            <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={resultStyle?.badge}>
              {report.result}
            </span>
            <span
              className="ml-auto text-[10px] font-semibold"
              style={{
                color: report.confidence === 'high'
                  ? 'var(--ok)'
                  : report.confidence === 'medium'
                    ? 'var(--warn)'
                    : 'var(--text-subtle)',
              }}
            >
              {report.confidence} confidence
            </span>
          </div>

          {report.error && <p className="mb-3 text-xs" style={{ color: 'var(--bad)' }}>{report.error}</p>}

          {report.plans_url && (
            <div className="mb-3 rounded-lg border p-3" style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}>
              <p className="label-mono mb-1.5">
                Plans URL Found
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={report.plans_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex min-w-0 flex-1 items-center gap-1 truncate text-xs font-semibold text-[#e87722] hover:underline"
                >
                  <ExternalLink size={11} />
                  {report.plans_url}
                </a>
                {!hasPlansLink && !report.auto_saved && (
                  <button
                    onClick={() => saveUrl(report.plans_url!)}
                    disabled={!!savingUrl}
                    className="btn btn-primary btn-sm flex shrink-0 items-center gap-1 disabled:opacity-60"
                  >
                    {savingUrl ? (
                      <Loader2 size={10} className="animate-spin" />
                    ) : (
                      <Save size={10} />
                    )}
                    Save to Bid
                  </button>
                )}
                {(report.auto_saved || hasPlansLink) && (
                  <span className="text-[10px] font-bold" style={{ color: 'var(--ok)' }}>Saved</span>
                )}
              </div>
            </div>
          )}

          {report.document_checklist && (
            <div className="mb-3">
              <p className="label-mono mb-1.5">
                Document Status
              </p>
              <div className="grid grid-cols-2 gap-1">
                {Object.entries(report.document_checklist).map(([document, status]) => (
                  <div key={document} className="flex items-center gap-1.5 text-[11px]">
                    <FileText size={10} className="shrink-0" style={{ color: 'var(--text-subtle)' }} />
                    <span className="capitalize" style={{ color: 'var(--text-2)' }}>{document.replace('_', ' ')}</span>
                    <span
                      className="ml-auto font-bold"
                      style={{ color: STATUS_COLOR[status] ?? 'var(--text-subtle)' }}
                    >
                      {status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {report.sources_checked && report.sources_checked.length > 0 && (
            <div className="mb-3">
              <p className="label-mono mb-1.5">
                Sources Checked
              </p>
              <div className="space-y-1">
                {report.sources_checked.map((source, index) => (
                  <div key={`${source.url}-${index}`} className="flex items-start gap-2 text-[11px]">
                    <span
                      className="shrink-0 font-bold"
                      style={{
                        color: source.status === 'useful'
                          ? 'var(--ok)'
                          : source.status === 'gated'
                            ? 'var(--warn)'
                            : 'var(--text-subtle)',
                      }}
                    >
                      {source.status === 'useful' ? '✓' : source.status === 'gated' ? 'Gated' : '—'}
                    </span>
                    <span className="truncate" style={{ color: 'var(--text-muted)' }}>{source.url}</span>
                    {source.notes && (
                      <span className="shrink-0" style={{ color: 'var(--text-subtle)' }}>· {source.notes}</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {report.recommended_next_step && (
            <div className="mt-2 border-t pt-2" style={{ borderColor: 'var(--border)' }}>
              <p className="label-mono mb-0.5">
                Recommended Next Step
              </p>
              <p className="text-xs" style={{ color: 'var(--text-2)' }}>{report.recommended_next_step}</p>
            </div>
          )}

          {report.notes && report.notes !== 'null' && (
            <p className="mt-2 text-[11px] italic" style={{ color: 'var(--text-muted)' }}>{report.notes}</p>
          )}

          {usage && (
            <p className="mt-3 border-t pt-2 text-[10px]" style={{ borderColor: 'var(--border)', color: 'var(--text-subtle)' }}>
              This search used {formatNumber(usage.api_calls)} model call
              {usage.api_calls === 1 ? '' : 's'} · {formatNumber(usage.input_tokens)} input tokens ·{' '}
              {formatNumber(usage.output_tokens)} output tokens
            </p>
          )}
        </div>
      )}
    </div>
  );
}
