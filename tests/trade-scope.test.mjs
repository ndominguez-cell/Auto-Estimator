import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function source(relativePath) {
  return readFile(path.join(ROOT, relativePath), 'utf8');
}

function compactSql(sql) {
  return sql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();
}

test('trade-scope migration adds workspace defaults and a per-estimate scope column', async () => {
  const sql = compactSql(await source('supabase/migrations/20260807120000_trade_scope.sql'));

  assert.match(sql, /alter table public\.workspaces add column if not exists default_trades text\[\] not null default/);
  assert.match(sql, /alter table public\.estimates add column if not exists trades text\[\]/);
  // The out-of-the-box default stays NGU's self-performed trades.
  assert.match(sql, /'Concrete'/);
  assert.match(sql, /'Sitework'/);
});

test('the fresh-project setup script carries the same trade-scope columns', async () => {
  const setup = compactSql(await source('supabase/setup/01_full_setup.sql'));

  assert.match(setup, /default_trades text\[\] not null default array\[/);
  assert.match(setup, /trades\s+text\[\]/);
});

test('the estimator prompt is built from the selected scope, not a hardcoded trade list', async () => {
  const estimator = await source('lib/estimator.ts');

  assert.match(estimator, /export function buildScopeInstruction\(trades: string\[\]\): string/);
  assert.match(estimator, /BID SCOPE — price these trades and ONLY these trades:/);
  assert.match(estimator, /\$\{tradeScopeList\(scope\)\}/);
  // Work outside the chosen scope is excluded rather than silently priced.
  assert.match(estimator, /must NOT be priced — list it under exclusions instead/);
  // The scope must NOT live in the cached system half — a scope change there
  // invalidates the cached plan set and makes every re-run re-read every sheet.
  const protocolPrompt = estimator.split('export const ESTIMATOR_PROTOCOL_PROMPT')[1]?.split('export function buildScopeInstruction')[0] ?? '';
  assert.doesNotMatch(protocolPrompt, /tradeScopeList|BID SCOPE — price these trades/);
});

test('both AI takeoff paths prompt with the resolved scope', async () => {
  // Creation and re-analysis share one module now that both run as jobs.
  const code = await source('lib/estimator-runner.ts');
  const prompts = code.match(/buildScopeInstruction\(scopeTrades\)/g) ?? [];

  assert.equal(prompts.length, 2, 'both takeoff runners must prompt with the resolved scope');
  assert.match(code, /normalizeTrades\(/, 'the runner must sanitize incoming trade lists');
  // The scope reaches the model in the request, after the (cached) documents —
  // never as a fixed default-scope prompt.
  assert.doesNotMatch(code, /buildEstimatorSystemPrompt\(DEFAULT_TRADE_SCOPE\)/);
});

test('a new estimate falls back to the workspace default trades', async () => {
  const create = await source('lib/estimator-runner.ts');

  assert.match(create, /return normalizeTrades\(data\?\.default_trades, DEFAULT_TRADE_SCOPE\)/);
  assert.match(create, /const workspaceTrades = await workspaceDefaultTrades\(service, workspaceId\)/);
  assert.match(create, /const scopeTrades = normalizeTrades\(input\.trades, workspaceTrades\)/);
});

test('settings only reports saved scope after the requested write persists', async () => {
  const settings = await source('app/api/settings/route.ts');
  const create = await source('lib/estimator-runner.ts');
  const patch = await source('app/api/estimates/[id]/route.ts');

  assert.match(settings, /updates\.default_trades = trades/);
  assert.match(settings, /\.update\(updates\)/);
  assert.match(settings, /\.select\('id'\)/);
  assert.match(settings, /if \(error\) return NextResponse\.json/);
  assert.match(settings, /if \(!written\) return NextResponse\.json/);
  // Paid creation now requires the atomic commit migration and includes scope
  // in that transaction; ordinary editing retains its compatibility fallback.
  assert.match(create, /p_trades: scopeTrades/);
  assert.match(create, /commit_estimate_create_job/);
  assert.match(patch, /run the trade-scope migration/);
  assert.doesNotMatch(patch, /update\(\{ line_items, markup_pct: markup, margin_pct: margin, status, notes, trades/);
});

test('settings and the estimating window share one trade picker', async () => {
  const picker = await source('components/ui/TradeScopePicker.tsx');
  const settingsUi = await source('app/(app)/settings/SettingsTabs.tsx');
  const newEstimate = await source('app/(app)/estimates/new/page.tsx');
  const editor = await source('app/(app)/estimates/[id]/EstimateEditor.tsx');

  assert.match(picker, /export default function TradeScopePicker/);
  for (const [name, code] of Object.entries({ settingsUi, newEstimate, editor })) {
    assert.match(code, /import TradeScopePicker from '@\/components\/ui\/TradeScopePicker'/, `${name} must use the shared picker`);
    assert.match(code, /<TradeScopePicker/, `${name} must render the picker`);
  }
  // The estimating window starts from the workspace defaults but can add on.
  assert.match(newEstimate, /setTrades\(defaults\)/);
  assert.match(editor, /initialTrades\?\.length \? initialTrades : defaultTrades/);
  assert.match(editor, /body: JSON\.stringify\(\{[^}]*trades[^}]*\}\)/);
});
