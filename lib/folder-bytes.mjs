// How much a project's storage folder holds — the measurement behind the
// per-project upload cap.
//
// Named to differ from lib/storage-usage.ts on purpose: an extension-less
// `@/lib/storage-usage` import resolves to the .mjs twin ahead of the .ts, so a
// same-named pair silently breaks every consumer at bundle time while
// `tsc --noEmit` stays clean.
//
// Pure and dependency-free so the pagination can be tested against a stub
// `list()`: this is the function the whole cap rests on, and every one of its
// edge cases (a full last page, folder placeholder rows with no metadata, a
// listing error) silently produces a WRONG NUMBER rather than an error.

/** Objects requested per listing call. */
export const PAGE = 1000;
/** Hard stop on pages, so one presign cannot walk an unbounded folder. */
export const MAX_PAGES = 20;

/**
 * Sum the sizes under one folder.
 *
 * @param {(prefix: string, options: {limit: number, offset: number}) => Promise<{data: any, error: any}>} list
 * @param {string} folder
 * @returns {Promise<{ bytes: number, complete: boolean, failed: boolean }>}
 *   `complete` false means the folder holds more objects than we were willing
 *   to walk, so `bytes` is a LOWER BOUND — callers must not treat it as room to
 *   spare. `failed` means the listing itself errored and `bytes` means nothing.
 */
export async function sumFolderBytes(list, folder) {
  let bytes = 0;

  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error } = await list(folder, { limit: PAGE, offset: page * PAGE });
    if (error) return { bytes: 0, complete: false, failed: true };

    const rows = Array.isArray(data) ? data : [];
    for (const row of rows) {
      // Folder placeholder rows carry no metadata; a missing size is 0, never NaN.
      bytes += Number(row?.metadata?.size) || 0;
    }
    if (rows.length < PAGE) return { bytes, complete: true, failed: false };
  }

  // Walked every page we allow and the last one was still full.
  return { bytes, complete: false, failed: false };
}
