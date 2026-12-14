import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser } from '@/lib/auth';
import { PAGE, MAX_PAGES } from '@/lib/folder-bytes.mjs';

// Files an upload left in storage that no documents row references.
//
// They are the residue of aborted batches (fixed going forward, but the history
// stays): invisible in the library, un-deletable through the UI, and fully
// counted against the project's size limit and the plan's storage quota. This
// lists them so the space can be reclaimed.
const MIN_AGE_MS = 24 * 60 * 60 * 1000;

export async function GET() {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const supabase = createServiceClient();
  const prefix = `${auth.workspaceId}/bids`;

  // Walk the workspace's project folders.
  const folders: string[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error } = await supabase.storage
      .from('documents')
      .list(prefix, { limit: PAGE, offset: page * PAGE });
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    const rows = data ?? [];
    for (const row of rows) if (row.name) folders.push(row.name);
    if (rows.length < PAGE) break;
  }

  const objects: { path: string; bytes: number; created: string | null }[] = [];
  for (const folder of folders) {
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, error } = await supabase.storage
        .from('documents')
        .list(`${prefix}/${folder}`, { limit: PAGE, offset: page * PAGE });
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      const rows = data ?? [];
      for (const row of rows) {
        if (!row.name) continue;
        objects.push({
          path: `${prefix}/${folder}/${row.name}`,
          bytes: Number((row.metadata as { size?: number } | null)?.size) || 0,
          created: (row as { created_at?: string }).created_at ?? null,
        });
      }
      if (rows.length < PAGE) break;
    }
  }

  if (!objects.length) return NextResponse.json({ orphans: [], bytes: 0 });

  const { data: rows, error: rowErr } = await supabase
    .from('documents')
    .select('storage_path')
    .eq('workspace_id', auth.workspaceId);
  if (rowErr) return NextResponse.json({ error: rowErr.message }, { status: 500 });

  const registered = new Set((rows ?? []).map((r) => r.storage_path));
  const cutoff = Date.now() - MIN_AGE_MS;

  // Age guard: an upload whose background job has not registered it yet is not
  // an orphan, it is work in progress.
  const orphans = objects.filter((o) => {
    if (registered.has(o.path)) return false;
    const created = o.created ? Date.parse(o.created) : NaN;
    return Number.isNaN(created) ? false : created < cutoff;
  });

  return NextResponse.json({
    orphans: orphans.map((o) => ({ path: o.path, bytes: o.bytes })),
    bytes: orphans.reduce((sum, o) => sum + o.bytes, 0),
  });
}
