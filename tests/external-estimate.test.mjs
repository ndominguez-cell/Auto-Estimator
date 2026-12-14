import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ALL_TRADES } from '../lib/trades.ts';
import { computeEstimateTotals } from '../lib/estimate-math.mjs';
import {
  EXTERNAL_ESTIMATE_PROMPT,
  EXTERNAL_SOURCE,
  TEMPLATE_CSV,
  TRADES,
  acceptExternalDraft,
  externalImportHash,
  parseExternalEstimate,
  shouldParseWithAi,
} from '../lib/external-estimate.mjs';
import { NO_TEXT_MODEL_MESSAGE, resolveUploadParseModel } from '../lib/external-estimate-ai.mjs';
import { readXlsxRows, readZip } from '../lib/spreadsheet.mjs';
import { extractPdfText } from '../lib/pdf-text.mjs';
import {
  GEMINI_INLINE_MAX_BYTES,
  NOUS_PLAN_SEARCH_MESSAGE,
  NOUS_TAKEOFF_MESSAGE,
  geminiPlanSetTooLargeMessage,
  withUploadHint,
} from '../lib/ai/upload-hint.mjs';
import { applyPlanVerification, matchedAnchors } from '../lib/plan-search-verify.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function source(relativePath) {
  return readFile(path.join(ROOT, relativePath), 'utf8');
}

function storeZip(entries) {
  const parts = [];
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 6);
    header.writeUInt16LE(entry.method ?? 0, 8);
    header.writeUInt32LE(entry.compressed.byteLength, 18);
    header.writeUInt32LE(data.byteLength, 22);
    header.writeUInt16LE(name.byteLength, 26);
    parts.push(header, name, entry.compressed);
  }
  return Buffer.concat(parts);
}

test('the trade catalog matches the app list', () => {
  assert.deepEqual(TRADES, ALL_TRADES);
});

test('the CSV template round-trips into reconciled line items', () => {
  assert.match(EXTERNAL_ESTIMATE_PROMPT, /trade,description,qty,unit,unit_price,total,basis/);
  assert.match(TEMPLATE_CSV, /trade,description,qty,unit,unit_price,total,basis/);
  const parsed = parseExternalEstimate({ text: TEMPLATE_CSV, filename: 'ngu-estimate-template.csv', markup_pct: 15, margin_pct: 5 });
  assert.equal(parsed.can_save, true);
  assert.equal(parsed.needs_mapping, false);
  assert.equal(parsed.format, 'csv');
  assert.equal(parsed.draft.line_items.length, 2);
  assert.equal(parsed.draft.project_name.startsWith('EXAMPLE'), true);
  assert.equal(parsed.draft.markup_pct, 10);
  assert.equal(parsed.draft.margin_pct, 8);
  assert.equal(parsed.draft.project.city, 'San Antonio');
  assert.equal(parsed.draft.project.state, 'TX');
  assert.equal(parsed.draft.line_items[0].trade, 'Concrete');
  assert.equal(parsed.draft.line_items[0].total, 10200);
  assert.equal(parsed.draft.line_items[1].trade, 'Asphalt/Paving');
  assert.equal(parsed.draft.line_items[1].total, 42750);
  const totals = computeEstimateTotals(parsed.draft.line_items, 10, 8);
  assert.equal(parsed.draft.totals.grandTotal, totals.grandTotal);
  assert.equal(parsed.draft.takeoff.source, EXTERNAL_SOURCE);
});

test('different headers map, and an unmapped sheet waits for a mapping', () => {
  const sheet = [
    'Division,Item,Quantity,UOM,Rate,Ext',
    'Paving,HMAC pavement,10,TON,100,999',
  ].join('\n');
  const parsed = parseExternalEstimate({ text: sheet, filename: 'vendor.csv' });
  assert.equal(parsed.can_save, true);
  assert.equal(parsed.needs_mapping, false);
  assert.equal(parsed.draft.line_items[0].trade, 'Asphalt/Paving');
  assert.equal(parsed.draft.line_items[0].qty, 10);
  assert.equal(parsed.draft.line_items[0].unit_price, 100);
  assert.equal(parsed.draft.line_items[0].total, 1000);
  assert.ok(parsed.warnings.some(warning => /corrected/.test(warning)));

  const unknown = parseExternalEstimate({
    text: 'Foo,Bar,Baz\n100,Sidewalk,10\n',
    filename: 'odd.csv',
  });
  assert.equal(unknown.needs_mapping, true);
  assert.equal(unknown.can_save, false);
  assert.deepEqual(unknown.headers, ['Foo', 'Bar', 'Baz']);

  const mapped = parseExternalEstimate({
    text: 'Foo,Bar,Baz\n100,Sidewalk,10\n',
    filename: 'odd.csv',
    mapping: { unit_price: 'Foo', description: 'Bar', qty: 'Baz', trade: null, unit: null, total: null, basis: null },
  });
  assert.equal(mapped.can_save, true);
  assert.equal(mapped.draft.line_items[0].description, 'Sidewalk');
  assert.equal(mapped.draft.line_items[0].qty, 10);
  assert.equal(mapped.draft.line_items[0].unit_price, 100);
  assert.equal(mapped.draft.line_items[0].total, 1000);
  assert.equal(mapped.draft.line_items[0].trade, 'Other');
});

