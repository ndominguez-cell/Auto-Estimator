import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  IMPORT_MAX_BODY_BYTES,
  normalizeSubscriptionImport,
} from '../lib/subscription-import.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (relativePath) => readFile(path.join(ROOT, relativePath), 'utf8');
const compactSql = (sql) => sql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();

function validEstimate(overrides = {}) {
  return {
    name: 'Demo takeoff',
    status: 'Draft',
    total_amount: 999999,
    markup_pct: 10,
    margin_pct: 8,
    ai_summary: 'Plan-based sitework takeoff.',
    notes: null,
    trades: ['Concrete'],
    line_items: [{
      trade: 'Concrete', description: 'Sidewalk', qty: 10, unit: 'SF',
      unit_price: 12.5, total: 125, basis: 'C-4',
    }],
    takeoff: {
      confidence: 'high', assumptions: ['Normal access'], exclusions: [],
      missing_documents: [], documents_reviewed: ['plans.pdf'], documents_skipped: [],
      adjustments: [{ kind: 'total_corrected', trade: 'Concrete', description: 'Sidewalk', was: 1, now: 125 }],
      analyzed_at: '2026-09-21T12:00:00.000Z',
    },
    totals: { grandTotal: 999999 },
    line_confidence: ['high'],
    ...overrides,
  };
}

function normalize(estimate = validEstimate(), overrides = {}) {
  return normalizeSubscriptionImport({
    estimate,
    bidId: 'BID-2026-001',
    workspaceId: '11111111-1111-4111-8111-111111111111',
    userId: '22222222-2222-4222-8222-222222222222',
    documents: [{
      storage_path: '11111111-1111-4111-8111-111111111111/bids/BID-2026-001/123-plans.pdf',
      name: 'plans.pdf', mime_type: 'application/pdf', file_size: 1200,
    }],
    ...overrides,
  });
}

test('normalizes a reconciled estimate using app math and marks its source', () => {
  const result = normalize();
  assert.equal(result.estimate.status, 'Draft');
  assert.equal(result.estimate.line_items[0].total, 125);
  assert.equal(result.estimate.total_amount, 148.5);
  assert.ok(!Object.hasOwn(result.estimate, 'workspace_id'));
  assert.ok(!Object.hasOwn(result.estimate, 'created_by'));
  assert.equal(result.takeoff.source, 'claude-code/ngu-takeoff');
  assert.deepEqual(result.takeoff.adjustments, validEstimate().takeoff.adjustments);
  assert.deepEqual(result.trades, ['Concrete']);
  assert.equal(result.documents[0].type, 'plans');
  assert.ok(!Object.hasOwn(result.estimate, 'totals'));
  assert.ok(!Object.hasOwn(result.estimate, 'line_confidence'));
});

test('normalized RPC payload is independent of the authorized caller identity', () => {
  const first = normalize();
  const second = normalize(undefined, { userId: '33333333-3333-4333-8333-333333333333' });
  assert.deepEqual(first, second);
  assert.ok(first.documents.every((document) => !Object.hasOwn(document, 'uploaded_by')));
});

test('rejects a line item outside the declared valid trade scope', () => {
  assert.throws(
    () => normalize(validEstimate({
      line_items: [{ trade: 'Electrical', description: 'Feed', qty: 1, unit: 'LS', unit_price: 10, total: 10 }],
    })),
    /not in the declared trade scope/,
  );
});

test('rejects non-finite, unsafe and database-overflowing numeric values', () => {
  for (const [field, value] of [['qty', Infinity], ['unit_price', Number.MAX_SAFE_INTEGER], ['total', NaN]]) {
    const estimate = validEstimate();
    estimate.line_items[0][field] = value;
    assert.throws(() => normalize(estimate), /finite|safe|range/i, `${field}=${value}`);
  }
  assert.throws(() => normalize(validEstimate({
    line_items: [{ trade: 'Concrete', description: 'Huge', qty: 1, unit: 'LS', unit_price: 10_000_000_000, total: 10_000_000_000 }],
  })), /database range/i);
});

