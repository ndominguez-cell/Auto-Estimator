/**
 * Pure half of the Gmail bid scan: MIME reading, label priority, duplicate
 * projects, signature images, and how a failed extraction is counted.
 *
 * No network and no clock, so the test suite runs this file directly. The
 * scan in lib/gmail-detect.ts is the only caller.
 */

import { parseGeminiModel, parseNousModel } from './ai/providers.mjs';
import { collectDocumentLinks, htmlToText, projectKey } from './bid-import.mjs';

/** Owner's label for mail that should be priced. Searched before keywords. */
export const PROJECTS_TO_BID_LABEL = 'PROJECTS TO BID';

/**
 * Keyword net. Same phrases the scan has always used — the label search is
 * additive, so a message that does not say "bid" can still be read when the
 * owner filed it.
 */
export const BID_KEYWORD_QUERY =
  '-in:spam -in:trash newer_than:21d (' +
  'subject:(bid OR bidding OR estimate OR quote OR proposal OR RFP OR RFQ OR ITB OR IFB OR tender OR solicitation OR takeoff) ' +
  'OR "invitation to bid" OR "invitation to quote" OR "invited to bid" OR "request for proposal" ' +
  'OR "request for quote" OR "request for pricing" OR "bid invitation" OR "bids due" OR "bid due" ' +
  'OR "due by" OR "bid date" OR "bid package" OR "bid documents" OR "bid opportunity" ' +
  'OR "subcontractor bid" OR "sub bid" OR "scope of work" OR "plans and specs" ' +
  'OR "pre-bid" OR "prebid" OR "planroom" OR "plan room" OR "please quote" OR "send pricing"' +
  ')';

/** Label search is the same 21-day window, without the keyword net. */
export const LABELED_WINDOW_QUERY = '-in:spam -in:trash newer_than:21d';

/** The label gets its own budget. ~111 messages in 21 days must not share the keyword cap. */
export const LABELED_SCAN_LIMIT = 150;
/** Unlabeled keyword matches. Does not count messages the label already took. */
export const KEYWORD_SCAN_LIMIT = 60;
/** How far into the keyword list we look for those 60, past messages the label already has. */
export const KEYWORD_LOOKAHEAD = 250;

/**
 * Gap between extraction calls on free-tier portals. Measured from the start
 * of one call to the start of the next, so a fast reply still waits and a
 * slow one is not delayed twice. OpenRouter is not paced.
 */
export const GEMINI_EXTRACTION_PACE_MS = 4000;
export const NOUS_EXTRACTION_PACE_MS = 2000;

const DOC_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/heic',
]);

const DUE_PHRASE = /bids?\s+due|due\s+by|due\s+date|submit\s+by|deadline/i;

/** Words that show up in subjects and not in the job's name. */
const SUBJECT_NOISE = new Set([
  'itb', 'rfp', 'rfq', 'ifb', 'bid', 'bids', 'invitation', 'invite', 'invited',
  'fw', 'fwd', 're', 'quote', 'quotes', 'proposal', 'proposals', 'revised',
  'reminder', 'update', 'updated', 'pricing', 'please', 'to', 'on', 'at', 'from',
  'by', 'due', 'date', 'your', 'our', 'this', 'that', 'with',
]);

const FILL_IF_BLANK = [
  'address', 'city', 'state', 'gc_name', 'gc_email', 'gc_contact_name', 'gc_contact_phone',
  'submit_to', 'scope', 'plans_link', 'bid_due_time', 'proposed_start_date', 'source',
];

/** @param {string | null | undefined} model */
export function extractionPaceMs(model) {
  if (parseGeminiModel(model)) return GEMINI_EXTRACTION_PACE_MS;
  if (parseNousModel(model)) return NOUS_EXTRACTION_PACE_MS;
  return 0;
}

/**
 * Gmail returns body bytes as base64url. Accept standard base64 too.
 * @param {unknown} data
 */
