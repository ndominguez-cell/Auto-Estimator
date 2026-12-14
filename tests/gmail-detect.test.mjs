import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { chatRetryDelayMs, geminiChatBody, nousChatBody } from '../lib/ai/providers.mjs';
import {
  BID_KEYWORD_QUERY,
  GEMINI_EXTRACTION_PACE_MS,
  KEYWORD_SCAN_LIMIT,
  LABELED_SCAN_LIMIT,
  LABELED_WINDOW_QUERY,
  NOUS_EXTRACTION_PACE_MS,
  classifyDocument,
  describeExtractionThrow,
  describeGmailScan,
  extractEmailContent,
  extractionFailureReason,
  extractionPaceMs,
  findLabelId,
  findSameProjectBid,
  isSignatureImage,
  listDocumentAttachments,
  mergeBidPatch,
  noteExtractionError,
  parseFromHeader,
  plainTextIsUseless,
  projectTokens,
  sameProjectName,
  selectScanTargets,
  shouldUseHtmlBody,
  stripLeakedCss,
} from '../lib/gmail-message.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (rel) => readFile(path.join(ROOT, rel), 'utf8');

function b64(text) {
  return Buffer.from(text, 'utf8').toString('base64url');
}

function part(mimeType, text, extra = {}) {
  return {
    mimeType,
    ...extra,
    body: text == null ? (extra.body ?? {}) : { data: b64(text), ...(extra.body ?? {}) },
  };
}

function novelCss(chars = 1800) {
  let css = '@media only screen and (max-width: 600px) {\n  .wrapper { width: 100% !important; }\n';
  while (css.length < chars) {
    css += `  .c${css.length} { margin: 0; padding: 0; color: #1a3a5c; }\n`;
  }
  css += '}\n#outlook a { padding: 0; }\nbody { margin: 0; padding: 0; }\n';
  return css;
}

const PROCORE_HTML = `<html><body>
  <p></p>
  <h1>Invitation to bid on Woodlawn Pines (Rehab)</h1>
  <p>Bid Due: October 16, 2026 at 2:00 PM</p>
  <p>Franklin Construction LTD</p>
  <a href="https://app.procore.com/projects/woodlawn-pines">Open in Procore</a>
</body></html>`;

const NOVEL_PLAIN = `${novelCss(1800)}
Invitation to Bid
Martinizing Cleaners - The Colony
This project has been awarded to Novel Builders.
Please submit pricing for the site work.
Bids due November 6, 2026.
`;

const XS_FM423_HTML = `<html><body>
  <p>Bid Invite - FM 423 and Lone Star Ranch Civils</p>
  <p>Please review the plans and send pricing.</p>
  <a href="https://app.box.com/s/fm423-plans">Plans on Box</a>
</body></html>`;

const XS_VICTORY_HTML = `<html><body>
  <p>Bid Invite - Victory Shops at Creekside - Little Elm Due 11/03/2026</p>
  <p>Bid Due: November 3, 2026</p>
  <a href="https://app.box.com/s/victory-shops">Box documents</a>
</body></html>`;

function procorePayload() {
  return {
    mimeType: 'multipart/mixed',
    parts: [
      {
        mimeType: 'multipart/alternative',
        parts: [
          part('text/plain', ''),
          part('text/html', PROCORE_HTML),
        ],
      },
      {
        mimeType: 'image/png',
        filename: 'image001.png',
        body: { attachmentId: 'sig', size: 2048 },
      },
      {
        mimeType: 'application/pdf',
        filename: 'Woodlawn-Plans.pdf',
        body: { attachmentId: 'pdf', size: 80000 },
      },
    ],
  };
}

// ============================================================
// MIME: empty plain part, CSS dumped into plain, signature images
// ============================================================

test('a Procore invite with an empty plain part is read from the HTML, including Bid Due', () => {
  const content = extractEmailContent(procorePayload());

  assert.equal(content.usedHtml, true);
  assert.match(content.text, /Woodlawn Pines \(Rehab\)/);
  assert.match(content.text, /Bid Due: October 16, 2026 at 2:00 PM/);
  assert.match(content.text, /Franklin Construction LTD/);
  assert.ok(content.links.includes('https://app.procore.com/projects/woodlawn-pines'));
  assert.doesNotMatch(content.text, /<h1/);
});

