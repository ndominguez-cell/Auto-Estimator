import type { ServiceClient } from '@/lib/jobs';

type CleanupLease = {
  id: string;
  workspace_id: string;
  cleanup_paths: string[];
  upload_cleanup_attempted_at: string;
};

async function recordCleanupFailure(
  service: ServiceClient,
  lease: CleanupLease,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : 'Upload cleanup failed';
  await service.from('background_jobs').update({
    upload_cleanup_status: 'armed',
    upload_cleanup_error: message.slice(0, 2000),
  }).eq('id', lease.id)
    .eq('upload_cleanup_status', 'armed')
    .eq('upload_cleanup_attempted_at', lease.upload_cleanup_attempted_at);
}

/**
 * Lease cleanup ownership from the durable job row, tombstone every still-
 * unregistered path, remove those objects, and fence completion to this lease.
 * Registered documents are deliberately excluded by claim_document_discards.
 */
export async function cleanupAcceptedUploads(
  service: ServiceClient,
  jobId?: string,
  limit = 10,
): Promise<number> {
  const { data, error } = await service.rpc('lease_failed_upload_cleanup_jobs', {
    p_limit: jobId ? 1 : limit,
    p_lease_seconds: 300,
    p_job_id: jobId ?? null,
  });
  if (error) throw new Error(`Could not lease failed-job uploads: ${error.message}`);

  let completed = 0;
  for (const lease of (data ?? []) as CleanupLease[]) {
    try {
      const { data: claims, error: claimError } = await service.rpc('claim_document_discards', {
        p_workspace_id: lease.workspace_id,
        p_paths: lease.cleanup_paths,
      });
      if (claimError) throw new Error(`Could not claim failed-job uploads: ${claimError.message}`);

      const claimed = ((claims ?? []) as Array<{ storage_path?: unknown }>)
        .map(row => row.storage_path)
        .filter((path: unknown): path is string => typeof path === 'string');
      if (claimed.length) {
        const { error: removeError } = await service.storage.from('documents').remove(claimed);
        if (removeError) throw new Error(`Could not remove failed-job uploads: ${removeError.message}`);
      }

      const { data: finished, error: finishError } = await service.from('background_jobs').update({
        upload_cleanup_status: 'complete',
        upload_cleanup_error: null,
      }).eq('id', lease.id)
        .eq('upload_cleanup_status', 'armed')
        .eq('upload_cleanup_attempted_at', lease.upload_cleanup_attempted_at)
        .select('id')
        .maybeSingle();
      if (finishError) throw new Error(`Could not complete upload cleanup: ${finishError.message}`);
      if (finished) completed += 1;
    } catch (cleanupError) {
      await recordCleanupFailure(service, lease, cleanupError);
    }
  }
  return completed;
}

/** Expire abandoned runs first, then process a bounded batch of cleanup leases. */
export async function recoverFailedUploadJobs(service: ServiceClient, limit = 20) {
  const { data: expired, error } = await service.rpc('expire_stale_background_jobs', { p_limit: limit });
  if (error) throw new Error(`Could not expire stale jobs: ${error.message}`);
  const cleaned = await cleanupAcceptedUploads(service, undefined, limit);
  return { expired: (expired ?? []).length, cleaned };
}
