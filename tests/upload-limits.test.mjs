import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  checkUpload,
  checkUploadBatch,
  describeStorageError,
  MAX_FILE_BYTES,
  MAX_PROJECT_BYTES,
  formatBytes,
  limitsLabel,
} from '../lib/upload-limits.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const compactSql = (sql) => sql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();
const MB = 1024 * 1024;

test('the ceilings are 100MB per file and 1,000MB per project', () => {
  assert.equal(MAX_FILE_BYTES, 100 * MB);
  assert.equal(MAX_PROJECT_BYTES, 1000 * MB);
  assert.equal(limitsLabel(), 'Max 100 MB per file · 1,000 MB per project');
});

test('a file is accepted right up to the per-file limit and rejected past it', () => {
  assert.equal(checkUpload({ fileBytes: 99 * MB }).ok, true);
  assert.equal(checkUpload({ fileBytes: MAX_FILE_BYTES }).ok, true, 'exactly 100MB is allowed');

  const over = checkUpload({ fileBytes: MAX_FILE_BYTES + 1, fileName: 'C-100 Grading.pdf' });
  assert.equal(over.ok, false);
  assert.equal(over.reason, 'file');
  assert.match(over.message, /C-100 Grading\.pdf/);
  assert.match(over.message, /100 MB per file/);
});

test('the project ceiling counts what the project is already holding', () => {
  // 950MB stored: a 40MB sheet still fits, a 60MB one does not.
  assert.equal(checkUpload({ fileBytes: 40 * MB, usedBytes: 950 * MB }).ok, true);

  const full = checkUpload({ fileBytes: 60 * MB, usedBytes: 950 * MB, fileName: 'Specs.pdf' });
  assert.equal(full.ok, false);
  assert.equal(full.reason, 'project', 'a 60MB file is under the per-file cap — this is the project cap');
  assert.match(full.message, /1,?000 MB/);

  // Landing exactly on the ceiling is still allowed.
  assert.equal(checkUpload({ fileBytes: 50 * MB, usedBytes: 950 * MB }).ok, true);
});

test('a batch that only busts the ceiling collectively is caught before any upload', () => {
  const files = Array.from({ length: 12 }, (_, i) => ({ name: `sheet-${i}.pdf`, size: 90 * MB }));

  // 11 x 90MB = 990MB fits; the twelfth crosses 1,000MB.
  const fits = checkUploadBatch(files.slice(0, 11), 0);
  assert.equal(fits.ok, true);
  assert.equal(fits.totalBytes, 990 * MB);

  const busts = checkUploadBatch(files, 0);
  assert.equal(busts.ok, false);
  assert.equal(busts.reason, 'project');

  // Each file alone is legal, so a per-file-only check would have let this through.
  assert.ok(files.every((f) => checkUpload({ fileBytes: f.size }).ok));
});

test('an unreadable or empty size is rejected rather than treated as zero', () => {
  for (const fileBytes of [0, -1, undefined, null, Number.NaN, 'big']) {
    const verdict = checkUpload({ fileBytes });
    assert.equal(verdict.ok, false, `${String(fileBytes)} must not pass`);
    assert.equal(verdict.reason, 'invalid');
  }
});

test('sizes read the way an estimator expects', () => {
  assert.equal(formatBytes(0), '0 KB');
  assert.equal(formatBytes(2048), '2 KB');
  assert.equal(formatBytes(1.5 * MB), '1.5 MB');
  assert.equal(formatBytes(100 * MB), '100 MB');
});

test('a storage rejection explains the platform ceiling, not just the app one', async () => {
  // The bucket may allow 100MB while the Supabase project-wide ceiling refuses
  // at 50MB (Free plan) — the raw error says nothing an estimator can act on.
  const explained = describeStorageError(
    new Error('The object exceeded the maximum allowed size'),
    'C-100 Grading.pdf',
  );
  assert.match(explained, /C-100 Grading\.pdf/);
  assert.match(explained, /100 MB per file/);
  assert.match(explained, /Storage → Settings → "Global file size limit"/);
  // The message must not assert a plan — the ceiling is a dashboard value, and
  // naming the wrong plan sends the user chasing an upgrade they already have.
  assert.doesNotMatch(explained, /Free plan/);

  // Anything unrecognised passes through rather than being papered over.
  assert.equal(describeStorageError(new Error('network unreachable'), 'x.pdf'), 'network unreachable');

  // Supabase hands back a plain {message, statusCode} object on some paths;
  // String()-ing that would put "[object Object]" in front of the user.
  assert.match(describeStorageError({ message: 'boom', statusCode: '413' }, 'x.pdf'), /refused by storage/);
  assert.equal(describeStorageError({ message: 'boom' }, 'x.pdf'), 'boom');
  assert.equal(describeStorageError(null, 'x.pdf'), 'Upload failed for x.pdf.');
});