test('a base64url body round-trips characters the standard alphabet would mangle', () => {
  const payload = part('text/plain', 'Bid Due >> plans ~ subject?');
  const content = extractEmailContent(payload);
  assert.match(content.text, /Bid Due >> plans ~ subject\?/);
});

test('Novel Builders plain text loses the leading stylesheet and keeps the invite', () => {
  assert.ok(novelCss(1800).length >= 1800);
  const stripped = stripLeakedCss(NOVEL_PLAIN);

  assert.doesNotMatch(stripped, /@media/);
  assert.doesNotMatch(stripped, /padding:\s*0/);
  assert.doesNotMatch(stripped, /margin:\s*0/);
  assert.match(stripped, /Invitation to Bid/);
  assert.match(stripped, /Martinizing Cleaners - The Colony/);
  assert.match(stripped, /awarded to Novel Builders/);
  assert.match(stripped, /submit pricing/);
  assert.equal(plainTextIsUseless(NOVEL_PLAIN), false);

  const content = extractEmailContent(part('text/plain', NOVEL_PLAIN));
  assert.equal(content.usedHtml, false);
  assert.match(content.text, /Martinizing Cleaners - The Colony/);
  assert.doesNotMatch(content.text, /@media/);
});

test('a normal email that mentions margin in prose is not treated as CSS', () => {
  const text = 'From: estimating@gc.example\nSubject: ITB\n\nPlease hold a 10% margin and send pricing for the paving.';
  assert.equal(stripLeakedCss(text), text);
  assert.equal(plainTextIsUseless(text), false);
});

test('HTML is used when the plain part is a stub that dropped Bid Due', () => {
  const plain = 'You have a new message in Procore.';
  const htmlText = 'Invitation to bid on Woodlawn Pines. Bid Due: October 16, 2026.';
  assert.equal(shouldUseHtmlBody(plain, htmlText), true);
  assert.equal(shouldUseHtmlBody(htmlText, htmlText), false);
  assert.equal(shouldUseHtmlBody('', ''), false);

  const content = extractEmailContent({
    mimeType: 'multipart/alternative',
    parts: [
      part('text/plain', plain),
      part('text/html', XS_VICTORY_HTML),
    ],
  });
  assert.equal(content.usedHtml, true);
  assert.match(content.text, /Victory Shops at Creekside/);
  assert.match(content.text, /Bid Due: November 3, 2026/);
  assert.ok(content.links.includes('https://app.box.com/s/victory-shops'));
});

test('XS Construction Box links survive an empty plain part', () => {
  const content = extractEmailContent({
    mimeType: 'multipart/alternative',
    parts: [
      part('text/plain', ' '),
      part('text/html', XS_FM423_HTML),
    ],
  });
  assert.equal(content.usedHtml, true);
  assert.match(content.text, /FM 423 and Lone Star Ranch Civils/);
  assert.ok(content.links.includes('https://app.box.com/s/fm423-plans'));
});

test('Outlook signature images are not saved as plan documents', () => {
  for (const name of ['image001.png', 'image002.JPG', 'image010.gif', 'image003.jpeg']) {
    assert.equal(isSignatureImage(name), true, name);
  }
  for (const name of ['Woodlawn-Plans.pdf', 'site-photo.png', 'IMG_1234.png', 'image1.png', 'plans-image001.pdf']) {
    assert.equal(isSignatureImage(name), false, name);
  }

  const files = listDocumentAttachments(procorePayload());
  assert.deepEqual(files.map(file => file.filename), ['Woodlawn-Plans.pdf']);
  assert.equal(classifyDocument('Woodlawn-Plans.pdf'), 'plans');
  assert.equal(classifyDocument('Addendum 2.pdf'), 'addendum');
  assert.equal(classifyDocument('site-photo.png'), 'plans');
});

// ============================================================
// Label first, then keywords — the 60 cap must not starve the label
// ============================================================

test('the PROJECTS TO BID label is found by name and is searched without keywords', () => {
  assert.equal(findLabelId([
    { id: 'INBOX', name: 'INBOX' },
    { id: 'Label_9', name: 'PROJECTS TO BID' },
  ]), 'Label_9');
  assert.equal(findLabelId([{ id: 'Label_2', name: 'Work/PROJECTS TO BID' }]), 'Label_2');
  assert.equal(findLabelId([{ id: 'Label_3', name: 'projects to bid ' }]), 'Label_3');
  assert.equal(findLabelId([{ id: 'Label_4', name: 'Something else' }]), null);
  assert.equal(findLabelId(null), null);

  assert.match(LABELED_WINDOW_QUERY, /newer_than:21d/);
  assert.doesNotMatch(LABELED_WINDOW_QUERY, /invitation to bid/);
  assert.match(BID_KEYWORD_QUERY, /invitation to bid/);
  assert.match(BID_KEYWORD_QUERY, /bids due/);
  assert.match(BID_KEYWORD_QUERY, /newer_than:21d/);
  assert.equal(LABELED_SCAN_LIMIT >= 111, true);
  assert.equal(KEYWORD_SCAN_LIMIT, 60);
});

