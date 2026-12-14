import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertEstimateStoragePaths,
  isReadablePlanName,
  missingDocumentIds,
  selectExistingBidDocuments,
  verifyEstimateStorageObjects,
} from '../lib/estimate-upload-validation.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (relativePath) => readFile(path.join(ROOT, relativePath), 'utf8');
const WORKSPACE = '11111111-1111-4111-8111-111111111111';

function storageService(objects) {
  return {
    storage: {
      from(bucket) {
        assert.equal(bucket, 'documents');
        return {
          async list(folder, options) {
            const names = objects.get(folder) ?? [];
            return {
              data: names
                .filter((name) => name.includes(options.search))
                .map((name) => ({ name })),
              error: null,
            };
          },
        };
      },
    },
  };
}

test('the unfiled storage segment is reserved at both app and database boundaries', async () => {
  const bidId = await source('lib/bid-id.ts');
  assert.match(bidId, /requested\.toLowerCase\(\) === 'unfiled'/);

  for (const rel of [
    'supabase/migrations/20260922120000_estimate_commit_recovery.sql',
    'supabase/setup/01_full_setup.sql',
  ]) {
    const sql = await source(rel);
    assert.match(sql, /lower\(id\) <> 'unfiled'/, rel);
  }
});

test('paid takeoff paths require the exact authenticated workspace and project boundary', () => {
  const valid = `${WORKSPACE}/bids/BID-1/123-plans.pdf`;
  assert.deepEqual(assertEstimateStoragePaths(WORKSPACE, 'BID-1', [valid]), [valid]);

  for (const foreignPath of [
    `other-workspace/bids/BID-1/123-plans.pdf`,
    `${WORKSPACE}-evil/bids/BID-1/123-plans.pdf`,
    `${WORKSPACE}/bids/BID-1-evil/123-plans.pdf`,
    `${WORKSPACE}/bids/BID-2/123-plans.pdf`,
    `${WORKSPACE}/bids/BID-1/../secret.pdf`,
    `${WORKSPACE}/bids/BID-1/`,
  ]) {
    assert.throws(
      () => assertEstimateStoragePaths(WORKSPACE, 'BID-1', [foreignPath]),
      /storage path/i,
      foreignPath,
    );
  }

  const unfiled = `${WORKSPACE}/bids/unfiled/123-plans.pdf`;
  assert.deepEqual(assertEstimateStoragePaths(WORKSPACE, null, [unfiled]), [unfiled]);
});

test('paid takeoff acceptance verifies every claimed storage object exactly', async () => {
  const folder = `${WORKSPACE}/bids/BID-1`;
  const service = storageService(new Map([[folder, ['123-plans.pdf', '123-plans.pdf.bak']]]));
  await assert.doesNotReject(() => verifyEstimateStorageObjects(service, [
    `${folder}/123-plans.pdf`,
  ]));
  await assert.rejects(
    () => verifyEstimateStorageObjects(service, [`${folder}/missing.pdf`]),
    /missing/i,
  );
});

test('paid create rejects a foreign bid before enqueue and the atomic commit rechecks it', async () => {
  const route = await source('app/api/estimates/route.ts');
  assert.match(route, /from\('bids'\)[\s\S]*?eq\('workspace_id', workspaceId\)[\s\S]*?Bid not found in this workspace/);
  assert.match(route, /assertEstimateStoragePaths\(workspaceId, bidId, storagePaths\)/);
  assert.match(route, /verifyEstimateStorageObjects\(service, storagePaths\)/);
  assert.ok(
    route.indexOf("from('bids')") < route.indexOf('beginBackgroundJob({'),
    'bid ownership must be checked before enqueue',
  );

  const runner = await source('lib/estimator-runner.ts');
  assert.match(runner, /assertEstimateStoragePaths\(workspaceId, bidId, storagePaths\)/);
  assert.match(runner, /commit_estimate_create_job/);
  assert.doesNotMatch(runner, /\.from\('estimates'\)\s*\.insert/);
  const migration = await source('supabase/migrations/20260922120000_estimate_commit_recovery.sql');
  assert.match(migration, /public\.bids b where b\.id = p_bid_id and b\.workspace_id = p_workspace_id/);
});