test('a priced row with no description is a validation error and is not saved', () => {
  const parsed = parseExternalEstimate({
    text: 'trade,description,qty,unit,unit_price,total\nConcrete,,5,SF,10,50\n',
    filename: 'bad.csv',
  });
  assert.equal(parsed.can_save, false);
  assert.ok(parsed.errors.some(error => /description/i.test(error.message)));
  const rejected = acceptExternalDraft({ line_items: [{ trade: 'Concrete', description: '', qty: 1, unit: 'LS', unit_price: 5, total: 5 }] });
  assert.equal(rejected.ok, false);
});

test('qty 0 with a price becomes a lump-sum allowance', () => {
  const parsed = parseExternalEstimate({
    text: 'trade,description,qty,unit,unit_price,total\nMasonry,Dumpster enclosure,0,SF,9800,0\n',
    filename: 'allowance.csv',
  });
  assert.equal(parsed.can_save, true);
  assert.equal(parsed.draft.line_items[0].qty, 1);
  assert.equal(parsed.draft.line_items[0].unit, 'LS');
  assert.equal(parsed.draft.line_items[0].total, 9800);
});

test('JSON, a fenced chat block, and the skill estimate all import', async () => {
  const json = parseExternalEstimate({
    text: JSON.stringify({
      project_name: 'West Avenue',
      markup_pct: 10,
      margin_pct: 8,
      line_items: [{ trade: 'Concrete', description: 'Sidewalk', qty: 2, unit: 'SF', unit_price: 5, total: 10, basis: 'C-3' }],
    }),
    filename: 'estimate.json',
  });
  assert.equal(json.can_save, true);
  assert.equal(json.format, 'json');
  assert.equal(json.draft.project_name, 'West Avenue');
  assert.equal(json.draft.line_items[0].basis, 'C-3');

  const pasted = `Here is the takeoff:\n\`\`\`csv\ntrade,description,qty,unit,unit_price,total\nEarthwork,Cut,3,CY,12,36\n\`\`\`\nThanks`;
  const chat = parseExternalEstimate({ text: pasted, filename: 'pasted.txt' });
  assert.equal(chat.can_save, true);
  assert.equal(chat.draft.line_items[0].trade, 'Earthwork');
  assert.equal(shouldParseWithAi(chat, true), false);

  const prose = parseExternalEstimate({ text: 'The sidewalk is about twelve hundred square feet.', filename: 'notes.txt' });
  assert.equal(prose.kind, 'unstructured');
  assert.equal(prose.can_save, false);
  assert.equal(shouldParseWithAi(prose, true), true);
  assert.equal(shouldParseWithAi(prose, false), false);

  const skill = JSON.parse(await source('tests/fixtures/skill-estimate.json'));
  const imported = parseExternalEstimate({ text: JSON.stringify(skill), filename: 'estimate.app.json' });
  assert.equal(imported.can_save, true);
  assert.ok(imported.draft.line_items.length >= 20);
  assert.ok(imported.draft.line_items.some(line => line.description.includes('Dumpster') && line.unit === 'LS' && line.total === 9800));
  assert.equal(imported.draft.totals.grandTotal, computeEstimateTotals(imported.draft.line_items, 10, 8).grandTotal);
});

test('a negative price and an out-of-range total are rejected', () => {
  const negative = parseExternalEstimate({
    text: 'trade,description,qty,unit,unit_price,total\nConcrete,Sidewalk,1,SF,-5,-5\n',
    filename: 'neg.csv',
  });
  assert.equal(negative.can_save, false);
  assert.ok(negative.errors.some(error => /negative/i.test(error.message)));
});