test('requires exact tenant and project storage boundaries', () => {
  for (const storage_path of [
    'other-workspace/bids/BID-2026-001/plans.pdf',
    '11111111-1111-4111-8111-111111111111/bids/BID-2026-001-evil/plans.pdf',
    '11111111-1111-4111-8111-111111111111/bids/BID-2026-002/plans.pdf',
    '11111111-1111-4111-8111-111111111111/bids/BID-2026-001/../secret.pdf',
  ]) {
    assert.throws(() => normalize(undefined, { documents: [{ storage_path, name: 'plans.pdf', mime_type: 'application/pdf', file_size: 1 }] }), /storage path/i);
  }
  assert.doesNotThrow(() => normalize(undefined, { bidId: null, documents: [{
    storage_path: '11111111-1111-4111-8111-111111111111/bids/unfiled/123-plans.pdf',
    name: 'plans.pdf', mime_type: 'application/pdf', file_size: 1,
  }] }));
});

test('bounds body, documents, strings, arrays and line-item count', () => {
  assert.ok(IMPORT_MAX_BODY_BYTES >= 100_000 && IMPORT_MAX_BODY_BYTES <= 5_000_000);
  assert.throws(() => normalize(validEstimate({ name: 'x'.repeat(501) })), /name/i);
  assert.throws(() => normalize(validEstimate({ line_items: [] })), /line_items/i);
  assert.throws(() => normalize(validEstimate({ assumptions: [] }), { documents: new Array(101).fill(null) }), /documents/i);
});

