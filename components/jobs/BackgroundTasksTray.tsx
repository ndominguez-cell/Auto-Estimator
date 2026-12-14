'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Activity, AlertCircle, CheckCircle2, Loader2, X } from 'lucide-react';

import { isJobActive, useBackgroundJobs, type BackgroundJob } from './BackgroundJobsProvider';

function elapsedLabel(job: BackgroundJob): string {
  const start = Date.parse(job.started_at ?? job.created_at);
  const end = job.finished_at ? Date.parse(job.finished_at) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '';
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function StatusIcon({ job }: { job: BackgroundJob }) {
  if (isJobActive(job)) {
    return <Loader2 size={13} className="animate-spin shrink-0" style={{ color: 'var(--navy)' }} />;
  }
  if (job.status === 'failed') {
    return <AlertCircle size={13} className="shrink-0" style={{ color: 'var(--bad)' }} />;
  }
  return <CheckCircle2 size={13} className="shrink-0" style={{ color: 'var(--ok)' }} />;
}

/**
 * Topbar view of everything running in the background. Because job state is
 * server-side, this stays accurate across navigation and reloads — the point
 * of the whole feature is that leaving a page never cancels the work.
 */
export default function BackgroundTasksTray() {
  const { visibleJobs, activeJobs, dismiss } = useBackgroundJobs();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  const activeCount = activeJobs.length;

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        className="icon-btn relative"
        title={activeCount > 0 ? `${activeCount} task${activeCount === 1 ? '' : 's'} running` : 'Background tasks'}
        aria-label="Background tasks"
      >
        {activeCount > 0 ? (
          <Loader2 size={15} className="animate-spin" style={{ color: 'var(--orange)' }} />
        ) : (
          <Activity size={15} />
        )}
        {activeCount > 0 && (
          <span
            className="absolute -top-0.5 -right-0.5 grid h-[14px] min-w-[14px] place-items-center rounded-full px-0.5 text-[9px] font-bold text-white"
            style={{ background: 'var(--orange)' }}
          >
            {activeCount > 9 ? '9+' : activeCount}
          </span>
        )}
      </button>

      {open && (
        <div
          className="absolute right-0 top-full z-20 mt-2 w-[330px] overflow-hidden rounded-lg border shadow-lg"
          style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          <div
            className="flex items-center justify-between border-b px-3 py-2"
            style={{ borderColor: 'var(--border)' }}
          >
            <span className="label-mono">Background Tasks</span>
            {activeCount > 0 && (
              <span className="text-[11px] font-semibold" style={{ color: 'var(--orange)' }}>
                {activeCount} running
              </span>
            )}
          </div>

          {visibleJobs.length === 0 ? (
            <p className="px-3 py-4 text-[12px]" style={{ color: 'var(--text-muted)' }}>
              Nothing running. AI takeoffs, re-analysis, plan searches, and Gmail scans keep going
              here after you leave the page that started them.
            </p>
          ) : (
            <ul className="max-h-[330px] overflow-y-auto">
              {visibleJobs.slice(0, 8).map((job) => (
                <li
                  key={job.id}
                  className="flex items-start gap-2 border-b px-3 py-2.5 last:border-b-0"
                  style={{ borderColor: 'var(--border)' }}
                >
                  <span className="mt-0.5">
                    <StatusIcon job={job} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p
                      className="truncate text-[12.5px] font-semibold"
                      style={{ color: 'var(--text)' }}
                    >
                      {job.label}
                    </p>
                    <p className="text-[11.5px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                      {job.summary}
                    </p>
                    <div className="mt-1 flex items-center gap-2">
                      <span className="text-[10.5px]" style={{ color: 'var(--text-subtle)' }}>
                        {elapsedLabel(job)}
                      </span>
                      {job.href && job.status === 'succeeded' && (
                        <Link
                          href={job.href}
                          onClick={() => setOpen(false)}
                          className="text-[11px] font-semibold hover:underline"
                          style={{ color: 'var(--orange)' }}
                        >
                          Open →
                        </Link>
                      )}
                    </div>
                  </div>
                  {!isJobActive(job) && (
                    <button
                      onClick={() => dismiss(job.id)}
                      className="shrink-0 transition-colors hover:text-[var(--text)]"
                      style={{ color: 'var(--text-subtle)' }}
                      aria-label="Dismiss"
                    >
                      <X size={12} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