export function decodeMimeData(data) {
  if (typeof data !== 'string' || !data) return '';
  try {
    const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(normalized, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

/**
 * Drop a stylesheet that an email client dumped at the top of text/plain.
 * Novel Builders invitations start with ~1.8k characters of CSS before the
 * invitation. A message that is already prose is returned unchanged.
 *
 * @param {unknown} text
 */
export function stripLeakedCss(text) {
  if (typeof text !== 'string' || !text) return '';
  const withoutStyle = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '\n');
  return stripLeadingCssRules(withoutStyle);
}

function isCssRuleStart(src, index) {
  const rest = src.slice(index);
  if (/^@(?:media|font-face|import|charset|page|keyframes|-webkit-keyframes|supports)\b/i.test(rest)) return true;
  if (/^(?:[.#][\w-]+|v\\?:?\*|o\\?:?\*|w\\?:?\*|(?:body|html|table|td|tr|div|span|p|a|img|center|h[1-6])\b)/i.test(rest)) return true;
  if (/^(?:[a-z]{1,12}\s*,\s*){1,8}[a-z]{1,12}\s*\{/i.test(rest)) return true;
  if (/^[a-z]{1,12}\s*\{/i.test(rest)) return true;
  return false;
}

function consumeBraceBlock(src, braceIndex) {
  let depth = 0;
  for (let j = braceIndex; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') {
      depth--;
      if (depth === 0) return j + 1;
    }
  }
  return null;
}

function nextNonSpace(src, index) {
  let j = index;
  while (j < src.length && /[\s\u00a0]/.test(src[j])) j++;
  return j;
}

function stripLeadingCssRules(src) {
  let i = 0;
  let ate = false;
  while (i < src.length) {
    const content = nextNonSpace(src, i);
    if (content >= src.length) break;
    if (src.startsWith('/*', content)) {
      const end = src.indexOf('*/', content + 2);
      if (end === -1) break;
      const after = nextNonSpace(src, end + 2);
      if (!ate && !isCssRuleStart(src, after)) break;
      i = end + 2;
      ate = true;
      continue;
    }
    if (!isCssRuleStart(src, content)) break;
    const brace = src.indexOf('{', content);
    if (brace === -1) break;
    const end = consumeBraceBlock(src, brace);
    if (end == null) break;
    i = end;
    ate = true;
  }
  if (!ate) return src;
  return src.slice(i).replace(/^\s+/, '');
}

/** Too little prose to extract a bid from. Callers then read the HTML part. */
export function plainTextIsUseless(text) {
  const cleaned = stripLeakedCss(typeof text === 'string' ? text : '').replace(/\s/g, '');
  return cleaned.length < 40;
}

/**
 * Prefer the HTML part when the plain part is empty, is only CSS, or is a
 * stub that dropped the due date the HTML still has. Procore invitations
 * ship an empty text/plain part and put "Bid Due" in the HTML.
 *
 * @param {string} plain already CSS-stripped
 * @param {string} htmlText
 */
export function shouldUseHtmlBody(plain, htmlText) {
  if (!htmlText) return false;
  if (plainTextIsUseless(plain)) return true;
  return DUE_PHRASE.test(htmlText) && !DUE_PHRASE.test(plain);
}

function walkParts(part, acc) {
  if (!part || typeof part !== 'object') return;
  const mime = String(part.mimeType || '').toLowerCase();
  const decoded = part.body?.data ? decodeMimeData(part.body.data) : '';
  if (mime === 'text/plain' && decoded && !acc.plain) acc.plain = decoded;
  else if (mime === 'text/html' && decoded && !acc.html) acc.html = decoded;
  for (const child of part.parts ?? []) walkParts(child, acc);
}

/**
 * Readable text plus plan-room links for one Gmail payload.
 * @param {object | null | undefined} payload
 * @returns {{ text: string, links: string[], usedHtml: boolean }}
 */
export function extractEmailContent(payload) {
  const acc = { plain: '', html: '' };
  walkParts(payload, acc);
  const plain = stripLeakedCss(acc.plain).trim();
  const htmlText = acc.html ? stripLeakedCss(htmlToText(acc.html).text).trim() : '';
  const links = acc.html ? collectDocumentLinks(acc.html) : [];
  const usedHtml = shouldUseHtmlBody(plain, htmlText);
  return { text: usedHtml ? htmlText : plain, links, usedHtml };
}

/**
 * Outlook/Gmail inline signatures are named image001.png, image002.jpg, …
 * Those are not plan sheets. A real photo (IMG_1234.png, site-photo.png) is kept.
 * @param {unknown} filename
 */
export function isSignatureImage(filename) {
  if (typeof filename !== 'string') return false;
  const base = filename.trim().split(/[/\\]/).pop() ?? '';
  return /^image\d{3}\.(png|jpe?g|gif|webp|bmp)$/i.test(base);
}

/** @param {unknown} filename */
export function classifyDocument(filename) {
  const f = String(filename ?? '').toLowerCase();
  if (/(addend|adden\b)/.test(f)) return 'addendum';
  if (/(spec|manual|division)/.test(f)) return 'specs';
  if (/(plan|drawing|dwg|sheet|blueprint|site|civil|c-\d|a-\d)/.test(f)) return 'plans';
  if (f.endsWith('.pdf')) return 'plans';
  return 'other';
}

/**
 * Plan/spec attachments, with signature images already removed.
 * @param {unknown} payload
 */
export function listDocumentAttachments(payload) {
  /** @type {{ filename: string, mimeType: string, attachmentId: string, size: number }[]} */
  const found = [];
  function walk(part) {
    if (!part || typeof part !== 'object') return;
    const filename = typeof part.filename === 'string' ? part.filename : '';
    const mimeType = typeof part.mimeType === 'string' ? part.mimeType : '';
    if (filename && part.body?.attachmentId && DOC_MIME_TYPES.has(mimeType) && !isSignatureImage(filename)) {
      found.push({
        filename,
        mimeType,
        attachmentId: part.body.attachmentId,
        size: part.body.size ?? 0,
      });
    }
    for (const child of part.parts ?? []) walk(child);
  }
  walk(payload);
  return found;
}

/**
 * @param {Array<{ id?: string, name?: string }> | null | undefined} labels
 * @param {string} [name]
 * @returns {string | null}
 */
export function findLabelId(labels, name = PROJECTS_TO_BID_LABEL) {
  if (!Array.isArray(labels)) return null;
  const want = String(name || '').trim().toLowerCase();
  if (!want) return null;
  for (const label of labels) {
    const raw = typeof label?.name === 'string' ? label.name.trim().toLowerCase() : '';
    if (!raw || typeof label?.id !== 'string' || !label.id) continue;
    if (raw === want || raw.endsWith(`/${want}`)) return label.id;
  }
  return null;
}

/**
 * Labeled ids come first and do not consume the keyword cap. Keyword hits
 * already in the labeled set are skipped, so a 60-message keyword page that
 * is entirely labeled mail cannot crowd the label out.
 *
 * @param {string[]} labeledIds
 * @param {string[]} keywordIds
 * @param {{ labeledLimit?: number, keywordLimit?: number }} [opts]
 */
export function selectScanTargets(labeledIds, keywordIds, {
  labeledLimit = LABELED_SCAN_LIMIT,
  keywordLimit = KEYWORD_SCAN_LIMIT,
} = {}) {
  /** @type {{ id: string, labelled: boolean }[]} */
  const targets = [];
  const seen = new Set();
  let labeled = 0;
  for (const id of labeledIds ?? []) {
    if (!id || seen.has(id)) continue;
    if (labeled >= labeledLimit) break;
    seen.add(id);
    targets.push({ id, labelled: true });
    labeled++;
  }
  let keywords = 0;
  for (const id of keywordIds ?? []) {
    if (!id || seen.has(id)) continue;
    if (keywords >= keywordLimit) break;
    seen.add(id);
    targets.push({ id, labelled: false });
    keywords++;
  }
  return targets;
}

/**
 * Stop the rest of the scan when credits are gone, or when two extractions
 * in a row are still 429 after the client's own retries. Any other outcome
 * clears the streak.
 *
 * @param {number} previousStreak
 * @param {number | undefined | null} status
 */
export function noteExtractionError(previousStreak, status) {
  if (status === 402) return { stop: 'payment_required', rateLimitStreak: previousStreak };
  if (status === 429) {
    const rateLimitStreak = (previousStreak || 0) + 1;
    return { stop: rateLimitStreak >= 2 ? 'rate_limited' : null, rateLimitStreak };
  }
  return { stop: null, rateLimitStreak: 0 };
}

/** @param {string | null | undefined} failure */
export function extractionFailureReason(failure) {
  if (failure === 'truncated') return 'The model reply was cut off before the JSON finished.';
  return 'The model reply could not be read as JSON.';
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function describeExtractionThrow(error) {
  const name = error && typeof error === 'object' ? error.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') return 'The AI request timed out.';
  const message = error && typeof error.message === 'string' && error.message.trim()
    ? error.message.trim()
    : 'Extraction failed';
  return message.slice(0, 300);
}

/** Day, month, or year tokens that show up in "due 10.16.26" and are not part of the job's name. Route numbers (1604, 423) stay. */
/**
 * Sender of an email as a CRM contact, read from the From header with no model
 * call. "Jane Q. Smith <jane@gc.com>" -> Jane / Q. Smith / jane@gc.com. The
 * bid scan has already extracted the GC contact from the same thread; this
 * only has to name who wrote to us.
 * @param {unknown} header
 * @returns {{ first_name: string, last_name: string | null, email: string | null }}
 */
export function parseFromHeader(header) {
  const raw = typeof header === 'string' ? header.trim() : '';
  const angle = raw.match(/<([^<>\s]+@[^<>\s]+)>/);
  const bare = raw.match(/[^\s<>"',;]+@[^\s<>"',;]+/);
  const email = (angle?.[1] ?? bare?.[0] ?? '').toLowerCase() || null;
  let name = raw.replace(/<[^>]*>/, '').replace(/^["'\s]+|["'\s]+$/g, '').trim();
  if (email && name.toLowerCase() === email) name = '';
  if (name.includes(',') && !/\s{2,}/.test(name)) {
    // "Smith, Jane" -> "Jane Smith"
    const [last, first] = name.split(',').map(part => part.trim());
    if (first && last) name = `${first} ${last}`;
  }
  const parts = name.split(/\s+/).filter(Boolean);
  if (!parts.length) return { first_name: '', last_name: null, email };
  return {
    first_name: parts[0],
    last_name: parts.length > 1 ? parts.slice(1).join(' ') : null,
    email,
  };
}

function isDateToken(token) {
  if (!/^\d+$/.test(token)) return false;
  if (token.length <= 2) return true;
  const year = Number(token);
  return token.length === 4 && year >= 1990 && year <= 2100;
}

/** Significant words of a project name, after subject boilerplate and due-date numbers are removed. */
export function projectTokens(name) {
  return projectKey(name)
    .split(' ')
    .filter(token => token && !SUBJECT_NOISE.has(token) && !isDateToken(token));
}

/**
 * Same job under a different subject. "ITB - Woodlawn Pines" and
 * "Woodlawn Pines (Rehab)" match. "Victory Shops" and "FM 423" do not.
 * A single leftover token ("Pines") is not enough.
 *
 * @param {unknown} a
 * @param {unknown} b
 */
export function sameProjectName(a, b) {
  const left = projectTokens(a);
  const right = projectTokens(b);
  // One leftover word ("Pines", "Untitled") is not a project. Two untitled
  // extractions must not collapse into a single bid.
  if (left.length < 2 || right.length < 2) return false;
  if (left.join(' ') === right.join(' ')) return true;
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  const set = new Set(longer);
  return shorter.every(token => set.has(token));
}

/**
 * Newest open bid for this project. Archived rows are not revived — a new
 * invite for an archived job should show up on the working list as its own bid.
 *
 * @param {Array<Record<string, any>> | null | undefined} existing
 * @param {{ project_name?: string | null } | null | undefined} draft
 * @returns {Record<string, any> | null}
 */
export function findSameProjectBid(existing, draft) {
  if (!Array.isArray(existing) || !draft) return null;
  return existing.find(bid => bid && !bid.archived_at && sameProjectName(bid.project_name, draft.project_name)) ?? null;
}

/**
 * Fold a repeat invite into the bid we already have.
 * Filled fields stay. A newer email can move the due date; an older one cannot.
 * Notes gain one line per additional subject so the merge is visible.
 *
 * @param {Record<string, unknown> | null | undefined} existing
 * @param {Record<string, unknown> | null | undefined} draft
 * @param {{ incomingOn?: string | null, subject?: string }} [opts]
 */
export function mergeBidPatch(existing, draft, { incomingOn = null, subject = '' } = {}) {
  const patch = {};
  const current = existing ?? {};
  const next = draft ?? {};
  for (const field of FILL_IF_BLANK) {
    const cur = current[field];
    const value = next[field];
    const blank = cur == null || cur === '' || (Array.isArray(cur) && cur.length === 0);
    if (blank && value) patch[field] = value;
  }

  const existingReceived = typeof current.email_received === 'string' ? current.email_received : '';
  const incomingIsNewer = !existingReceived || !incomingOn || String(incomingOn) >= existingReceived;
  if (next.bid_due_date && next.bid_due_date !== current.bid_due_date && (incomingIsNewer || !current.bid_due_date)) {
    patch.bid_due_date = next.bid_due_date;
    if (next.bid_due_time) patch.bid_due_time = next.bid_due_time;
  }
  if (incomingIsNewer && incomingOn && incomingOn !== existingReceived) {
    patch.email_received = incomingOn;
  }

  if (Array.isArray(next.trades) && next.trades.length) {
    const have = new Set((Array.isArray(current.trades) ? current.trades : []).map(trade => String(trade).toLowerCase()));
    const added = next.trades.filter(trade => trade && !have.has(String(trade).toLowerCase()));
    if (added.length) patch.trades = [...(Array.isArray(current.trades) ? current.trades : []), ...added];
  }

  const prev = typeof current.notes === 'string' ? current.notes : '';
  const notes = [];
  if (prev) notes.push(prev);
  if (typeof next.notes === 'string' && next.notes && !prev.includes(next.notes)) notes.push(next.notes);
  const markerSubject = typeof subject === 'string' ? subject.trim() : '';
  if (markerSubject && !prev.includes(markerSubject)) {
    const when = incomingOn || 'undated';
    notes.push(`Additional invitation received ${when}: ${markerSubject}`.slice(0, 300));
  }
  const joined = notes.join('\n').slice(0, 2000);
  if (joined && joined !== prev) patch.notes = joined;
  return patch;
}

/**
 * One line for the button and the background tray.
 * Counts stay distinct: not-a-bid is a decision, failed is a broken call.
 *
 * @param {{
 *   scanned?: number,
 *   detected?: number,
 *   updated?: number,
 *   notABid?: number,
 *   failed?: number,
 *   documentsSaved?: number,
 *   alreadyImported?: number,
 *   stopped?: 'payment_required' | 'rate_limited' | null,
 * }} [counts]
 */
export function describeGmailScan({
  scanned = 0,
  detected = 0,
  updated = 0,
  notABid = 0,
  failed = 0,
  documentsSaved = 0,
  alreadyImported = 0,
  stopped = null,
} = {}) {
  if (scanned === 0 && !stopped) {
    return 'No emails matched bid keywords or the PROJECTS TO BID label in the last 21 days. If the invitation is older, forward it to yourself to re-date it.';
  }
  const bits = [];
  if (detected > 0) bits.push(`created ${detected} new bid${detected === 1 ? '' : 's'} from Gmail`);
  if (updated > 0) bits.push(`updated ${updated} existing bid${updated === 1 ? '' : 's'}`);
  if (documentsSaved > 0) bits.push(`saved ${documentsSaved} plan document${documentsSaved === 1 ? '' : 's'}`);
  const head = bits.length
    ? `${bits[0].charAt(0).toUpperCase()}${bits[0].slice(1)}${bits.length > 1 ? `, ${bits.slice(1).join(', ')}` : ''}`
    : 'No new bids';
  let sentence = `${head} (${notABid} not a bid, ${failed} failed, of ${scanned} scanned).`;
  if (alreadyImported > 0) sentence += ` ${alreadyImported} already imported.`;
  if (stopped === 'payment_required') sentence += ' Stopped early: the AI account is out of credits.';
  else if (stopped === 'rate_limited') sentence += ' Stopped early: the AI provider kept rate-limiting the scan.';
  return sentence;
}
