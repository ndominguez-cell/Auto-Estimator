import { documentFolder } from '@/lib/documents';
import { sumFolderBytes } from '@/lib/folder-bytes.mjs';

type StorageClient = {
  storage: {
    from: (bucket: string) => {
      list: (
        prefix: string,
        options: { limit: number; offset: number },
      ) => Promise<{ data: Array<{ name: string; metadata?: { size?: number } | null }> | null; error: unknown }>;
    };
  };
};

export interface ProjectUsage {
  /** Bytes stored in the project's folder — a LOWER BOUND when `complete` is false. */
  bytes: number;
  /** False when the folder holds more objects than we walk, so the cap must fail closed. */
  complete: boolean;
  /** True when storage could not be listed at all; `bytes` is meaningless. */
  failed: boolean;
}

/**
 * Bytes currently stored in one project's folder.
 *
 * Measured from storage rather than the `documents` table on purpose: plan
 * uploads from the estimating flow only become `documents` rows once the
 * background takeoff finishes, and rows written before this change carry no
 * `file_size`, so a rows-only count reads a full project as empty. It also
 * catches objects with no row at all, which still occupy the quota.
 */
export async function projectUsedBytes(
  client: StorageClient,
  workspaceId: string,
  bidId: string | null | undefined,
): Promise<ProjectUsage> {
  const folder = documentFolder(workspaceId, bidId);
  const list = (prefix: string, options: { limit: number; offset: number }) =>
    client.storage.from('documents').list(prefix, options);
  return sumFolderBytes(list, folder);
}
