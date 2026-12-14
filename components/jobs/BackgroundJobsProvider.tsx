'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useRouter } from 'next/navigation';

export type BackgroundJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface BackgroundJob {
  id: string;
  kind: string;
  resource_id: string | null;
  label: string;
  status: BackgroundJobStatus;
  result: Record<string, unknown> | null;
  error_message: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  href: string | null;
  summary: string;
}

export function isJobActive(job: BackgroundJob | null | undefined): boolean {
  return job?.status === 'queued' || job?.status === 'running';
}

interface StartJobArgs {
  url: string;
  body?: unknown;
  serializedBody?: string;
  method?: string;
}

export class JobStartError extends Error {
  constructor(message: string, public readonly status: number | null) { super(message); }
}

interface BackgroundJobsValue {
  jobs: BackgroundJob[];
  visibleJobs: BackgroundJob[];
  activeJobs: BackgroundJob[];
  /** POST a route that returns `{ job }` and start following the result. */
  startJob: (args: StartJobArgs) => Promise<BackgroundJob>;
  getJob: (jobId: string | null | undefined) => BackgroundJob | null;
  refresh: () => Promise<void>;
  dismiss: (jobId: string) => void;
}

const BackgroundJobsContext = createContext<BackgroundJobsValue | null>(null);

const FAST_POLL_MS = 2500;
const IDLE_POLL_MS = 20000;

/**
 * One poller for every long-running task in the workspace.
 *
 * Job state lives on the server, so any page can read it and a reload never
 * loses a run. Mounting this once in the app shell means a task started on the
 * estimate page keeps reporting while the user works anywhere else.
 */
export function BackgroundJobsProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [jobs, setJobs] = useState<BackgroundJob[]>([]);
  const [dismissed, setDismissed] = useState<string[]>([]);
  // Last seen status per job, so a run that finishes triggers exactly one
  // router.refresh() to pull the new server-rendered data in.
  const seenStatus = useRef<Record<string, BackgroundJobStatus>>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);

  const mergeJobs = useCallback(
    (incoming: BackgroundJob[]) => {
      let finishedSomething = false;
      for (const job of incoming) {
        const previous = seenStatus.current[job.id];
        if (previous && previous !== job.status && !isJobActive(job)) finishedSomething = true;
        seenStatus.current[job.id] = job.status;
      }

      setJobs((prev) => {
        const byId = new Map(prev.map((job) => [job.id, job]));
        for (const job of incoming) byId.set(job.id, job);
        return Array.from(byId.values()).sort(
          (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
        );
      });

      if (finishedSomething) router.refresh();
    },
    [router],
  );

  const refresh = useCallback(async () => {
    try {
      const response = await fetch('/api/jobs', { cache: 'no-store' });
      if (!response.ok) return;
      const data = await response.json();
      if (alive.current && Array.isArray(data.jobs)) mergeJobs(data.jobs as BackgroundJob[]);
    } catch {
      // Polling is best effort — the next tick tries again.
    }
  }, [mergeJobs]);

  const activeJobs = useMemo(() => jobs.filter(isJobActive), [jobs]);

  // Poll fast while work is in flight, slowly otherwise. Re-scheduled after
  // every tick so the cadence follows the current state.
  useEffect(() => {
    alive.current = true;
    let cancelled = false;

    async function tick() {
      await refresh();
      if (cancelled) return;
      timer.current = setTimeout(tick, activeJobs.length > 0 ? FAST_POLL_MS : IDLE_POLL_MS);
    }

    void tick();
    return () => {
      cancelled = true;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [refresh, activeJobs.length]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Coming back to the tab should show current state immediately.
  useEffect(() => {
    function onFocus() {
      void refresh();
    }
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);

  const startJob = useCallback(
    async ({ url, body, serializedBody, method = 'POST' }: StartJobArgs) => {
      let response: Response;
      try {
        response = await fetch(url, {
          method,
          headers: body === undefined && serializedBody === undefined ? undefined : { 'Content-Type': 'application/json' },
          body: serializedBody ?? (body === undefined ? undefined : JSON.stringify(body)),
        });
      } catch {
        throw new JobStartError('Task acceptance is unknown. Retry to resolve the same request.', null);
      }

      let data: { job?: BackgroundJob; error?: string } = {};
      try {
        data = await response.json();
      } catch {
        throw new JobStartError(`Server error (HTTP ${response.status})`, response.status);
      }
      if (!response.ok || !data.job) {
        throw new JobStartError(data.error || `Could not start this task (HTTP ${response.status})`, response.status);
      }

      mergeJobs([data.job]);
      setDismissed((prev) => prev.filter((id) => id !== data.job!.id));
      return data.job;
    },
    [mergeJobs],
  );

  const getJob = useCallback(
    (jobId: string | null | undefined) => jobs.find((job) => job.id === jobId) ?? null,
    [jobs],
  );

  const dismiss = useCallback((jobId: string) => {
    setDismissed((prev) => (prev.includes(jobId) ? prev : [...prev, jobId]));
  }, []);

  const visibleJobs = useMemo(
    () => jobs.filter((job) => !dismissed.includes(job.id)),
    [jobs, dismissed],
  );

  const value = useMemo(
    () => ({ jobs, visibleJobs, activeJobs, startJob, getJob, refresh, dismiss }),
    [jobs, visibleJobs, activeJobs, startJob, getJob, refresh, dismiss],
  );

  return (
    <BackgroundJobsContext.Provider value={value}>{children}</BackgroundJobsContext.Provider>
  );
}

export function useBackgroundJobs(): BackgroundJobsValue {
  const context = useContext(BackgroundJobsContext);
  if (!context) {
    throw new Error('useBackgroundJobs must be used inside <BackgroundJobsProvider>');
  }
  return context;
}

/**
 * Follow one job by id. Returns the live receipt from the shared poller, so a
 * page that reconnects to a job started before a reload sees the same state
 * the tray does.
 */
export function useJob(jobId: string | null | undefined): BackgroundJob | null {
  const { getJob } = useBackgroundJobs();
  return getJob(jobId);
}