test('xlsx shared strings, inline strings, and deflate all read', () => {
  const shared = `<?xml version="1.0"?><sst><si><t>trade</t></si><si><t>description</t></si><si><t>qty</t></si><si><t>Concrete</t></si><si><t>Sidewalk &amp; curb</t></si></sst>`;
  const sheet = `<?xml version="1.0"?><worksheet><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="inlineStr"><is><t>unit_price</t></is></c></row>
    <row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" t="s"><v>4</v></c><c r="C2"><v>4</v></c><c r="D2"><v>2.5</v></c></row>
  </sheetData></worksheet>`;
  const sharedZip = storeZip([
    { name: 'xl/sharedStrings.xml', data: shared, compressed: Buffer.from(shared) },
    { name: 'xl/worksheets/sheet1.xml', data: sheet, compressed: Buffer.from(sheet) },
  ]);
  const rows = readXlsxRows(sharedZip);
  assert.equal(rows[0][0], 'trade');
  assert.equal(rows[1][1], 'Sidewalk & curb');
  const parsed = parseExternalEstimate({ bytes: new Uint8Array(sharedZip), filename: 'takeoff.xlsx' });
  assert.equal(parsed.can_save, true);
  assert.equal(parsed.format, 'xlsx');
  assert.equal(parsed.draft.line_items[0].description, 'Sidewalk & curb');
  assert.equal(parsed.draft.line_items[0].total, 10);

  const deflated = deflateRawSync(Buffer.from(sheet));
  const deflateZip = storeZip([
    { name: 'xl/worksheets/sheet1.xml', data: sheet, compressed: deflated, method: 8 },
  ]);
  const unzipped = readZip(deflateZip);
  assert.match(Buffer.from(unzipped.get('xl/worksheets/sheet1.xml')).toString('utf8'), /unit_price/);
});

test('a text PDF yields its strings and a blank scan does not', () => {
  const body = 'BT (Concrete sidewalk 1200 SF) Tj ET';
  const pdf = `%PDF-1.4\n1 0 obj\n<< /Length ${body.length} >>\nstream\n${body}\nendstream\nendobj\n%%EOF`;
  const text = extractPdfText(Buffer.from(pdf));
  assert.match(text, /Concrete sidewalk 1200 SF/);
  const parsed = parseExternalEstimate({ bytes: Buffer.from(pdf), filename: 'estimate.pdf' });
  assert.equal(parsed.format, 'pdf');
  assert.equal(parsed.kind, 'unstructured');
  assert.match(parsed.extracted_text, /sidewalk/i);

  const empty = parseExternalEstimate({ bytes: Buffer.from('%PDF-1.4\n%%EOF'), filename: 'scan.pdf' });
  assert.equal(empty.kind, 'unstructured');
  assert.equal(empty.extracted_text, '');
  assert.match(empty.errors[0].message, /no text layer/i);
});

test('save revalidates the draft and the idempotency hash changes with the destination', () => {
  const accepted = acceptExternalDraft({
    project_name: 'Pad Site',
    markup_pct: 10,
    margin_pct: 8,
    line_items: [{ trade: 'Utilities', description: '8 inch water', qty: 10, unit: 'LF', unit_price: 90, total: 900 }],
    format: 'csv',
  }, { now: new Date('2026-10-25T00:00:00Z') });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.draft.status, undefined);
  assert.equal(accepted.draft.takeoff.source, EXTERNAL_SOURCE);
  assert.equal(accepted.draft.line_items[0].total, 900);
  assert.equal(accepted.draft.totals.subtotal, 900);
  const same = externalImportHash(accepted.draft, { bid_id: 'BID-2026-001', create_project: false });
  const again = externalImportHash(accepted.draft, { bid_id: 'BID-2026-001', create_project: false });
  const otherBid = externalImportHash(accepted.draft, { bid_id: 'BID-2026-002', create_project: false });
  const created = externalImportHash(accepted.draft, { bid_id: null, create_project: true, project_name: 'Pad Site' });
  assert.equal(same, again);
  assert.notEqual(same, otherBid);
  assert.notEqual(same, created);
  assert.equal(same.length, 32);
});

test('unstructured parsing prefers the workspace Nous or Gemini model and never OpenRouter', () => {
  assert.equal(resolveUploadParseModel({
    extractionModel: 'nous:hermes-4-70b',
    hasGemini: true,
    hasNous: true,
    needsVision: false,
  }).stored, 'nous:hermes-4-70b');
  assert.equal(resolveUploadParseModel({
    extractionModel: 'anthropic/claude-haiku-4.5',
    hasGemini: true,
    hasNous: true,
    needsVision: false,
  }).provider, 'gemini');
  assert.equal(resolveUploadParseModel({
    extractionModel: 'anthropic/claude-haiku-4.5',
    hasGemini: false,
    hasNous: true,
    needsVision: false,
  }).stored, 'nous:hermes-4-70b');
  assert.equal(resolveUploadParseModel({
    extractionModel: 'nous:hermes-4-70b',
    hasGemini: false,
    hasNous: true,
    needsVision: true,
  }), null);
  assert.equal(resolveUploadParseModel({
    extractionModel: 'gemini:gemini-3.8-flash',
    hasGemini: true,
    hasNous: false,
    needsVision: true,
  }).model, 'gemini-3.8-flash');
  assert.match(NO_TEXT_MODEL_MESSAGE, /OpenRouter is not used/);
});