test('import route authenticates writers, bounds input and delegates mutable checks to one atomic RPC', async () => {
  const route = await source('app/api/estimates/import/route.ts');
  assert.match(route, /requireUser\(\)/);
  assert.match(route, /forbidNonWriter\(auth\.role\)/);
  assert.match(route, /req\.body\?\.getReader\(\)/);
  assert.match(route, /IMPORT_MAX_BODY_BYTES/);
  assert.match(route, /reader\.cancel\(\)/);
  assert.match(route, /Invalid JSON/);
  assert.match(route, /Request body is too large/);
  assert.match(route, /idempotency_key/);
  assert.match(route, /p_idempotency_key: idempotencyKey/);
  assert.match(route, /\.rpc\('import_subscription_estimate'/);
  assert.doesNotMatch(route, /\.from\('estimates'\)\.insert/);
});

test('atomic import RPC rechecks caller membership, role, tenant, bid and storage paths', async () => {
  const sql = compactSql(await source('supabase/migrations/20260921120000_subscription_takeoff_import.sql'));
  assert.match(sql, /create or replace function public\.import_subscription_estimate/);
  assert.match(sql, /security definer set search_path = ''/);
  assert.match(sql, /auth\.uid\(\)/);
  assert.match(sql, /public\.workspace_members/);
  assert.match(sql, /v_role not in \('owner', 'admin', 'estimator'\)/);
  assert.match(sql, /public\.bids/);
  assert.match(sql, /workspace_id = p_workspace_id/);
  assert.match(sql, /storage\.objects/);
  assert.match(sql, /bucket_id = 'documents'/);
  assert.match(sql, /revoke execute on function public\.import_subscription_estimate/);
  assert.match(sql, /grant execute on function public\.import_subscription_estimate/);
  assert.match(sql, /to authenticated/);
  assert.doesNotMatch(sql, /to anon/);
  assert.match(sql, /insert into public\.estimates/);
  assert.match(sql, /insert into public\.documents/);
});

test('direct RPC calls enforce the complete normalized import contract in both SQL copies', async () => {
  for (const rel of [
    'supabase/migrations/20260921120000_subscription_takeoff_import.sql',
    'supabase/setup/01_full_setup.sql',
  ]) {
    const sql = compactSql(await source(rel));
    assert.match(sql, /takeoff_source is distinct from 'subscription'/, `${rel}: source gate`);
    assert.match(sql, /jsonb_typeof\(p_estimate->'total_amount'\) is distinct from 'number'/, `${rel}: numeric JSON types`);
    assert.match(sql, /round\(\(\(li->>'qty'\)::numeric \* \(li->>'unit_price'\)::numeric\), 2\)/, `${rel}: line total recomputation`);
    assert.match(sql, /v_expected_total/, `${rel}: estimate total recomputation`);
    assert.match(sql, /count\(distinct trade\).*<> cardinality\(p_trades\)/, `${rel}: unique trades`);
    assert.match(sql, /not \(trade = any\(v_valid_trades\)\)/, `${rel}: catalog-valid trades`);
    assert.match(sql, /jsonb_typeof\(p_takeoff->'confidence'\) = 'null'/, `${rel}: nullable confidence`);
    for (const field of ['assumptions', 'exclusions', 'missing_documents', 'documents_reviewed', 'documents_skipped']) {
      assert.match(sql, new RegExp(`jsonb_array_elements\\(p_takeoff->'${field}'\\)`), `${rel}: ${field} elements`);
    }
    assert.match(sql, /count\(distinct d->>'storage_path'\).*<> jsonb_array_length\(p_documents\)/, `${rel}: duplicate document paths`);
    assert.match(sql, /length\(btrim\(d->>'name'\)\).*between 1 and 255/, `${rel}: bounded document names`);
    assert.match(sql, /length\(btrim\(d->>'storage_path'\)\).*between 1 and 500/, `${rel}: bounded document paths`);
  }
  for (const rel of ['supabase/migrations/20260922120000_estimate_commit_recovery.sql', 'supabase/setup/01_full_setup.sql']) {
    const sql = compactSql(await source(rel));
    assert.match(sql, /p_estimate - 'created_by' - 'workspace_id' - 'bid_id'/, `${rel}: semantic estimate hash`);
    assert.match(sql, /d - 'uploaded_by' - 'workspace_id' - 'bid_id' - 'estimate_id'/, `${rel}: semantic document hash`);
  }
});

test('fresh setup contains the takeoff source setting and atomic import function', async () => {
  const setup = compactSql(await source('supabase/setup/01_full_setup.sql'));
  assert.match(setup, /takeoff_source text not null default 'subscription'/);
  assert.match(setup, /create or replace function public\.import_subscription_estimate/);
});

test('fresh setup is plain SQL and storage access is workspace scoped', async () => {
  const raw = await source('supabase/setup/01_full_setup.sql');
  const setup = compactSql(raw);
  assert.doesNotMatch(raw, /^\s*\d+\|/m, 'setup must not contain read-tool line prefixes');

  for (const broadPolicy of ['docs_upload', 'docs_read', 'docs_delete']) {
    assert.doesNotMatch(setup, new RegExp(`create policy "${broadPolicy}"`));
    assert.match(setup, new RegExp(`drop policy if exists "${broadPolicy}" on storage\\.objects`));
  }
  assert.match(setup, /create policy "docs_workspace_member" on storage\.objects/);
  assert.match(setup, /safe_uuid\(\(storage\.foldername\(name\)\)\[1\]\)/);
  assert.match(setup, /is_workspace_member\(safe_uuid\(\(storage\.foldername\(name\)\)\[1\]\)\)/);
  const privateHelper = setup.indexOf('create or replace function private.is_workspace_member');
  const privatePolicyUse = setup.indexOf('private.is_workspace_member(workspace_id)');
  assert.ok(privateHelper >= 0, 'fresh setup must define its private RLS helper');
  assert.ok(privateHelper < privatePolicyUse, 'private RLS helper must exist before a policy uses it');
});

test('New Estimate separates free subscription import from warned paid API takeoff', async () => {
  const ui = await source('app/(app)/estimates/new/page.tsx');
  assert.match(ui, /Import Subscription Takeoff/);
  assert.match(ui, /No API charge — processed externally/);
  assert.match(ui, /Paid API run/);
  assert.match(ui, /estimate\.app\.json/);
  assert.match(ui, /fetch\('\/api\/estimates\/import'/);
  assert.match(ui, /response\.status\s*>=\s*500/);
  assert.match(ui, /subscriptionImportRef/);
  assert.match(ui, /await discardUploads\(\[\.\.\.attempt\.storagePaths\]\)/);
});

test('automatic takeoff route refuses subscription mode and API source fixes the actual model', async () => {
  const route = await source('app/api/estimates/route.ts');
  assert.match(route, /resolveTakeoffModel\(workspace\.takeoff_source, workspace\.ai_models\)/);
  assert.match(route, /Import estimate\.app\.json/);
  assert.match(route, /takeoff_source: takeoffSource/);
  assert.match(route, /model/);
  const runner = await source('lib/estimator-runner.ts');
  assert.match(runner, /input\.model/);
  assert.match(runner, /workspaceAiModel\(service, workspaceId, 'estimator'\)/);
});

test('subscription imports fail closed unless the workspace is still in subscription mode', async () => {
  const sql = compactSql(await source('supabase/migrations/20260921120000_subscription_takeoff_import.sql'));
  assert.match(sql, /select w\.takeoff_source into v_takeoff_source/);
  assert.match(sql, /v_takeoff_source is distinct from 'subscription'/);
  const durable = compactSql(await source('supabase/migrations/20260922120000_estimate_commit_recovery.sql'));
  assert.match(durable, /v_takeoff_source is distinct from 'subscription'/);
});