test('labeled mail is scanned in full even when the keyword page is the same 60 messages', () => {
  const labeled = Array.from({ length: 111 }, (_, i) => `L${i}`);
  // The old single query took maxResults=60. If those 60 were a slice of the
  // label, the other labeled invitations were never read.
  const keywordPage = labeled.slice(0, 60);
  const targets = selectScanTargets(labeled, keywordPage);

  assert.equal(targets.length, 111);
  assert.ok(targets.every(target => target.labelled));
  assert.equal(targets[0].id, 'L0');
  assert.equal(targets[110].id, 'L110');
});

test('keyword matches the label did not catch still fit in the 60 cap', () => {
  const labeled = Array.from({ length: 200 }, (_, i) => `L${i}`);
  const keyword = [...labeled.slice(0, 80), 'K1', 'K2', 'K3'];
  const targets = selectScanTargets(labeled, keyword);
  const labelled = targets.filter(target => target.labelled);
  const keywords = targets.filter(target => !target.labelled);

  assert.equal(labelled.length, LABELED_SCAN_LIMIT);
  assert.deepEqual(keywords.map(target => target.id), ['K1', 'K2', 'K3']);
  assert.equal(targets[0].labelled, true);
  assert.equal(new Set(targets.map(target => target.id)).size, targets.length);
});

// ============================================================
// Failures are not "not a bid", and 402 / repeated 429 stop the scan
// ============================================================

test('two 429s in a row stop the scan; one does not; a 402 stops immediately', () => {
  const first = noteExtractionError(0, 429);
  assert.equal(first.stop, null);
  assert.equal(first.rateLimitStreak, 1);

  const second = noteExtractionError(first.rateLimitStreak, 429);
  assert.equal(second.stop, 'rate_limited');

  assert.equal(noteExtractionError(0, 402).stop, 'payment_required');
  assert.equal(noteExtractionError(4, 500).rateLimitStreak, 0);
  assert.equal(noteExtractionError(4, undefined).rateLimitStreak, 0);

  assert.match(extractionFailureReason('truncated'), /cut off/);
  assert.match(extractionFailureReason('unparseable'), /could not be read as JSON/);
  assert.match(extractionFailureReason(null), /could not be read as JSON/);
  assert.equal(describeExtractionThrow({ name: 'TimeoutError', message: 'aborted' }), 'The AI request timed out.');
  assert.equal(describeExtractionThrow({ name: 'AbortError' }), 'The AI request timed out.');
  assert.match(describeExtractionThrow({ message: 'AI request failed (402): balance' }), /402/);
});

test('the scan result names detected, not-a-bid, and failed separately', () => {
  const message = describeGmailScan({
    scanned: 80,
    detected: 4,
    updated: 7,
    notABid: 12,
    failed: 2,
    documentsSaved: 3,
    alreadyImported: 50,
    stopped: 'rate_limited',
  });

  assert.match(message, /Created 4 new bids from Gmail/);
  assert.match(message, /updated 7 existing bids/);
  assert.match(message, /saved 3 plan documents/);
  assert.match(message, /12 not a bid, 2 failed, of 80 scanned/);
  assert.match(message, /50 already imported/);
  assert.match(message, /Stopped early: the AI provider kept rate-limiting/);

  const credits = describeGmailScan({ scanned: 3, failed: 1, stopped: 'payment_required' });
  assert.match(credits, /1 failed/);
  assert.match(credits, /out of credits/);

  const empty = describeGmailScan({ scanned: 0 });
  assert.match(empty, /PROJECTS TO BID/);
  assert.match(empty, /No emails matched/);
});