test('reanalyze validates new and persisted paths against the estimate project', async () => {
  const route = await source('app/api/estimates/[id]/reanalyze/route.ts');
  assert.match(route, /select\('id, name, locked_at, bid_id, updated_at'\)/);
  assert.match(route, /assertEstimateStoragePaths\(workspaceId, estimate\.bid_id, storagePaths\)/);
  assert.match(route, /verifyEstimateStorageObjects\(service, storagePaths\)/);

  const runner = await source('lib/estimator-runner.ts');
  assert.match(runner, /assertEstimateStoragePaths\(workspaceId, existing\.bid_id, paths\)/);
});

test('reusing a bid\'s documents never makes them this request\'s uploads', async () => {
  const route = await source('app/api/estimates/route.ts');
  const runner = await source('lib/estimator-runner.ts');
  // Only fresh uploads are armed for cleanup and registered by the commit, so a
  // failed run cannot delete the bid's own library files.
  assert.match(route, /cleanupPaths: storagePaths/);
  assert.match(runner, /p_documents: commitDocuments\(storagePaths, fileNames, plans\)/);
  // The reused files are scoped to this workspace AND this bid before they are read.
  assert.match(route, /\.eq\('workspace_id', workspaceId\)\s*\.eq\('bid_id', bidId\)\s*\.is\('archived_at', null\)\s*\.in\('id', existingIds/);
  assert.match(route, /assertEstimateStoragePaths\(workspaceId, bidId, \[\.\.\.storagePaths, \.\.\.existingPaths\]\)/);
  assert.match(runner, /assertEstimateStoragePaths\(workspaceId, bidId, planPaths\)/);
});

test('selectExistingBidDocuments returns one file per stored path, only what was ticked', () => {
  const rows = [
    { id: 'a', name: 'Plans 1.pdf', storage_path: 'w/bids/B/1-plans.pdf' },
    { id: 'b', name: 'Plans 1.pdf', storage_path: 'w/bids/B/1-plans.pdf' }, // re-linked copy
    { id: 'c', name: '', storage_path: 'w/bids/B/2-specs.pdf' },
    { id: 'd', name: 'Not ticked.pdf', storage_path: 'w/bids/B/3.pdf' },
  ];
  assert.deepEqual(selectExistingBidDocuments(rows, ['a', 'b', 'c']), [
    { id: 'a', path: 'w/bids/B/1-plans.pdf', name: 'Plans 1.pdf' },
    { id: 'c', path: 'w/bids/B/2-specs.pdf', name: '2-specs.pdf' },
  ]);
  assert.deepEqual(selectExistingBidDocuments(null, ['a']), []);
  assert.deepEqual(missingDocumentIds(rows, ['a', 'zzz']), ['zzz']);
  assert.equal(isReadablePlanName('Sheet C-101.PDF'), true);
  assert.equal(isReadablePlanName('photo.heic'), true);
  assert.equal(isReadablePlanName('bid.xlsx'), false);
  assert.equal(isReadablePlanName(undefined), false);
});

test('reused documents still have to sit directly in the bid\'s own folder', () => {
  const ok = `${WORKSPACE}/bids/BID-1/1-plans.pdf`;
  assert.deepEqual(assertEstimateStoragePaths(WORKSPACE, 'BID-1', [ok]), [ok]);
  assert.throws(() => assertEstimateStoragePaths(WORKSPACE, 'BID-1', [`${WORKSPACE}/bids/BID-2/1-plans.pdf`]), /outside/);
  assert.throws(() => assertEstimateStoragePaths(WORKSPACE, 'BID-1', [ok, ok]), /outside/);
});
