import type { createServiceClient } from '@/lib/supabase/server';

/**
 * Bid identifiers.
 *
 * `bids.id` is a human-readable text primary key (BID-2026-001) with no
 * database default, so every insert path has to mint one. This module is the
 * single place that does it — the Gmail scan, the manual New Bid form and the
 * paste/URL import all go through insertBidWithId().
 */

/** A caller-supplied id has to be safe to put in a URL and short enough to read. */
export const BID_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

export function formatBidId(year: number, n: number): string {
  return `BID-${year}-${String(n).padStart(3, '0')}`;
}

/**
 * Highest BID-YYYY-NNN currently taken, across ALL workspaces.
 *
 * Deliberately NOT workspace-scoped: `bids.id` is the table-wide primary key,
 * so a per-workspace maximum says nothing about whether an id is free. A
 * workspace with no bids of its own would compute BID-2026-001, collide with
 * another tenant's row, recompute the identical id on every retry, and never
 * be able to create a bid at all.
 *
 * Takes the NUMERIC max — ordering by id text would rank BID-2026-1000 below
 * BID-2026-999 and reissue a colliding id.
 *
 * This reads ids only, through the service-role client, purely to allocate the
 * next one; nothing about another tenant's bids is ever returned to a caller.
 */
export async function highestBidNumber(
  client: ReturnType<typeof createServiceClient>,
  year: number,
): Promise<number> {
  const prefix = `BID-${year}-`;
  const { data } = await client.from('bids').select('id').like('id', `${prefix}%`);

  let max = 0;
  for (const row of data ?? []) {
    const n = parseInt(String(row.id).slice(prefix.length), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max;
}

/** Next free BID-YYYY-NNN. Callers must still handle a PK conflict on insert: two concurrent imports can read the same maximum before either commits. */
export async function nextBidId(client: ReturnType<typeof createServiceClient>): Promise<string> {
  const year = new Date().getFullYear();
  return formatBidId(year, (await highestBidNumber(client, year)) + 1);
}

export interface InsertBidResult {
  data: Record<string, unknown> | null;
  error: string | null;
  status: number;
}

/**
 * Insert a bid row, generating its id when the caller did not pin one.
 *
 * A generated id is retried on a primary-key collision (23505) so two
 * concurrent creates can't silently drop one of the bids. An id the caller
 * asked for is never retried — reusing it would attach their bid to a
 * different project, so the conflict is reported instead.
 */
export async function insertBidWithId(
  client: ReturnType<typeof createServiceClient>,
  args: {
    workspaceId: string;
    fields: Record<string, unknown>;
    requestedId?: unknown;
    attempts?: number;
  },
): Promise<InsertBidResult> {
  const { workspaceId, fields, attempts = 6 } = args;
  const row = { ...fields, workspace_id: workspaceId, status: fields.status ?? 'New' };

  const requested = typeof args.requestedId === 'string' ? args.requestedId.trim() : '';
  if (requested) {
    if (!BID_ID_PATTERN.test(requested) || requested.toLowerCase() === 'unfiled') {
      return {
        data: null,
        status: 400,
        error: requested.toLowerCase() === 'unfiled'
          ? 'Bid ID “unfiled” is reserved for documents that are not attached to a project.'
          : 'Bid ID may only contain letters, numbers, dots, dashes and underscores (max 40 characters).',
      };
    }
    const { data, error } = await client.from('bids').insert({ ...row, id: requested }).select().single();
    if (!error) return { data, error: null, status: 201 };
    return {
      data: null,
      status: error.code === '23505' ? 409 : 400,
      error: error.code === '23505' ? `Bid ID ${requested} is already in use.` : error.message,
    };
  }

  // Read the high-water mark ONCE, then walk upward. Re-deriving the candidate
  // inside the loop would recompute the identical id every pass, turning a
  // single collision into `attempts` copies of the same failed insert.
  const year = new Date().getFullYear();
  let next = (await highestBidNumber(client, year)) + 1;

  let lastError = 'Could not allocate a bid ID.';
  for (let attempt = 0; attempt < attempts; attempt++) {
    const candidate = formatBidId(year, next + attempt);
    const { data, error } = await client.from('bids').insert({ ...row, id: candidate }).select().single();
    if (!error) return { data, error: null, status: 201 };
    lastError = error.message;
    if (error.code !== '23505') break; // not a collision — retrying won't help
  }
  return { data: null, error: lastError, status: 400 };
}