test('Gemini and Nous extractions wait between calls and back off harder on 429', () => {
  assert.equal(extractionPaceMs('gemini:gemini-3.8-flash'), GEMINI_EXTRACTION_PACE_MS);
  assert.equal(extractionPaceMs('nous:hermes-4-70b'), NOUS_EXTRACTION_PACE_MS);
  assert.equal(extractionPaceMs('anthropic/claude-haiku-4.5'), 0);
  assert.ok(GEMINI_EXTRACTION_PACE_MS >= 3000);
  assert.ok(NOUS_EXTRACTION_PACE_MS >= 1000);

  assert.equal(chatRetryDelayMs('gemini', 1, null), 8000);
  assert.equal(chatRetryDelayMs('nous', 2, null), 16000);
  assert.equal(chatRetryDelayMs('gemini', 1, '30'), 30000);
  assert.equal(chatRetryDelayMs('openrouter', 1, null), 1000);
  assert.equal(chatRetryDelayMs('openrouter', 2, null), 2000);
  assert.equal(chatRetryDelayMs('openrouter', 3, null), 4000);
  assert.equal(chatRetryDelayMs('openrouter', 1, '9'), 9000);

  // Low effort is what extraction sends. Gemini must receive it as reasoning_effort
  // and must keep the raised token budget; thinking shares that budget.
  const gemini = geminiChatBody(
    { max_tokens: 8192, reasoning: { effort: 'low', exclude: true } },
    'gemini-3.8-flash',
  );
  assert.equal(gemini.reasoning_effort, 'low');
  assert.equal(gemini.max_tokens, 8192);
  assert.equal(gemini.reasoning, undefined);

  const nous = nousChatBody(
    { max_tokens: 8192, reasoning: { effort: 'low', exclude: true } },
    'hermes-4-70b',
  );
  assert.equal(nous.max_tokens, 8192);
  assert.equal(nous.reasoning.effort, 'low');
});

// ============================================================
// Repeat invites for one project become one bid
// ============================================================

test('Woodlawn threads merge, and the other missed invites stay separate jobs', () => {
  const woodlawn = [
    'Invitation to bid on Woodlawn Pines (Rehab)',
    'Fw: ITB - Woodlawn Pines Bids Due 10.16.26',
    'Woodlawn Pines (Rehab)',
    'Woodlawn Pines',
  ];
  for (const name of woodlawn) {
    assert.equal(sameProjectName(woodlawn[0], name), true, name);
  }

  assert.equal(sameProjectName(
    'Bid Invite - FM 423 and Lone Star Ranch Civils',
    'Bid Invite - Victory Shops at Creekside - Little Elm Due 11/03/2026',
  ), false);
  assert.equal(sameProjectName(
    'Martinizing Cleaners - The Colony',
    'Woodlawn Pines (Rehab)',
  ), false);
  assert.equal(sameProjectName('Loop 1604', 'Loop 1604 Frontage'), true);
  assert.equal(sameProjectName('Pines', 'Woodlawn Pines'), false);
  assert.equal(sameProjectName('Untitled Project', 'Untitled Project'), false);
  assert.deepEqual(projectTokens('Fw: ITB - Woodlawn Pines Bids Due 10.16.26'), ['woodlawn', 'pines']);

  const existing = [
    { id: 'BID-2026-010', project_name: 'Woodlawn Pines (Rehab)', archived_at: null },
    { id: 'BID-2026-011', project_name: 'Victory Shops at Creekside - Little Elm', archived_at: '2026-01-01' },
  ];
  assert.equal(
    findSameProjectBid(existing, { project_name: 'ITB - Woodlawn Pines' }).id,
    'BID-2026-010',
  );
  // An archived job is not revived. A new invite has to show up on the working list.
  assert.equal(
    findSameProjectBid(existing, { project_name: 'Victory Shops at Creekside' }),
    null,
  );
});

