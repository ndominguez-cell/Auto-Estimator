import type { createServiceClient } from '@/lib/supabase/server';
import { GEMINI_INLINE_MAX_BYTES } from '@/lib/ai/upload-hint.mjs';

/**
 * Download a small plan set so Google Gemini can read it as inline bytes.
 *
 * The OpenRouter path (loadPlanDocuments) never does this: OpenRouter fetches
 * signed URLs itself, and a full plan set does not fit in a Worker isolate.
 * Gemini cannot fetch those URLs, so this loader only runs when the chosen
 * takeoff model is Gemini AND the set is under GEMINI_INLINE_MAX_BYTES.
 * Anything larger is refused before a download starts.
 */

const MAX_FILES = 200;
const PDF_MIME = 'application/pdf';
const IMAGE_MIMES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
};

type StorageClient = ReturnType<typeof createServiceClient>;

export interface InlinedPlanFile {
  path: string;
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export interface InlinedPlans {
  files: InlinedPlanFile[];
  reviewed: string[];
  skipped: string[];
  totalBytes: number;
  overBudget: boolean;
}

function mimeFor(name: string): string | null {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'pdf') return PDF_MIME;
  return IMAGE_MIMES[ext] ?? null;
}

async function storageSizes(serviceClient: StorageClient, paths: string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  const byFolder = new Map<string, Set<string>>();
  for (const path of paths) {
    const cut = path.lastIndexOf('/');
    const folder = cut === -1 ? '' : path.slice(0, cut);
    if (!byFolder.has(folder)) byFolder.set(folder, new Set());
    byFolder.get(folder)!.add(path.slice(cut + 1));
  }
  await Promise.all(
    Array.from(byFolder, async ([folder, names]) => {
      const { data } = await serviceClient.storage.from('documents').list(folder, { limit: 1000 });
      for (const entry of data ?? []) {
        if (!names.has(entry.name)) continue;
        const size = Number((entry.metadata as { size?: unknown } | null)?.size);
        sizes.set(folder ? `${folder}/${entry.name}` : entry.name, Number.isFinite(size) ? size : 0);
      }
    }),
  );
  return sizes;
}

export async function loadPlanBytes(
  serviceClient: StorageClient,
  storagePaths: string[],
  fileNames: string[],
): Promise<InlinedPlans> {
  const skipped: string[] = [];
  const candidates: { path: string; name: string; mime: string }[] = [];
  for (let i = 0; i < storagePaths.length; i++) {
    const path = storagePaths[i];
    const name = fileNames[i] ?? path.split('/').pop() ?? `file-${i + 1}`;
    const mime = mimeFor(name);
    if (!mime) {
      skipped.push(`${name} (unsupported file type — upload PDF or image)`);
      continue;
    }
    candidates.push({ path, name, mime });
  }
  for (const over of candidates.slice(MAX_FILES)) {
    skipped.push(`${over.name} (over ${MAX_FILES}-document limit for one analysis)`);
  }
  const considered = candidates.slice(0, MAX_FILES);
  const sizes = await storageSizes(serviceClient, considered.map(file => file.path));
  const accepted: { path: string; name: string; mime: string; bytes: number }[] = [];
  let totalBytes = 0;
  for (const file of considered) {
    const bytes = sizes.get(file.path);
    if (bytes === undefined) {
      skipped.push(`${file.name} (not found in storage)`);
      continue;
    }
    if (bytes > GEMINI_INLINE_MAX_BYTES || totalBytes + bytes > GEMINI_INLINE_MAX_BYTES) {
      return {
        files: [],
        reviewed: [],
        skipped: [
          ...skipped,
          `${file.name} (plan set would exceed the ${Math.round(GEMINI_INLINE_MAX_BYTES / 1024 / 1024)}MB Gemini inline limit)`,
        ],
        totalBytes: totalBytes + bytes,
        overBudget: true,
      };
    }
    totalBytes += bytes;
    accepted.push({ ...file, bytes });
  }

  const files: InlinedPlanFile[] = [];
  const reviewed: string[] = [];
  for (const file of accepted) {
    const { data, error } = await serviceClient.storage.from('documents').download(file.path);
    if (error || !data) {
      skipped.push(`${file.name} (could not download for Gemini)`);
      continue;
    }
    const bytes = new Uint8Array(await data.arrayBuffer());
    const downloaded = files.reduce((sum, item) => sum + item.bytes.byteLength, 0) + bytes.byteLength;
    if (downloaded > GEMINI_INLINE_MAX_BYTES) {
      return {
        files: [],
        reviewed: [],
        skipped: [...skipped, `${file.name} (downloaded plan set exceeds the 6MB Gemini inline limit)`],
        totalBytes: downloaded,
        overBudget: true,
      };
    }
    files.push({ path: file.path, name: file.name, mime: file.mime, bytes });
    reviewed.push(file.name);
  }
  return { files, reviewed, skipped, totalBytes, overBudget: false };
}
