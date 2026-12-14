import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { csvCell, toCsv } from '../lib/csv.mjs';
import { crumbLabel, crumbsFromPath } from '../lib/nav-labels.mjs';
import { searchPattern } from '../lib/search-query.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (relativePath) => readFile(path.join(ROOT, relativePath), 'utf8');

test('breadcrumbs hide record ids and name every section', () => {
  assert.equal(crumbLabel('cost-intel'), 'Cost Intel');
  assert.equal(crumbLabel('win-loss'), 'Win / Loss');
  assert.equal(crumbLabel('BID-2026-014', 'bids'), 'BID-2026-014');
  const id = '8c1b0a2e-4d5f-4a1b-9c3d-1234567890ab';
  assert.equal(crumbLabel(id, 'estimates'), 'Estimate');
  assert.equal(crumbLabel(id, 'proposals'), 'Proposal');
  assert.equal(crumbLabel(id, 'applications'), 'Pay application');
  const crumbs = crumbsFromPath(`/estimates/${id}/print`);
  assert.deepEqual(crumbs.map((crumb) => crumb.label), ['Estimates', 'Estimate', 'Print']);
  assert.equal(crumbs[0].href, '/estimates');
  assert.equal(crumbs.at(-1).href, undefined);
});

test('csv export neutralizes formulas and quotes commas', () => {
  assert.equal(csvCell('=cmd'), "'=cmd");
  assert.equal(csvCell('Alamo, TX'), '"Alamo, TX"');
  assert.equal(csvCell(null), '');
  const csv = toCsv(['Project', 'GC'], [['Site work', 'Sample GC']]);
  assert.match(csv, /Project,GC\r\nSite work,Sample GC\r\n/);
});

test('search ignores wildcard characters and short queries', () => {
  assert.equal(searchPattern('  a '), null);
  assert.equal(searchPattern('%%'), null);
  assert.equal(searchPattern('alamo%_'), '%alamo%');
  assert.equal(searchPattern('  loop 1604 '), '%loop 1604%');
});

test('demo chrome does not advertise fake controls or fake trends', async () => {
  const dashboard = await source('app/(app)/dashboard/page.tsx');
  assert.doesNotMatch(dashboard, /\+3 wk|\+4 pts|Win Rate \(TTM\)|Sync Gmail/);
  const settings = await source('app/(app)/settings/page.tsx');
  assert.doesNotMatch(settings, /Save Company Info|Save Preferences|Coming Soon|CA-1234567/);
  const sidebar = await source('components/layout/Sidebar.tsx');
  assert.doesNotMatch(sidebar, /Re-run Onboarding/);
  const bids = await source('app/(app)/bids/page.tsx');
  assert.doesNotMatch(bids, /Synced with Gmail, PlanHub, Procore/);
  assert.match(bids, /\/api\/bids\/export/);
  const proposal = await source('app/(app)/proposals/[id]/page.tsx');
  assert.doesNotMatch(proposal, /Adjust Tone|Attach File/);
});