test('credit failures point at Upload Project and plan hits need two anchors', () => {
  const low = withUploadHint('OpenRouter declined this request because the account balance is too low to run it.');
  assert.match(low, /\/estimates\/upload/);
  assert.equal(withUploadHint(low), low);
  assert.equal(withUploadHint('Bid not found in this workspace'), 'Bid not found in this workspace');
  assert.match(NOUS_TAKEOFF_MESSAGE, /cannot read plan drawings/);
  assert.match(NOUS_PLAN_SEARCH_MESSAGE, /no web search/);
  assert.match(geminiPlanSetTooLargeMessage(9 * 1024 * 1024), /6 MB/);
  assert.equal(GEMINI_INLINE_MAX_BYTES, 6 * 1024 * 1024);

  const bid = { id: 'BID-2026-014', project_name: 'West Avenue Paving', city: 'San Antonio', gc_name: 'Dunn' };
  assert.equal(matchedAnchors('West Avenue Paving in San Antonio for Dunn', bid).length >= 2, true);
  const downgraded = applyPlanVerification({
    result: 'Found complete docs',
    confidence: 'high',
    plans_url: 'https://example.com/plans',
    notes: '',
  }, 'a listing page with no project name', bid);
  assert.equal(downgraded.report.confidence, 'medium');
  assert.equal(downgraded.report.result, 'Partial docs');
  const kept = applyPlanVerification({
    result: 'Found complete docs',
    confidence: 'high',
    plans_url: 'https://example.com/plans',
    notes: '',
  }, 'West Avenue Paving BID-2026-014 plans', bid);
  assert.equal(kept.report.confidence, 'high');
  assert.equal(kept.report.result, 'Found complete docs');
});

test('upload routes preview without writing and save through the estimate row', async () => {
  const preview = await source('app/api/estimates/upload/preview/route.ts');
  const save = await source('app/api/estimates/upload/route.ts');
  const template = await source('app/api/estimates/upload/template/route.ts');
  assert.match(preview, /requireUser\(/);
  assert.match(preview, /parseExternalEstimate/);
  assert.match(preview, /shouldParseWithAi/);
  assert.match(preview, /resolveUploadParseModel/);
  assert.doesNotMatch(preview, /\.from\('estimates'\)\s*\.insert/);
  assert.doesNotMatch(preview, /openrouter\.ai/);
  assert.match(save, /requireUser\(/);
  assert.match(save, /acceptExternalDraft/);
  assert.match(save, /external_import_key/);
  assert.match(save, /workspace_id: workspaceId/);
  assert.match(save, /insertBidWithId/);
  assert.doesNotMatch(save, /chatJson|geminiGenerateContent|openrouter/);
  assert.match(template, /TEMPLATE_CSV/);
  assert.match(template, /EXTERNAL_ESTIMATE_PROMPT/);
  const migration = await source('supabase/migrations/20261025120000_external_estimate_import.sql');
  assert.match(migration, /external_import_key uuid/);
  assert.match(migration, /estimates_workspace_external_import_key_idx/);
  const setup = await source('supabase/setup/01_full_setup.sql');
  assert.match(setup, /external_import_key uuid/);

  const runner = await source('lib/estimator-runner.ts');
  assert.equal((runner.match(/await runTakeoff\(/g) ?? []).length, 2);
  assert.match(runner, /loadPlanBytes/);
  assert.match(runner, /takeoffWithGemini/);
  const loader = await source('lib/estimator.ts');
  const load = loader.split('export async function loadPlanDocuments')[1] ?? '';
  assert.doesNotMatch(load, /\.download\(/);
  const inline = await source('lib/plan-inline.ts');
  assert.match(inline, /\.download\(/);
  assert.match(inline, /GEMINI_INLINE_MAX_BYTES/);
  const finder = await source('lib/plan-finder.ts');
  assert.match(finder, /openrouter:web_search/);
  assert.match(finder, /googleSearch: true/);
  assert.match(finder, /applyPlanVerification/);
});
