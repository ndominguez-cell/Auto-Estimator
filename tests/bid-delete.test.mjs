import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (rel) => readFile(path.join(ROOT, rel), 'utf8');

test('deleting a project is authenticated, workspace-scoped and closed to viewers', async () => {
  const route = await source('app/api/bids/[id]/route.ts');
  const del = route.slice(route.indexOf('export async function DELETE'));

  assert.match(del, /requireUser\(\)/);
  assert.match(del, /forbidNonWriter\(auth\.role\)/);
  assert.match(del, /\.eq\('workspace_id', auth\.workspaceId\)/, 'must never delete another tenant\'s bid');
  // Report honestly instead of returning success for a bid that was not there.
  assert.match(del, /\.select\('id'\)/);
  assert.match(del, /status: 404/);
});

test('delete is reachable from the project page and the bids list', async () => {
  const detail = await source('app/(app)/bids/[id]/page.tsx');
  const detailButton = await source('app/(app)/bids/[id]/DeleteBidButton.tsx');
  const list = await source('app/(app)/bids/page.tsx');
  const rowActions = await source('app/(app)/bids/BidRowActions.tsx');

  assert.match(detail, /<DeleteBidButton/, 'the project page needs a delete control');
  assert.match(list, /<BidRowActions/, 'expired bids are cleared from the list, not one page at a time');
  assert.match(rowActions, /Delete project/);

  // Both routes go through the same confirmation, never a bare fetch.
  for (const [name, code] of Object.entries({ detailButton, rowActions })) {
    assert.match(code, /DeleteBidDialog/, `${name} must confirm before deleting`);
    assert.doesNotMatch(code, /method: 'DELETE'/, `${name} must not delete without the dialog`);
  }
});

test('the confirmation states the real blast radius before you commit', async () => {
  const dialog = await source('components/bids/DeleteBidDialog.tsx');

  // Counts are fetched live rather than guessed.
  assert.match(dialog, /\/api\/bids\/\$\{bidId\}/);
  assert.match(dialog, /\/api\/documents\?bid_id=/);
  // Cascading losses are named, with their live counts…
  assert.match(dialog, /\{impact\.estimates\} estimate/);
  assert.match(dialog, /\{impact\.proposals\} proposal/);
  // …and so is what survives.
  assert.match(dialog, /document library/);
  assert.match(dialog, /cannot be undone/i);
});

test('the delete API comment matches the schema it relies on', async () => {
  const route = await source('app/api/bids/[id]/route.ts');
  const migration = await source('supabase/migrations/20260807130000_document_library.sql');

  // The dialog's promise that documents survive rests on this FK.
  assert.match(route, /Documents and cost observations are ON DELETE SET NULL/);
  assert.match(migration, /references public\.bids\(id\) on delete set null/);
});
