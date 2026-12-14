'use client';

import { useEffect, useRef, useState } from 'react';
import { Upload, Loader2 } from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { isJobActive, JobStartError, useBackgroundJobs } from '@/components/jobs/BackgroundJobsProvider';
import { checkUploadBatch, describeStorageError, limitsLabel } from '@/lib/upload-limits.mjs';
import { discardUploads } from '@/lib/discard-uploads';
import { clearRetryRequest, createRetryRequest, loadRetryRequest, saveRetryRequest, shouldAbandonRequest } from '@/lib/durable-request.mjs';

interface Props {
  estimateId: string;
  bidId: string | null;
}

export default function EstimateUploadButton({ estimateId, bidId }: Props) {
  const { jobs, startJob, getJob } = useBackgroundJobs();
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [usedBytes, setUsedBytes] = useState(0);
  const retryScope = `paid-reanalyze:${estimateId}`;

  useEffect(() => {
    const pending = loadRetryRequest(sessionStorage, retryScope);
    if (pending) void resumePaidAttempt(pending);
    // A stable estimate id defines this request scope; startJob is context-stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryScope]);

  async function resumePaidAttempt(attempt: { body: string; storagePaths: readonly string[] }) {
    setUploading(true);
    try {
      const started = await startJob({
        url: `/api/estimates/${estimateId}/reanalyze`,
        serializedBody: attempt.body,
      });
      clearRetryRequest(sessionStorage, retryScope);
      setJobId(started.id);
    } catch (err: unknown) {
      const status = err instanceof JobStartError ? err.status : null;
      if (shouldAbandonRequest(status)) {
        clearRetryRequest(sessionStorage, retryScope);
        await discardUploads([...attempt.storagePaths]);
      }
      setError(err instanceof Error ? err.message : 'Analysis failed');
    } finally {
      setUploading(false);
      setProgress('');
    }
  }

  // Reconnect to an analysis already running for this estimate, so a reload
  // mid-run shows progress instead of inviting a duplicate model run.
  useEffect(() => {
    if (jobId) return;
    const running = jobs.find(
      (job) =>
        job.kind === 'estimate_reanalyze' && job.resource_id === estimateId && isJobActive(job),
    );
    if (running) setJobId(running.id);
  }, [estimateId, jobId, jobs]);

  useEffect(() => {
    const params = new URLSearchParams();
    if (bidId) params.set('bid_id', bidId);
    fetch(`/api/documents/usage?${params}`)
      .then(res => (res.ok ? res.json() : null))
      .then(data => setUsedBytes(typeof data?.usedBytes === 'number' ? data.usedBytes : 0))
      .catch(() => {});
  }, [bidId]);

  const job = getJob(jobId);
  const analyzing = isJobActive(job);

  // The page data is refreshed app-wide when a job finishes; this only has to
  // report the outcome on the button itself.
  useEffect(() => {
    if (!job || isJobActive(job)) return;
    if (job.status === 'failed') setError(job.error_message || 'Analysis failed');
    setJobId(null);
  }, [job]);

  async function handleFiles(incoming: File[]) {
    const valid = incoming.filter(f => f.type === 'application/pdf' || f.type.startsWith('image/'));
    if (!valid.length) { setError('Please select PDF or image files.'); return; }

    // 100MB per file, 1,000MB per project — the presign route enforces it
    // against what the project already holds; this just fails fast.
    const verdict = checkUploadBatch(valid, usedBytes, bidId ? 'This project' : 'Your unfiled documents');
    if (!verdict.ok) { setError(verdict.message); return; }

    setUploading(true);
    setError('');
    const storagePaths: string[] = [];
    const fileNames: string[] = [];

    for (let i = 0; i < valid.length; i++) {
      const file = valid[i];
      setProgress(`Uploading ${i + 1}/${valid.length}: ${file.name}`);
      try {
        const presignRes = await fetch('/api/estimates/presign', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: file.name, mimeType: file.type, size: file.size, bidId }),
        });
        if (!presignRes.ok) {
          const err = await presignRes.json().catch(() => ({}));
          throw new Error(err.error || 'Failed to get upload URL');
        }
        const { path, token } = await presignRes.json();

        const supabase = createClient();
        const { error: uploadErr } = await supabase.storage
          .from('documents')
          .uploadToSignedUrl(path, token, file, { contentType: file.type || 'application/octet-stream' });
        if (uploadErr) throw new Error(describeStorageError(uploadErr, file.name));

        storagePaths.push(path);
        fileNames.push(file.name);
      } catch (err: unknown) {
        // The re-analysis job never starts, so anything already uploaded is
        // stranded in storage: no document row, invisible in the library, and
        // still counted against the project's size limit.
        await discardUploads(storagePaths);
        setError(err instanceof Error ? err.message : 'Upload failed');
        setUploading(false);
        setProgress('');
        return;
      }
    }

    // Hand the takeoff to a background job: it outlives this page, so the user
    // can go work on another bid while the new plans are analyzed.
    const idempotencyKey = crypto.randomUUID();
    const attempt = createRetryRequest({
      idempotencyKey,
      storagePaths,
      body: { request_key: idempotencyKey, storage_paths: storagePaths, file_names: fileNames },
    });
    saveRetryRequest(sessionStorage, retryScope, attempt);
    await resumePaidAttempt(attempt);
  }

  const busy = uploading || analyzing;
  const busyLabel = uploading ? progress || 'Uploading…' : 'Analyzing in background…';

  return (
    <div className="relative">
      <button
        onClick={() => !busy && fileRef.current?.click()}
        disabled={busy}
        className="btn btn-ghost btn-sm flex items-center gap-1.5"
        title={
          analyzing
            ? 'Analysis is running in the background — you can leave this page'
            : busy
              ? busyLabel
              : `Upload additional plans — ${limitsLabel()}`
        }
      >
        {busy
          ? <><Loader2 size={13} className="animate-spin" /> {busyLabel}</>
          : <><Upload size={13} /> Upload Plans</>
        }
      </button>
      <input
        ref={fileRef}
        type="file"
        multiple
        accept=".pdf,image/*"
        className="hidden"
        onChange={e => handleFiles(Array.from(e.target.files ?? []))}
      />
      {error && (
        <div
          className="absolute top-full mt-1 right-0 text-[11px] rounded px-2 py-1 whitespace-nowrap z-10"
          style={{ background: 'var(--bad-soft)', color: 'var(--bad)', border: '1px solid var(--bad-soft)' }}
        >
          {error}
        </div>
      )}
    </div>
  );
}