test('every upload surface explains a storage rejection', async () => {
  for (const rel of [
    'components/documents/DocumentsPanel.tsx',
    'app/(app)/estimates/new/page.tsx',
    'app/(app)/estimates/[id]/EstimateUploadButton.tsx',
  ]) {
    assert.match(await source(rel), /describeStorageError\(/, `${rel} must translate storage errors`);
  }
});

test('the panel meters a project against the cap before an upload fails', async () => {
  const panel = await source('components/documents/DocumentsPanel.tsx');
  const route = await source('app/api/documents/usage/route.ts');

  assert.match(route, /requireUser\(\)/);
  assert.match(route, /projectUsedBytes\(/);
  // The pre-check must weigh the selection against what the project already
  // holds — checking against zero only catches oversized single files.
  assert.match(panel, /checkUploadBatch\(incoming, usedBytes \?\? 0, scope\)/);
  assert.match(panel, /of \{Math\.round\(MAX_PROJECT_BYTES/);
});

test('the limit is enforced server-side, before an upload URL exists', async () => {
  for (const rel of ['app/api/documents/presign/route.ts', 'app/api/estimates/presign/route.ts']) {
    const code = await source(rel);
    assert.match(code, /checkUpload\(/, `${rel} must check the upload size`);
    // An optional size field would be a bypass, not a limit.
    assert.match(code, /size \(bytes\) is required/, `${rel} must require the file size`);
    assert.match(code, /projectUsedBytes\(/, `${rel} must measure the project's current usage`);
    assert.match(code, /status: 413/, `${rel} must reject an oversized upload`);

    // The check has to happen before the signed URL is minted, or it is decoration.
    assert.ok(
      code.indexOf('checkUpload(') < code.indexOf('createSignedUploadUrl'),
      `${rel} must reject before creating the signed upload URL`,
    );
  }
});

test('project usage is measured from storage, not from documents rows', async () => {
  const usage = await source('lib/storage-usage.ts');

  // Plan uploads become documents rows only after the background takeoff, and
  // those rows carry no file_size — counting rows would read a full project
  // as empty. (The measurement itself is covered behaviourally in
  // tests/storage-usage.test.mjs.)
  assert.match(usage, /\.storage\.from\('documents'\)\.list/);
  assert.doesNotMatch(usage, /from\('documents'\)\s*\n?\s*\.select/);
});

test('a truncated measurement fails closed, an errored one fails open', async () => {
  for (const rel of ['app/api/documents/presign/route.ts', 'app/api/estimates/presign/route.ts']) {
    const code = await source(rel);
    // A partial total is a lower bound — treating it as room to spare is how a
    // cap silently stops holding.
    assert.match(code, /!usage\.complete && !usage\.failed/, `${rel} must refuse an unmeasurable project`);
    // A listing that errored tells us nothing and must not block real work.
    assert.match(code, /usage\.failed\s*\n?\s*\? checkUpload\(\{ fileBytes: size, usedBytes: 0/, `${rel} must not block on a listing error`);
  }
});

test('an unvalidated bid id cannot mint a fresh 1000MB allowance', async () => {
  for (const rel of ['app/api/documents/presign/route.ts', 'app/api/estimates/presign/route.ts']) {
    const code = await source(rel);
    assert.match(code, /\.from\('bids'\)/, `${rel} must check the bid exists`);
    assert.match(code, /Bid not found in this workspace/);
    // …and the folder must be built from the VALIDATED id, not the raw input.
    assert.match(code, /buildDocumentPath\(auth\.workspaceId!, bid, filename\)/);
    assert.doesNotMatch(code, /buildDocumentPath\([^)]*typeof bidId/);
  }
});

test('an aborted batch hands its files back instead of stranding them', async () => {
  const discard = await source('app/api/documents/discard/route.ts');

  assert.match(discard, /requireUser\(\)/);
  assert.match(discard, /forbidNonWriter\(auth\.role\)/);
  // Only inside the caller's own prefix…
  assert.match(discard, /p\.startsWith\(prefix\)/);
  // The database atomically claims only unregistered paths; a trigger makes a
  // late document registration lose rather than point at a deleted object.
  assert.match(discard, /\.rpc\('claim_document_discards'/);
  assert.doesNotMatch(discard, /\.from\('documents'\)[\s\S]*\.in\('storage_path'/);
  const sql = compactSql(await source('supabase/migrations/20260921120000_subscription_takeoff_import.sql'));
  assert.match(sql, /create table if not exists public\.document_discard_claims/);
  assert.match(sql, /pg_advisory_xact_lock/);
  assert.match(sql, /create trigger documents_reject_discarded_path before insert/);
  assert.match(sql, /document path is being discarded/);

  // Every flow that uploads before registering must call it on failure.
  for (const rel of [
    'app/(app)/estimates/new/page.tsx',
    'app/(app)/estimates/[id]/EstimateUploadButton.tsx',
    'components/documents/DocumentsPanel.tsx',
  ]) {
    assert.match(await source(rel), /discardUploads\(/, `${rel} must clean up after a failed upload`);
  }
});

test('files left behind by an aborted upload can be found and reclaimed', async () => {
  const orphans = await source('app/api/documents/orphans/route.ts');
  const panel = await source('components/documents/DocumentsPanel.tsx');

  assert.match(orphans, /requireUser\(\)/);
  assert.match(orphans, /\.eq\('workspace_id', auth\.workspaceId\)/, 'must not look outside the workspace');
  // Only objects with no documents row…
  assert.match(orphans, /registered\.has\(o\.path\)/);
  // …and never a file whose background job simply has not registered it yet.
  assert.match(orphans, /MIN_AGE_MS = 24 \* 60 \* 60 \* 1000/);
  assert.match(orphans, /created < cutoff/);
  // An unparseable timestamp must not be treated as old enough to delete.
  assert.match(orphans, /Number\.isNaN\(created\) \? false/);

  // Reclaiming goes through the same guarded delete as an aborted batch.
  assert.match(panel, /'\/api\/documents\/discard'/);
  assert.match(panel, /confirm\(/, 'deleting files must be confirmed');
});

test('the shared unfiled folder is not called a project', async () => {
  // Uploads with no bid share one folder. Telling a user "this project is
  // holding 1,000 MB" points them at a project that does not exist.
  const verdict = checkUpload({
    fileBytes: 50 * 1024 * 1024,
    usedBytes: 990 * 1024 * 1024,
    scope: 'Your unfiled documents',
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.message, /^Your unfiled documents is holding/);
  assert.doesNotMatch(verdict.message, /This project/);

  for (const rel of [
    'components/documents/DocumentsPanel.tsx',
    'app/(app)/estimates/new/page.tsx',
    'app/(app)/estimates/[id]/EstimateUploadButton.tsx',
    'app/api/documents/presign/route.ts',
    'app/api/estimates/presign/route.ts',
  ]) {
    assert.match(await source(rel), /Your unfiled documents/, `${rel} must name the scope correctly`);
  }
});

test('an unsupported file type says which types work', async () => {
  // The bucket allows PDF and images only, but the library's file input accepts
  // anything — so this is a routine outcome, not an edge case.
  const explained = describeStorageError(
    { message: 'mime type application/vnd.openxmlformats-officedocument.wordprocessingml.document is not supported' },
    'COI.docx',
  );
  assert.match(explained, /COI\.docx/);
  assert.match(explained, /PDF or images/);
  assert.doesNotMatch(explained, /openxmlformats/, 'the raw mime string helps nobody');
});

test('every upload path tells the server how big the file is', async () => {
  const clients = [
    'components/documents/DocumentsPanel.tsx',
    'app/(app)/estimates/new/page.tsx',
    'app/(app)/estimates/[id]/EstimateUploadButton.tsx',
  ];
  for (const rel of clients) {
    const code = await source(rel);
    assert.match(code, /size: file\.size/, `${rel} must send the file size to presign`);
    assert.match(code, /checkUploadBatch\(/, `${rel} must pre-check the selection`);
    // No hand-rolled ceiling anywhere — one module owns both numbers.
    assert.doesNotMatch(code, /102_400_000|104857600/, `${rel} must not hard-code a size limit`);
  }
});

test('the documents bucket allows a 100MB file', async () => {
  const migration = await source('supabase/migrations/20260901120000_document_upload_limits.sql');
  // An upsert, not a bare UPDATE: on a project with no bucket row an UPDATE
  // touches nothing and still reports success, so the migration would claim a
  // limit it never set.
  assert.match(migration, /insert into storage\.buckets/);
  assert.match(migration, /on conflict \(id\) do update set file_size_limit = excluded\.file_size_limit/);
  assert.match(migration, /104857600/);
  assert.equal(104857600, MAX_FILE_BYTES, 'the bucket limit and the app limit must be the same number');

  // A project created from the setup script must land on the same limit, even
  // if its bucket row already existed.
  const setup = await source('supabase/setup/01_full_setup.sql');
  assert.match(setup, /on conflict \(id\) do update set file_size_limit = excluded\.file_size_limit/);
});
