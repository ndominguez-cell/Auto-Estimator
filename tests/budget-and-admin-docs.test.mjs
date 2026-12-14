import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const compactSql = (sql) => sql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();

const MIGRATION = 'supabase/migrations/20260807140000_admin_docs_archive_budget.sql';

test('administrative document types are allowed by the schema and the app', async () => {
  const sql = compactSql(await source(MIGRATION));
  const lib = await source('lib/documents.ts');

  // The DB CHECK must be widened or every admin upload would be rejected.
  for (const t of ['insurance', 'bond', 'permit', 'contract', 'submittal']) {
    assert.match(sql, new RegExp(`'${t}'`), `${t} must be permitted by documents_type_check`);
    assert.match(lib, new RegExp(`'${t}'`), `${t} must exist in the app's document vocabulary`);
  }
  assert.match(sql, /drop constraint if exists documents_type_check/);
  // The pre-existing types must survive the constraint swap.
  for (const t of ['plans', 'specs', 'addendum', 'proposal', 'estimate', 'other']) {
    assert.match(sql, new RegExp(`'${t}'`), `${t} must remain valid`);
  }
});

test('filenames are auto-filed into the right administrative bucket', async () => {
  const { guessDocumentType } = await import('../lib/documents.ts');

  const cases = [
    ['ACORD-certificate-of-liability.pdf', 'insurance'],
    ['2026 COI - NGU Construction.pdf',    'insurance'],
    ['payment-bond-rider.pdf',             'bond'],
    ['surety.pdf',                         'bond'],
    ['city-permit-application.pdf',        'permit'],
    ['subcontract-agreement.docx',         'contract'],
    ['concrete-submittal-data.pdf',        'submittal'],
    ['C-3 grading plan.pdf',               'plans'],
    ['Division 32 spec.pdf',               'specs'],
    ['Addendum 2.pdf',                     'addendum'],
    ['random.txt',                         'other'],
  ];

  for (const [filename, expected] of cases) {
    assert.equal(guessDocumentType(filename), expected, `${filename} should file as ${expected}`);
  }

  // Administrative patterns must win over the generic "plan" catch-all, or a
  // permit document with "plan" in the name would land in the drawings.
  assert.equal(guessDocumentType('site permit plan.pdf'), 'permit');
});

test('a project can be archived instead of destroyed', async () => {
  const sql = compactSql(await source(MIGRATION));
  const route = await source('app/api/bids/[id]/archive/route.ts');
  const list = await source('app/(app)/bids/page.tsx');

  assert.match(sql, /alter table public\.bids add column if not exists archived_at timestamptz/);
  assert.match(route, /requireUser\(\)/);
  assert.match(route, /forbidNonWriter\(auth\.role\)/);
  assert.match(route, /\.eq\('workspace_id', auth\.workspaceId\)/);
  assert.match(route, /status: 404/, 'archiving a missing project must 404');

  // Archived projects leave every working view but stay reachable on their tab.
  assert.match(list, /const live = enriched\.filter\(e => !e\.archived\)/);
  assert.match(list, /activeTab === 'archived' \? archived :/);
  assert.match(list, /id: 'archived'/);
});

test('locking a budget snapshots the total and freezes the estimate', async () => {
  const sql = compactSql(await source(MIGRATION));
  const lock = await source('app/api/estimates/[id]/lock/route.ts');
  const patch = await source('app/api/estimates/[id]/route.ts');

  assert.match(sql, /add column if not exists locked_at\s+timestamptz/);
  assert.match(sql, /locked_total numeric\(12,2\)/);

  // The baseline is computed through the reconciler, not trusted from the row.
  assert.match(lock, /reconcileLineItems\(/);
  assert.match(lock, /computeEstimateTotals\(/);
  assert.match(lock, /locked_total: grandTotal/);
  assert.match(lock, /status: 409/, 'double-locking must be rejected');

  // Edits are refused while locked, or the schedule of values could drift.
  assert.match(patch, /locked_at/);
  assert.match(patch, /Unlock it before editing/);
  assert.match(patch, /status: 409/);

  // Unlocking deliberately keeps the snapshot.
  assert.match(lock, /update\(\{ locked_at: null, locked_by: null \}\)/);
  assert.doesNotMatch(lock, /locked_total: null/);
});

test('the line-item grid behaves like a spreadsheet', async () => {
  const grid = await source('components/estimates/LineItemGrid.tsx');

  // Keyboard walking and append-on-Enter.
  assert.match(grid, /e\.key === 'Enter'/);
  assert.match(grid, /e\.key === 'ArrowDown'/);
  assert.match(grid, /e\.key === 'ArrowUp'/);
  // Paste a block out of Excel: tabs are columns, newlines are rows.
  assert.match(grid, /handlePaste/);
  assert.match(grid, /split\('\\t'\)/);
  assert.match(grid, /clipboardData\.getData\('text\/plain'\)/);
  // Row operations an estimator expects.
  assert.match(grid, /function duplicateRow/);
  assert.match(grid, /function moveRow/);
  // Totals stay derived — never typed directly.
  assert.match(grid, /total: money\(\(Number\(item\.qty\) \|\| 0\) \* \(Number\(item\.unit_price\) \|\| 0\)\)/);
  assert.doesNotMatch(grid, /key: 'total'/);
});

test('a locked estimate is read-only in the editor', async () => {
  const editor = await source('app/(app)/estimates/[id]/EstimateEditor.tsx');

  assert.match(editor, /const isLocked = !!lockedAt/);
  assert.match(editor, /readOnly=\{isLocked\}/, 'the grid must be read-only when locked');
  assert.match(editor, /disabled=\{saving \|\| isLocked\}/);
  assert.match(editor, /disabled=\{reEvalLoading \|\| isLocked\}/);
});

test('proposal attachments are sent with the email and bounded in size', async () => {
  const gmail = await source('lib/gmail.ts');
  const send = await source('app/api/proposals/[id]/send/route.ts');
  const ui = await source('components/proposals/ProposalAttachments.tsx');

  // Multipart is only used when there is something to attach.
  assert.match(gmail, /multipart\/mixed; boundary=/);
  assert.match(gmail, /if \(attachments\.length === 0\)/);
  // Header injection via filename, and RFC 2045 line length.
  assert.match(gmail, /replace\(\/\["\\r\\n\]\/g, '_'\)/);
  assert.match(gmail, /replace\(\/\(\.\{76\}\)\/g, '\$1\\r\\n'\)/);

  // Oversized files are skipped and reported, never a silent failure.
  assert.match(send, /MAX_ATTACHMENT_BYTES/);
  assert.match(send, /attachments_skipped/);
  assert.match(send, /\.eq\('workspace_id', auth\.workspaceId\)/);

  assert.match(ui, /proposal_id: attach \? proposalId : null/);
});
