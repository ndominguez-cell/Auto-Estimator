import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const compactSql = (sql) => sql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();

test('deleting a bid no longer destroys its plans and specs', async () => {
  const sql = compactSql(await source('supabase/migrations/20260807130000_document_library.sql'));

  // The whole point: bid_id flips from CASCADE to SET NULL.
  assert.match(sql, /drop constraint if exists documents_bid_id_fkey/);
  assert.match(
    sql,
    /add constraint documents_bid_id_fkey foreign key \(bid_id\) references public\.bids\(id\) on delete set null/,
    'documents must survive deletion of their bid',
  );
  assert.doesNotMatch(sql, /references public\.bids\(id\) on delete cascade/);
});

test('an orphaned document still says which project it came from', async () => {
  const sql = compactSql(await source('supabase/migrations/20260807130000_document_library.sql'));

  assert.match(sql, /add column if not exists project_name text/);
  assert.match(sql, /update public\.documents d set project_name = b\.project_name/, 'existing rows are backfilled');
  // Stamped by trigger so no upload path can forget it.
  assert.match(sql, /create or replace function public\.stamp_document_project_name\(\)/);
  assert.match(sql, /create trigger documents_stamp_project_name before insert or update of bid_id/);
  // Repo convention: every function pins its search_path.
  assert.match(sql, /set search_path = ''/);
});

test('the library reads and writes are workspace-scoped', async () => {
  const list = await source('app/api/documents/route.ts');
  const item = await source('app/api/documents/[id]/route.ts');
  const presign = await source('app/api/documents/presign/route.ts');

  for (const [name, code] of Object.entries({ list, item, presign })) {
    assert.match(code, /requireUser\(\)/, `${name} must authenticate`);
  }
  for (const [name, code] of Object.entries({ list, item })) {
    assert.match(code, /\.eq\('workspace_id', auth\.workspaceId\)/, `${name} must scope by workspace`);
  }
  // A registered row must not be able to point at another tenant's storage.
  assert.match(list, /storage_path\.startsWith\(`\$\{auth\.workspaceId\}\//);
  // Mutations are closed to viewers.
  for (const [name, code] of Object.entries({ item, presign })) {
    assert.match(code, /forbidNonWriter\(auth\.role\)/, `${name} must block viewers from writing`);
  }
});

test('private files are served through short-lived signed URLs, never public ones', async () => {
  const item = await source('app/api/documents/[id]/route.ts');

  assert.match(item, /createSignedUrl\(doc\.storage_path, \d+/);
  assert.doesNotMatch(item, /getPublicUrl/);
  // Deleting a document is explicit and removes the stored file too.
  assert.match(item, /storage\.from\('documents'\)\.remove\(\[doc\.storage_path\]\)/);
});

test('documents are reachable from the library, the bid and the estimate', async () => {
  const library = await source('app/(app)/documents/page.tsx');
  const bid = await source('app/(app)/bids/[id]/page.tsx');
  const estimate = await source('app/(app)/estimates/[id]/page.tsx');
  const sidebar = await source('components/layout/Sidebar.tsx');

  for (const [name, code] of Object.entries({ library, bid, estimate })) {
    assert.match(code, /<DocumentsPanel/, `${name} must render the documents panel`);
  }
  assert.match(library, /library/, 'the library page uses the grouped view');
  assert.match(sidebar, /href: '\/documents'/, 'the library is reachable from the nav');
});

test('uploads are namespaced per workspace so tenants never share a prefix', async () => {
  const docs = await source('lib/documents.ts');

  assert.match(docs, /\$\{workspaceId\}\/bids\//);
  // Filenames and bid ids are sanitized before they become path segments.
  assert.match(docs, /replace\(\/\[\^a-zA-Z0-9\._-\]\/g, '_'\)/);
});
