'use client';

import { Suspense, useState, useRef, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Upload, FileText, Loader2, AlertCircle, Sparkles, Layers } from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import Link from 'next/link';
import TradeScopePicker from '@/components/ui/TradeScopePicker';
import { isJobActive, JobStartError, useBackgroundJobs } from '@/components/jobs/BackgroundJobsProvider';
import { DEFAULT_TRADE_SCOPE, FULL_PROJECT_SCOPE, normalizeTrades } from '@/lib/trades';
import { checkUploadBatch, describeStorageError, formatBytes, limitsLabel } from '@/lib/upload-limits.mjs';
import { discardUploads } from '@/lib/discard-uploads';
import { DEFAULT_TAKEOFF_SOURCE, normalizeTakeoffSource, resolveTakeoffModel, type TakeoffSource } from '@/lib/ai-models';
import { clearRetryRequest, createRetryRequest, isValidRequestId, loadRetryRequest, saveRetryRequest, shouldAbandonRequest } from '@/lib/durable-request.mjs';

type Step = 'upload' | 'uploading' | 'processing';
type BidDocument = { id: string; name: string; type: string; storage_path: string; file_size: number | null };

const READABLE_PLAN = /\.(pdf|png|jpe?g|webp|gif|heic)$/i;
// Ticked by default: the project's drawings and specs. Reports and other
// supporting files are listed but left for the user to opt into.
const DEFAULT_PICKED_TYPES = new Set(['plans', 'specs', 'addendum']);
type DurableAttempt = { version: number; idempotencyKey: string; body: string; storagePaths: readonly string[] };

function NewEstimateContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const bidId = searchParams.get('bid');
  const { jobs, startJob, getJob } = useBackgroundJobs();

  const [step, setStep] = useState<Step>('upload');
  const [files, setFiles] = useState<File[]>([]);
  const [estimateFile, setEstimateFile] = useState<File | null>(null);
  const [takeoffSource, setTakeoffSource] = useState<TakeoffSource>(DEFAULT_TAKEOFF_SOURCE);
  const [takeoffModel, setTakeoffModel] = useState<string | null>(null);
  const [bidIdInput, setBidIdInput] = useState(bidId ?? '');
  const [estimateName, setEstimateName] = useState('');
  const [dragging, setDragging] = useState(false);
  const [uploadProgress, setUploadProgress] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [usedBytes, setUsedBytes] = useState(0);
  const [bidDocs, setBidDocs] = useState<BidDocument[]>([]);
  const [pickedDocs, setPickedDocs] = useState<Set<string>>(new Set());
  const fileRef = useRef<HTMLInputElement>(null);
  const subscriptionImportRef = useRef<DurableAttempt | null>(null);
  const paidCreateRef = useRef<DurableAttempt | null>(null);
  const subscriptionScope = `subscription:${bidIdInput || 'unfiled'}`;
  const paidScope = `paid-create:${bidIdInput || 'unfiled'}`;

  useEffect(() => {
    subscriptionImportRef.current = loadRetryRequest(sessionStorage, subscriptionScope);
    paidCreateRef.current = loadRetryRequest(sessionStorage, paidScope);
  }, [subscriptionScope, paidScope]);

  function resetSubscriptionImport() {
    clearRetryRequest(sessionStorage, subscriptionScope);
    subscriptionImportRef.current = null;
  }

  // Reloading mid-run must not drop the takeoff back to an empty upload form:
  // adopt the takeoff already running so the page keeps waiting for it and
  // still opens the estimate when it lands.
  useEffect(() => {
    if (jobId) return;
    const running = jobs.find(job => job.kind === 'estimate_create' && isJobActive(job));
    if (running) {
      setJobId(running.id);
      setStep('processing');
    }
  }, [jobId, jobs]);

  // The takeoff runs server-side as a background job, so this page only
  // watches it. Leaving does not cancel it — the topbar task tray keeps
  // reporting, and the finished estimate is reachable from there too.
  const job = getJob(jobId);
  useEffect(() => {
    if (!job || isJobActive(job)) return;
    if (job.status === 'succeeded') {
      const estimateId = job.result?.estimate_id;
      router.push(typeof estimateId === 'string' ? `/estimates/${estimateId}` : '/estimates');
      return;
    }
    setError(job.error_message || 'Estimate generation failed');
    setJobId(null);
    setStep('upload');
  }, [job, router]);

  // Trade/scope: seeded from the workspace defaults (Settings → Estimating),
  // then freely added to for this one estimate.
  const [workspaceTrades, setWorkspaceTrades] = useState<string[]>(DEFAULT_TRADE_SCOPE);
  const [trades, setTrades] = useState<string[]>(DEFAULT_TRADE_SCOPE);

  useEffect(() => {
    fetch('/api/settings')
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (!data) return;
        const defaults = normalizeTrades(data.default_trades, DEFAULT_TRADE_SCOPE);
        setWorkspaceTrades(defaults);
        setTrades(defaults);
        setTakeoffSource(normalizeTakeoffSource(data.takeoff_source));
        setTakeoffModel(resolveTakeoffModel(data.takeoff_source, data.ai_models));
      })
      .catch(() => {});
  }, []);

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragging(false);
    const dropped = Array.from(e.dataTransfer.files).filter(f =>
      f.type === 'application/pdf' || f.type.startsWith('image/') || f.name.toLowerCase().endsWith('.json')
    );
    handleFileChange(dropped);
  }

  // What this project already holds, so the pre-check is measured against
  // reality rather than against an empty project.
  useEffect(() => {
    const params = new URLSearchParams();
    if (bidIdInput) params.set('bid_id', bidIdInput);
    fetch(`/api/documents/usage?${params}`)
      .then(res => (res.ok ? res.json() : null))
      .then(data => setUsedBytes(typeof data?.usedBytes === 'number' ? data.usedBytes : 0))
      .catch(() => {});
  }, [bidIdInput]);

  // Plans already uploaded to this bid, so the estimate can use them instead of
  // asking for the same files again. Debounced: the Bid ID box is typed into.
  useEffect(() => {
    const bid = bidIdInput.trim();
    if (!bid) { setBidDocs([]); setPickedDocs(new Set()); return; }
    let cancelled = false;
    const timer = setTimeout(() => {
      fetch(`/api/documents?bid_id=${encodeURIComponent(bid)}`)
        .then(res => (res.ok ? res.json() : null))
        .then(data => {
          if (cancelled) return;
          const seen = new Set<string>();
          const usable: BidDocument[] = [];
          // One entry per stored file: a file reused by an estimate has a row per estimate.
          for (const doc of (data?.documents ?? []) as BidDocument[]) {
            if (!READABLE_PLAN.test(doc.name) || seen.has(doc.storage_path)) continue;
            seen.add(doc.storage_path);
            usable.push(doc);
          }
          setBidDocs(usable);
          setPickedDocs(new Set(usable.filter(doc => DEFAULT_PICKED_TYPES.has(doc.type)).map(doc => doc.id)));
        })
        .catch(() => { if (!cancelled) { setBidDocs([]); setPickedDocs(new Set()); } });
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [bidIdInput]);

  function togglePickedDoc(id: string) {
    setPickedDocs(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  function handleFileChange(incoming: File[]) {
    const json = incoming.filter(file => file.name.toLowerCase().endsWith('.json'));
    const plans = incoming.filter(file => !file.name.toLowerCase().endsWith('.json'));
    if (json.length > 1) { setError('Choose one estimate.app.json file.'); return; }
    if (json.length) { resetSubscriptionImport(); setEstimateFile(json[0]); }
    // 100MB per file, 1,000MB per project. Checked against everything already
    // queued so a batch that only busts the project cap together is caught
    // here rather than halfway through the uploads.
    const verdict = checkUploadBatch(
      [...files, ...plans],
      usedBytes,
      bidIdInput ? 'This project' : 'Your unfiled documents',
    );
    if (!verdict.ok) { setError(verdict.message); return; }
    setError('');
    setFiles(prev => [...prev, ...plans]);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const subscription = takeoffSource === 'subscription';
    if (subscription && !estimateFile && !subscriptionImportRef.current) { setError('Choose the reconciled estimate.app.json file.'); return; }
    if (!subscription && files.length === 0 && pickedDocs.size === 0 && !paidCreateRef.current) {
      setError(bidDocs.length ? 'Tick at least one plan already on this bid, or upload a plan file.' : 'Please upload at least one plan file.');
      return;
    }
    if (trades.length === 0) { setError('Pick at least one trade to estimate.'); return; }
    setError('');

    let importedEstimate: unknown = null;
    if (subscription && !subscriptionImportRef.current) {
      try { importedEstimate = JSON.parse(await estimateFile!.text()); }
      catch { setError('estimate.app.json is not valid JSON.'); return; }
    }

    setStep('uploading');
    const pendingImport = subscription ? subscriptionImportRef.current : paidCreateRef.current;
    const storagePaths: string[] = pendingImport ? [...pendingImport.storagePaths] : [];
    const fileNames: string[] = [];

    for (let i = pendingImport ? files.length : 0; i < files.length; i++) {
      const file = files[i];
      setUploadProgress(`Uploading file ${i + 1} of ${files.length}: ${file.name}`);

      try {
        const presignRes = await fetch('/api/estimates/presign', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: file.name, mimeType: file.type, size: file.size, bidId: bidIdInput }),
        });
        if (!presignRes.ok) {
          const err = await presignRes.json();
          throw new Error(err.error || 'Failed to get upload URL');
        }
        const { path, token } = await presignRes.json();

        const supabase = createClient();
        const { error: uploadError } = await supabase.storage
          .from('documents')
          .uploadToSignedUrl(path, token, file, {
            contentType: file.type || 'application/octet-stream',
          });
        if (uploadError) throw new Error(describeStorageError(uploadError, file.name));

        storagePaths.push(path);
        fileNames.push(file.name);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Upload failed';
        // Nothing downstream will ever reference the files already uploaded —
        // the takeoff job never starts — so they would sit in storage
        // unreachable and still counted against the project's limit.
        await discardUploads(storagePaths);
        setError(message);
        setStep('upload');
        return;
      }
    }

    setUploadProgress('');

    if (subscription) {
      if (!subscriptionImportRef.current) {
        const idempotencyKey = crypto.randomUUID();
        subscriptionImportRef.current = createRetryRequest({
          idempotencyKey,
          storagePaths,
          body: {
            idempotency_key: idempotencyKey,
            estimate: importedEstimate,
            bid_id: bidIdInput || null,
            documents: storagePaths.map((storage_path, i) => ({
              storage_path,
              name: fileNames[i],
              mime_type: files[i].type,
              file_size: files[i].size,
            })).sort((a, b) => a.storage_path.localeCompare(b.storage_path)),
          },
        });
        saveRetryRequest(sessionStorage, subscriptionScope, subscriptionImportRef.current);
      }
      const attempt = subscriptionImportRef.current;
      try {
        let response: Response | null = null;
        for (let networkAttempt = 0; networkAttempt < 2; networkAttempt++) {
          try {
            response = await fetch('/api/estimates/import', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: attempt.body,
            });
          } catch {
            if (networkAttempt === 1) throw new Error('Import status is unknown. Retry to safely check the same import.');
            continue;
          }
          if (response.status < 500) break;
        }
        if (!response) throw new Error('Import status is unknown. Retry to safely check the same import.');
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          if (response.status >= 500) {
            throw new Error(data.error || 'Import status is unknown. Retry to safely check the same import.');
          }
          // A 4xx is definitive: the server did not ambiguously commit this body.
          clearRetryRequest(sessionStorage, subscriptionScope);
          subscriptionImportRef.current = null;
          await discardUploads([...attempt.storagePaths]);
          throw new Error(data.error || 'Import failed');
        }
        if (!isValidRequestId(data.estimate_id)) {
          throw new Error('Import status is unknown. Retry to safely check the same import.');
        }
        clearRetryRequest(sessionStorage, subscriptionScope);
        subscriptionImportRef.current = null;
        router.push(`/estimates/${data.estimate_id}`);
        return;
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : 'Import failed');
        setStep('upload');
        return;
      }
    }

    setStep('processing');

    if (!paidCreateRef.current) {
      const idempotencyKey = crypto.randomUUID();
      paidCreateRef.current = createRetryRequest({
        idempotencyKey,
        storagePaths,
        body: {
          request_key: idempotencyKey,
          storage_paths: storagePaths,
          file_names: fileNames,
          bid_id: bidIdInput,
          name: estimateName || `Estimate – ${new Date().toLocaleDateString()}`,
          trades,
          // Plans already on the bid. Omitted when none, so a plain upload is unchanged.
          ...(pickedDocs.size ? { existing_document_ids: Array.from(pickedDocs).sort() } : {}),
        },
      });
      saveRetryRequest(sessionStorage, paidScope, paidCreateRef.current);
    }
    const paidAttempt = paidCreateRef.current;
    try {
      const started = await startJob({
        url: '/api/estimates',
        serializedBody: paidAttempt.body,
      });
      clearRetryRequest(sessionStorage, paidScope);
      paidCreateRef.current = null;
      setJobId(started.id);
    } catch (err: unknown) {
      const status = err instanceof JobStartError ? err.status : null;
      if (shouldAbandonRequest(status)) {
        clearRetryRequest(sessionStorage, paidScope);
        paidCreateRef.current = null;
        await discardUploads([...paidAttempt.storagePaths]);
      }
      const message = err instanceof Error ? err.message : 'Estimate generation failed';
      setError(message);
      setStep('upload');
    }
  }

  if (step === 'uploading') {
    return (
      <div className="mx-auto w-full max-w-2xl px-7 pb-20 pt-6 flex flex-col items-center justify-center min-h-[60vh]">
        <Loader2 size={40} className="animate-spin mb-5" style={{ color: 'var(--navy)' }} />
        <h2 className="text-[18px] font-semibold mb-2" style={{ color: 'var(--text)' }}>Uploading Files…</h2>
        <p className="text-[13px] text-center max-w-md" style={{ color: 'var(--text-muted)' }}>{uploadProgress}</p>
      </div>
    );
  }

  if (step === 'processing') {
    return (
      <div className="mx-auto w-full max-w-2xl px-7 pb-20 pt-6 flex flex-col items-center justify-center min-h-[60vh]">
        <div className="relative mb-5">
          <Loader2 size={40} className="animate-spin" style={{ color: 'var(--navy)' }} />
          <Sparkles size={16} className="absolute -top-1 -right-1" style={{ color: 'var(--orange)' }} />
        </div>
        <h2 className="text-[18px] font-semibold mb-2" style={{ color: 'var(--text)' }}>Analyzing Plans…</h2>
        <p className="text-[13px] text-center max-w-md" style={{ color: 'var(--text-muted)' }}>
          The AI is reading your uploaded documents, identifying quantities across {trades.length} {trades.length === 1 ? 'trade' : 'trades'}, and building your line-item estimate.
        </p>
        <div
          className="mt-5 rounded-lg px-4 py-3 text-[12.5px] text-center max-w-md"
          style={{ background: 'var(--info-soft)', color: 'var(--info)' }}
        >
          <p className="font-semibold">This is running in the background.</p>
          <p className="mt-0.5">
            Go work on anything else — the task tray in the top bar tracks it, and the estimate
            opens here automatically when it&apos;s done.
          </p>
        </div>
        <div className="mt-4 flex gap-3">
          <Link href="/estimates" className="btn btn-ghost btn-sm">Back to Estimates</Link>
          <Link href="/bids" className="btn btn-ghost btn-sm">Go to Bids</Link>
        </div>
      </div>
    );
  }

  const defaultKeys = new Set(workspaceTrades.map(t => t.toLowerCase()));
  const addedTrades = trades.filter(t => !defaultKeys.has(t.toLowerCase()));

  return (
    <div className="mx-auto w-full max-w-2xl px-7 pb-20 pt-6">
      <Link href="/estimates" className="inline-flex items-center gap-1.5 text-[13px] mb-5 transition-colors" style={{ color: 'var(--text-muted)' }}>
        ← Estimates
      </Link>
      <h1 className="text-[28px] font-medium leading-tight mb-1" style={{ color: 'var(--text)' }}>New Estimate</h1>
      <p className="text-[13.5px] mb-2" style={{ color: 'var(--text-muted)' }}>
        {takeoffSource === 'subscription'
          ? 'Import a reconciled Claude Subscription takeoff, with optional plans for the document library.'
          : 'Use the plans already on this bid, or upload more — the AI will extract quantities and build a line-item estimate.'}
      </p>
      <p className="text-[13px] mb-6" style={{ color: 'var(--text-muted)' }}>
        <Link href={`/estimates/upload${bidIdInput ? `?bid=${encodeURIComponent(bidIdInput)}` : ''}`} style={{ color: 'var(--navy)' }}>
          Upload a takeoff from ChatGPT, Grok, Claude, or a spreadsheet
        </Link>
        {' '}instead of running it here.
      </p>

      <div className="mb-5 rounded px-3 py-2.5 text-[12.5px]" style={{
        background: takeoffSource === 'subscription' ? 'var(--ok-soft)' : 'var(--warn-soft)',
        color: takeoffSource === 'subscription' ? 'var(--ok)' : 'var(--warn)',
      }}>
        {takeoffSource === 'subscription'
          ? 'No API charge — processed externally with Claude Subscription.'
          : takeoffModel?.startsWith('gemini:')
            ? `Gemini takeoff on ${takeoffModel}. Plan sets up to 6 MB are inlined. Larger sets need OpenRouter credit, or use Upload Project.`
            : takeoffModel?.startsWith('nous:')
              ? 'Nous Portal cannot read plan drawings. Use Upload Project, or pick Gemini (up to 6 MB) or an OpenRouter model.'
              : `Paid API run — plan analysis on ${takeoffModel ?? 'the AI Takeoff model'} uses that model's provider.`}
      </div>

      <form onSubmit={handleSubmit} className="space-y-5">
        {/* Plans already uploaded to this bid */}
        {takeoffSource !== 'subscription' && bidDocs.length > 0 && (
          <div className="rounded-lg p-4" style={{ border: '1px solid var(--border)', background: 'var(--surface)' }}>
            <div className="flex items-start justify-between gap-3 mb-2">
              <div>
                <p className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>
                  Already on this bid ({pickedDocs.size} of {bidDocs.length} selected)
                </p>
                <p className="text-[12px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                  These are read directly from the project&apos;s documents, so there is nothing to upload again.
                </p>
              </div>
              <div className="flex gap-3 shrink-0 text-[12px]">
                <button type="button" className="underline" style={{ color: 'var(--text-subtle)' }}
                  onClick={() => setPickedDocs(new Set(bidDocs.map(doc => doc.id)))}>All</button>
                <button type="button" className="underline" style={{ color: 'var(--text-subtle)' }}
                  onClick={() => setPickedDocs(new Set())}>None</button>
              </div>
            </div>
            <div className="space-y-1.5">
              {bidDocs.map(doc => (
                <label key={doc.id} className="flex items-center gap-2 px-3 py-2 rounded cursor-pointer"
                  style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
                  <input type="checkbox" checked={pickedDocs.has(doc.id)} onChange={() => togglePickedDoc(doc.id)} />
                  <FileText size={13} style={{ color: 'var(--navy)' }} />
                  <span className="text-[13px] flex-1 truncate" style={{ color: 'var(--text)' }}>{doc.name}</span>
                  <span className="text-[11px] uppercase" style={{ color: 'var(--text-subtle)' }}>{doc.type}</span>
                  {doc.file_size ? (
                    <span className="text-[11px]" style={{ color: 'var(--text-subtle)' }}>{formatBytes(doc.file_size)}</span>
                  ) : null}
                </label>
              ))}
            </div>
          </div>
        )}

        {/* Drop zone */}
        <div
          onDragOver={e => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
          onClick={() => fileRef.current?.click()}
          className="rounded-xl p-10 text-center cursor-pointer transition-all"
          style={{
            border: `2px dashed ${dragging ? 'var(--navy)' : 'var(--border)'}`,
            background: dragging ? 'var(--navy-soft)' : 'var(--surface)',
          }}
        >
          <Upload size={30} className="mx-auto mb-3" style={{ color: 'var(--border-strong)' }} />
          <p className="font-semibold text-[13px]" style={{ color: 'var(--text-2)' }}>
            {takeoffSource === 'subscription' ? 'Drop estimate.app.json and optional plans here' : 'Drop plans, specs, or documents here'}
          </p>
          <p className="text-[12px] mt-1" style={{ color: 'var(--text-subtle)' }}>JSON, PDF or images · {limitsLabel()}</p>
          <input ref={fileRef} type="file" multiple accept=".json,.pdf,image/*" className="hidden"
            onChange={e => handleFileChange(Array.from(e.target.files ?? []))} />
        </div>

        {/* File list */}
        {estimateFile && (
          <div className="flex items-center gap-2 px-3 py-2 rounded" style={{ background: 'var(--ok-soft)', border: '1px solid var(--border)' }}>
            <FileText size={13} /><span className="text-[13px] flex-1 truncate">{estimateFile.name}</span>
            <button type="button" onClick={() => setEstimateFile(null)}>×</button>
          </div>
        )}
        {files.length > 0 && (
          <div className="space-y-1.5">
            {files.map((f, i) => (
              <div
                key={i}
                className="flex items-center gap-2 px-3 py-2 rounded"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}
              >
                <FileText size={13} style={{ color: 'var(--navy)' }} />
                <span className="text-[13px] flex-1 truncate" style={{ color: 'var(--text)' }}>{f.name}</span>
                <span className="text-[11px]" style={{ color: 'var(--text-subtle)' }}>
                  {formatBytes(f.size)}
                </span>
                <button
                  type="button"
                  onClick={() => setFiles(prev => prev.filter((_, j) => j !== i))}
                  className="text-[16px] leading-none transition-colors hover:text-[var(--bad)]"
                  style={{ color: 'var(--text-subtle)' }}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Trade / scope for this estimate */}
        <div
          className="rounded-lg p-4"
          style={{ border: '1px solid var(--border)', background: 'var(--surface)' }}
        >
          <div className="flex items-start justify-between gap-3 mb-3">
            <div>
              <p className="text-[13px] font-semibold flex items-center gap-1.5" style={{ color: 'var(--text)' }}>
                <Layers size={13} /> Trades &amp; Scope
              </p>
              <p className="text-[12px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                Starts from your Settings defaults. Add trades here to open this estimate up to the full project.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setTrades(FULL_PROJECT_SCOPE)}
              className="btn btn-ghost btn-sm shrink-0"
            >
              Estimate Full Project
            </button>
          </div>

          <TradeScopePicker value={trades} onChange={setTrades} defaults={workspaceTrades} />

          {addedTrades.length > 0 && (
            <p className="mt-2.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
              <span className="font-semibold" style={{ color: 'var(--orange)' }}>
                +{addedTrades.length} added
              </span>{' '}
              beyond your defaults ({addedTrades.join(', ')}) ·{' '}
              <button
                type="button"
                onClick={() => setTrades(workspaceTrades)}
                className="underline"
                style={{ color: 'var(--text-subtle)' }}
              >
                reset to defaults
              </button>
            </p>
          )}
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="label-mono block mb-1">Bid ID (optional)</label>
            <input
              type="text"
              value={bidIdInput}
              onChange={e => setBidIdInput(e.target.value)}
              placeholder="BID-2026-001"
              className="w-full rounded border px-3 py-2 text-[13px] outline-none transition-colors"
              style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
              onFocus={e => (e.currentTarget.style.borderColor = 'var(--orange)')}
              onBlur={e => (e.currentTarget.style.borderColor = 'var(--border)')}
            />
          </div>
          <div>
            <label className="label-mono block mb-1">Estimate Name</label>
            <input
              type="text"
              value={estimateName}
              onChange={e => setEstimateName(e.target.value)}
              placeholder="e.g. Base Bid Estimate"
              className="w-full rounded border px-3 py-2 text-[13px] outline-none transition-colors"
              style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
              onFocus={e => (e.currentTarget.style.borderColor = 'var(--orange)')}
              onBlur={e => (e.currentTarget.style.borderColor = 'var(--border)')}
            />
          </div>
        </div>

        {error && (
          <div
            className="text-[13px] rounded px-3 py-2 flex items-start gap-2"
            style={{ background: 'var(--bad-soft)', color: 'var(--bad)', border: '1px solid var(--bad-soft)' }}
          >
            <AlertCircle size={14} className="shrink-0 mt-0.5" />
            {error}
          </div>
        )}

        <button type="submit" className="btn btn-primary w-full flex items-center justify-center gap-2">
          <Sparkles size={14} /> {takeoffSource === 'subscription'
            ? 'Import Subscription Takeoff'
            : files.length === 0 && pickedDocs.size > 0 ? 'Generate Paid API Takeoff' : 'Upload & Generate Paid API Takeoff'}
        </button>
      </form>
    </div>
  );
}

export default function NewEstimatePage() {
  return (
    <Suspense fallback={
      <div className="mx-auto w-full max-w-2xl px-7 pb-20 pt-6 flex items-center justify-center min-h-[40vh]">
        <Loader2 size={32} className="animate-spin" style={{ color: 'var(--navy)' }} />
      </div>
    }>
      <NewEstimateContent />
    </Suspense>
  );
}