test('a newer re-issue moves the due date; an older copy fills blanks and does not', () => {
  const existing = {
    id: 'BID-2026-010',
    project_name: 'Woodlawn Pines (Rehab)',
    gc_name: 'Franklin Construction',
    bid_due_date: '2026-10-16',
    email_received: '2026-10-10',
    plans_link: null,
    trades: ['Concrete'],
    notes: 'Pre-bid Thursday',
  };

  const older = mergeBidPatch(existing, {
    gc_name: 'Someone Else',
    bid_due_date: '2026-10-01',
    plans_link: 'https://app.procore.com/projects/woodlawn-pines',
    trades: ['Concrete', 'Earthwork'],
    notes: 'Original invite',
  }, { incomingOn: '2026-10-02', subject: 'Fw: ITB - Woodlawn Pines' });

  assert.equal(older.gc_name, undefined, 'a filled GC name stays');
  assert.equal(older.bid_due_date, undefined, 'an older email must not roll the due date backward');
  assert.equal(older.plans_link, 'https://app.procore.com/projects/woodlawn-pines');
  assert.deepEqual(older.trades, ['Concrete', 'Earthwork']);
  assert.match(older.notes, /Pre-bid Thursday/);
  assert.match(older.notes, /Original invite/);
  assert.match(older.notes, /Additional invitation received 2026-10-02: Fw: ITB - Woodlawn Pines/);

  const newer = mergeBidPatch(existing, {
    bid_due_date: '2026-10-20',
    bid_due_time: '2:00 PM',
    gc_name: 'Franklin Construction',
  }, { incomingOn: '2026-10-12', subject: 'Reminder: Woodlawn Pines bids due' });

  assert.equal(newer.bid_due_date, '2026-10-20');
  assert.equal(newer.bid_due_time, '2:00 PM');
  assert.equal(newer.email_received, '2026-10-12');
  assert.equal(newer.gc_name, undefined);
});

// ============================================================
// Wiring: the scan actually uses the helpers, and the old bugs are gone
// ============================================================

test('the scan records failures, prefers the label, and no longer reads only text/plain', async () => {
  const detect = await source('lib/gmail-detect.ts');
  const route = await source('app/api/gmail/detect-bids/route.ts');
  const extract = await source('lib/bid-extract.ts');
  const client = await source('lib/ai/openrouter.ts');
  const button = await source('app/(app)/bids/GmailImportButton.tsx');
  const tasks = await source('lib/background-tasks.ts');

  assert.match(detect, /extractEmailContent\(/);
  assert.match(detect, /listDocumentAttachments\(/);
  assert.match(detect, /selectScanTargets\(/);
  assert.match(detect, /findSameProjectBid\(/);
  assert.match(detect, /noteExtractionError\(/);
  assert.match(detect, /not_a_bid/);
  assert.match(detect, /presumedBid: labelled/);
  assert.match(detect, /describeGmailScan\(/);
  assert.match(detect, /touchRunningJob\(/);
  assert.doesNotMatch(detect, /mimeType === 'text\/plain'/);
  assert.doesNotMatch(detect, /maxResults=60/);
  assert.doesNotMatch(detect, /catch \{\s*continue;\s*\}/);

  assert.doesNotMatch(route, /40 messages/);
  assert.match(route, /PROJECTS TO BID/);
  assert.match(route, /60 keyword/);

  assert.match(extract, /EXTRACTION_MAX_TOKENS = 8192/);
  assert.match(extract, /parseGeminiModel\(model\) \|\| parseNousModel\(model\)/);
  assert.match(extract, /thinks \? EXTRACTION_MAX_TOKENS : 1200/);
  assert.match(extract, /effort: 'low'/);
  assert.match(extract, /failure: wasTruncated/);

  assert.match(client, /chatRetryDelayMs/);
  assert.match(client, /RETRY_STATUSES = new Set\(\[408, 429, 500, 502, 503, 504\]\)/);
  assert.doesNotMatch(client, /RETRY_STATUSES = new Set\(\[[^\]]*402/);

  assert.match(button, /numberField\(result, 'detected'\)/);
  assert.match(button, /numberField\(result, 'failed'\)/);
  assert.match(button, /failures/);
  assert.match(tasks, /jobId/);
});

test('parseFromHeader reads the sender without a model call', () => {
  assert.deepEqual(parseFromHeader('Jane Q. Smith <Jane@GC.com>'), { first_name: 'Jane', last_name: 'Q. Smith', email: 'jane@gc.com' });
  assert.deepEqual(parseFromHeader('"Smith, Jane" <jane@gc.com>'), { first_name: 'Jane', last_name: 'Smith', email: 'jane@gc.com' });
  assert.deepEqual(parseFromHeader('jane@gc.com'), { first_name: '', last_name: null, email: 'jane@gc.com' });
  assert.deepEqual(parseFromHeader('<jane@gc.com>'), { first_name: '', last_name: null, email: 'jane@gc.com' });
  assert.deepEqual(parseFromHeader(''), { first_name: '', last_name: null, email: null });
  assert.deepEqual(parseFromHeader(undefined), { first_name: '', last_name: null, email: null });
});
