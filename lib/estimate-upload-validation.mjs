function documentFolder(workspaceId, bidId) {
  const safeBid = typeof bidId === 'string'
    ? bidId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60)
    : '';
  return `${workspaceId}/bids/${safeBid || 'unfiled'}`;
}

/**
 * Fail closed unless every object is a direct child of the authenticated
 * workspace's exact bid (or unfiled) folder.
 */
export function assertEstimateStoragePaths(workspaceId, bidId, paths) {
  if (typeof workspaceId !== 'string' || !workspaceId || !Array.isArray(paths)) {
    throw new TypeError('Invalid estimate storage paths');
  }
  const prefix = `${documentFolder(workspaceId, bidId)}/`;
  const seen = new Set();
  for (const storagePath of paths) {
    if (typeof storagePath !== 'string'
        || storagePath.length <= prefix.length
        || storagePath.length > 500
        || !storagePath.startsWith(prefix)
        || storagePath.slice(prefix.length).includes('/')
        || storagePath.includes('/../')
        || storagePath.includes('/./')
        || seen.has(storagePath)) {
      throw new TypeError('A storage path is outside this workspace and project');
    }
    seen.add(storagePath);
  }
  return paths;
}

/** Confirm every caller-claimed object exists at its exact path. */
export async function verifyEstimateStorageObjects(service, paths) {
  for (const storagePath of paths) {
    const slash = storagePath.lastIndexOf('/');
    const folder = storagePath.slice(0, slash);
    const objectName = storagePath.slice(slash + 1);
    const { data, error } = await service.storage.from('documents').list(folder, {
      limit: 100,
      search: objectName,
    });
    if (error) throw new Error(`Could not verify uploaded object: ${error.message}`);
    if (!data?.some((item) => item.name === objectName)) {
      throw new Error(`Uploaded object is missing: ${objectName}`);
    }
  }
}

const READABLE_PLAN_NAME = /\.(pdf|png|jpe?g|webp|gif|heic)$/i;

/** Can the takeoff model read this file? PDFs and images only. */
export function isReadablePlanName(name) {
  return READABLE_PLAN_NAME.test(typeof name === 'string' ? name : '');
}

/**
 * The stored files behind the bid documents the user ticked. `rows` are
 * `documents` rows already scoped to the workspace and bid by the caller.
 * One physical file can have several rows (it is re-linked to each estimate
 * that uses it), so the result is one entry per storage path.
 */
export function selectExistingBidDocuments(rows, ids) {
  const wanted = new Set(Array.isArray(ids) ? ids : []);
  const seen = new Set();
  const docs = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !wanted.has(row.id)) continue;
    const path = typeof row.storage_path === 'string' ? row.storage_path : '';
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const fallback = path.slice(path.lastIndexOf('/') + 1);
    docs.push({ id: row.id, path, name: (typeof row.name === 'string' && row.name.trim()) || fallback });
  }
  return docs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Ids the user ticked that no longer resolve to a row on this bid. */
export function missingDocumentIds(rows, ids) {
  const found = new Set((Array.isArray(rows) ? rows : []).map((row) => row?.id));
  return (Array.isArray(ids) ? ids : []).filter((id) => !found.has(id));
}
