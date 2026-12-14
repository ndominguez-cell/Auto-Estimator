'use client';

import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, Mail } from 'lucide-react';

import { isJobActive, useBackgroundJobs } from '@/components/jobs/BackgroundJobsProvider';

export default function GmailImportButton() {
  const { jobs, startJob, getJob } = useBackgroundJobs();
  const [jobId, setJobId] = useState<string | null>(null);
  const [error, setError] = useState('');

  // Reconnect to a scan that is already running — started from another tab, or
  // before this page was reloaded — instead of offering to start a second one.
  useEffect(() => {
    if (jobId) return;
    const running = jobs.find((job) => job.kind === 'gmail_detect_bids' && isJobActive(job));
    if (running) setJobId(running.id);
  }, [jobId, jobs]);

  const job = getJob(jobId);
  const running = isJobActive(job);
  const result = !running && job?.result ? job.result : null;
  const detectedCount = numberField(result, 'detected');
  const updatedCount = numberField(result, 'updated');
  const failedCount = numberField(result, 'failed');
  const failureReason = firstFailureReason(result);
  // A scan that saved nothing and failed its calls is not a success, even
  // though the job itself finished and reported the counts.
  const nothingSaved = failedCount > 0 && detectedCount === 0 && updatedCount === 0;

  async function handleImport() {
    setError('');
    try {
      const started = await startJob({ url: '/api/gmail/detect-bids' });
      setJobId(started.id);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Import failed');
    }
  }

  const message = error || (job && !running ? job.summary : '');
  const failed = !!error || job?.status === 'failed' || nothingSaved;

  return (
    <div className="flex items-center gap-2">
      {message && (
        <span className="flex max-w-[420px] flex-col gap-0.5 text-xs font-medium" style={{ color: failed ? 'var(--bad)' : 'var(--ok)' }}>
          <span className="flex items-center gap-1">
            {failed ? <AlertCircle size={12} className="shrink-0" /> : <CheckCircle2 size={12} className="shrink-0" />}
            {message}
          </span>
          {failureReason && (
            <span style={{ color: 'var(--warn)' }}>{failureReason}</span>
          )}
        </span>
      )}
      <button
        onClick={handleImport}
        disabled={running}
        className="btn btn-sm flex items-center gap-1.5 disabled:opacity-60"
        title={
          running
            ? 'Scanning in the background — you can keep working'
            : 'Scan Gmail inbox for new bid invitations'
        }
      >
        {running ? <Loader2 size={13} className="animate-spin" /> : <Mail size={13} />}
        {running ? 'Scanning in background…' : 'Import from Gmail'}
      </button>
    </div>
  );
}

function numberField(result: Record<string, unknown> | null, key: string): number {
  const value = result?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function firstFailureReason(result: Record<string, unknown> | null): string {
  const failures = result?.failures;
  if (!Array.isArray(failures) || !failures.length) return '';
  const first = failures[0];
  if (!first || typeof first !== 'object') return '';
  const reason = 'reason' in first && typeof first.reason === 'string' ? first.reason.trim() : '';
  if (!reason) return '';
  const subject = 'subject' in first && typeof first.subject === 'string' ? first.subject.trim() : '';
  const clipped = reason.length > 180 ? `${reason.slice(0, 179)}…` : reason;
  return subject ? `${subject}: ${clipped}` : clipped;
}
