// Upload ceilings for plans, specs and every other document in the library.
//
// Two numbers, enforced in one place so the client pre-check, the presign
// route and the storage bucket can never drift apart:
//   - 100 MB per file      (matches the `documents` bucket's file_size_limit)
//   - 1,000 MB per project (the whole {workspace}/bids/{bid}/ folder)
//
// The project ceiling is measured against what is actually in storage, not
// against the `documents` rows: plan uploads from the estimating flow are
// registered by the background job after analysis, so a rows-only count would
// let a burst of uploads sail past the cap.

export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_PROJECT_BYTES = 1000 * 1024 * 1024;

/** @typedef {'file' | 'project' | 'invalid'} RejectReason */
/**
 * @typedef {{ ok: true, reason?: undefined, message?: undefined, totalBytes?: number }
 *   | { ok: false, reason: RejectReason, message: string, totalBytes?: undefined }} UploadVerdict
 */

/**
 * Whole MB, for message copy — 100 MB, not 100.0 MB.
 *
 * @param {number} bytes
 * @returns {number}
 */
export function toMb(bytes) {
  return Math.round((Number(bytes) || 0) / (1024 * 1024));
}

/**
 * Human size for error copy: KB under a megabyte, MB above it.
 *
 * @param {number | null | undefined} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 KB';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  const mb = n / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

/**
 * Can this file be added to a project that is already holding `usedBytes`?
 *
 * Returns `{ ok: true }` or `{ ok: false, reason, message }` — `reason` is
 * 'file' (single file too big), 'project' (project ceiling reached) or
 * 'invalid' (no usable size), so callers can branch without parsing prose.
 *
 * `scope` names what the ceiling applies to. Uploads with no bid share one
 * folder, and calling that "this project" in an error is actively misleading —
 * it points the user at a project that does not exist.
 *
 * @param {{ fileBytes?: number | null, usedBytes?: number | null, fileName?: string, scope?: string }} input
 * @returns {UploadVerdict}
 */
export function checkUpload({ fileBytes, usedBytes = 0, fileName = 'This file', scope = 'This project' } = {}) {
  const size = Number(fileBytes);
  if (!Number.isFinite(size) || size <= 0) {
    return { ok: false, reason: 'invalid', message: `${fileName} is empty or its size could not be read.` };
  }
  if (size > MAX_FILE_BYTES) {
    return {
      ok: false,
      reason: 'file',
      message: `${fileName} is ${formatBytes(size)} — the limit is ${toMb(MAX_FILE_BYTES)} MB per file.`,
    };
  }
  const used = Math.max(0, Number(usedBytes) || 0);
  if (used + size > MAX_PROJECT_BYTES) {
    return {
      ok: false,
      reason: 'project',
      message:
        `${scope} is holding ${formatBytes(used)} of its ${toMb(MAX_PROJECT_BYTES)} MB limit; ` +
        `${fileName} (${formatBytes(size)}) would go over. Delete documents you no longer need, or file this one under a project.`,
    };
  }
  return { ok: true };
}

/**
 * Same check for a whole selection, before a single byte is uploaded — the
 * files are counted cumulatively, so a batch that only busts the project
 * ceiling together is rejected up front rather than halfway through.
 *
 * @param {ReadonlyArray<{ size?: number | null, name?: string }> | null | undefined} files
 * @param {number} [usedBytes]
 * @param {string} [scope]
 * @returns {UploadVerdict}
 */
export function checkUploadBatch(files, usedBytes = 0, scope = 'This project') {
  let running = Math.max(0, Number(usedBytes) || 0);
  for (const file of files ?? []) {
    const verdict = checkUpload({
      fileBytes: file?.size,
      usedBytes: running,
      fileName: file?.name || 'This file',
      scope,
    });
    if (!verdict.ok) return verdict;
    running += Number(file?.size) || 0;
  }
  return { ok: true, totalBytes: running };
}

/**
 * "Max 100 MB per file · 1,000 MB per project" — the one place that copy lives.
 *
 * @returns {string}
 */
export function limitsLabel() {
  return `Max ${toMb(MAX_FILE_BYTES)} MB per file · ${toMb(MAX_PROJECT_BYTES).toLocaleString('en-US')} MB per project`;
}

/**
 * Plain English for a storage rejection.
 *
 * Supabase applies a project-wide upload ceiling ABOVE the bucket's own, so a
 * file this app accepts can still be refused by storage, and the raw error
 * ("The object exceeded the maximum allowed size") tells an estimator nothing
 * about what to do next. The message names the setting rather than a plan: the
 * ceiling is a dashboard value, and which plan is in force is not something
 * this code can see. Anything unrecognised is passed through untouched.
 *
 * @param {unknown} error
 * @param {string} fileName
 * @returns {string}
 */
export function describeStorageError(error, fileName = 'That file') {
  // Supabase's StorageError extends Error, but a plain {message,statusCode}
  // object comes back from some paths — String() on that yields "[object
  // Object]", which is worse than useless in a banner.
  const message =
    typeof error === 'string'
      ? error
      : typeof (/** @type {{ message?: unknown }} */ (error ?? {}).message) === 'string'
        ? String(/** @type {{ message?: unknown }} */ (error).message)
        : '';
  const status = Number(/** @type {{ statusCode?: unknown, status?: unknown }} */ (error ?? {}).statusCode
    ?? /** @type {{ status?: unknown }} */ (error ?? {}).status);
  if (/mime type|not supported|InvalidMimeType/i.test(message)) {
    return (
      `${fileName} is a file type the document library does not accept. ` +
      `Plans, specs and paperwork go in as PDF or images (PNG, JPEG, WebP, GIF, HEIC) — ` +
      `save or export the file as a PDF and upload that.`
    );
  }

  const tooBig =
    status === 413 ||
    /exceeded the maximum allowed size|payload too large|entity too large/i.test(message);
  if (!tooBig) return message || `Upload failed for ${fileName}.`;
  return (
    `${fileName} was refused by storage for being too large. This app allows up to ` +
    `${toMb(MAX_FILE_BYTES)} MB per file, but your Supabase project has a separate upload ceiling ` +
    `that is currently lower. Raise it in the Supabase dashboard under ` +
    `Storage → Settings → "Global file size limit" and set it to at least ${toMb(MAX_FILE_BYTES)} MB.`
  );
}
