import dns from 'node:dns/promises';
import { chat, messageText, wasTruncated } from '@/lib/ai/openrouter';
import { parseGeminiModel, parseNousModel } from '@/lib/ai/providers.mjs';
import { DEFAULT_AI_MODELS } from '@/lib/ai-models';
import {
  buildBidExtractionPrompt,
  collectDocumentLinks,
  htmlToText,
  isBlockedAddress,
  isBlockedHostname,
  parseBidExtraction,
} from '@/lib/bid-import.mjs';

/**
 * Drop-in bid import — the network + model half. The deterministic half (SSRF
 * guard, HTML flattening, prompt, draft normalisation) lives in
 * lib/bid-import.mjs so the test suite can execute it.
 */

/**
 * Same cheap model the Gmail scan uses — this is single-shot extraction.
 * Overridable per workspace in Settings → AI Models; this is the fallback.
 */
export const IMPORT_MODEL = DEFAULT_AI_MODELS.extraction;

/** How much of the source we hand the model. ~24k chars ≈ 6k tokens. */
export const MAX_MODEL_CHARS = 24_000;
/**
 * Output budget for a Gemini or Nous extraction.
 *
 * Those providers count thinking tokens against max_tokens. 1200 was only
 * enough for the JSON itself, so a thinking model returned an empty or
 * cut-off object and the scan treated that as "not a bid". 8192 leaves room
 * for a short reasoning trace plus the object. OpenRouter stays at 1200.
 */
export const EXTRACTION_MAX_TOKENS = 8192;
/** One extraction call. A hung provider must become a recorded failure, not a stuck scan. */
export const EXTRACTION_TIMEOUT_MS = 60_000;
/** How much pasted text we accept at all, before trimming. */
export const MAX_PASTE_CHARS = 200_000;

const MAX_PAGE_BYTES = 2_000_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 4;

export class ImportError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export interface FetchedPage {
  url: string;
  title: string | null;
  text: string;
  links: string[];
}

/**
 * Resolve a hostname and refuse it if ANY answer points into private space.
 *
 * Checking every A/AAAA record (rather than the first) closes the trivial
 * bypass of a name that resolves to one public and one internal address. A
 * determined DNS-rebind attack can still re-resolve between this check and the
 * fetch; the residual exposure is a single unauthenticated GET whose body only
 * ever reaches the estimator who pasted the link, which is why we stop here
 * rather than reimplementing fetch on a pinned socket.
 */
async function assertResolvesPublic(hostname: string): Promise<void> {
  if (isBlockedHostname(hostname)) {
    throw new ImportError(`That address (${hostname}) is not a public web address.`);
  }
  // An IP literal was already fully judged by isBlockedHostname.
  if (/^[\d.]+$/.test(hostname) || hostname.includes(':')) return;

  let answers: { address: string }[];
  try {
    answers = await dns.lookup(hostname, { all: true });
  } catch {
    throw new ImportError(`Could not resolve ${hostname}. Check the link and try again.`);
  }
  if (!answers.length || answers.some(a => isBlockedAddress(a.address))) {
    throw new ImportError(`That address (${hostname}) resolves to a private network and cannot be fetched.`);
  }
}

/** Read a response body with a hard byte cap so one huge page can't blow up the function. */
async function readCapped(res: Response): Promise<string> {
  const body = res.body;
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < MAX_PAGE_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.length;
    }
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf-8').slice(0, MAX_PAGE_BYTES);
}

/**
 * Fetch a public web page and flatten it to text. Every hop of a redirect chain
 * is re-validated — a public URL that 302s to 169.254.169.254 is the classic
 * SSRF, and `redirect: 'follow'` would walk right into it.
 */
export async function fetchPageText(rawUrl: string): Promise<FetchedPage> {
  let current: URL;
  try {
    current = new URL(rawUrl);
  } catch {
    throw new ImportError('That does not look like a valid URL.');
  }
  if (current.protocol !== 'http:' && current.protocol !== 'https:') {
    throw new ImportError('Only http and https links can be imported.');
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertResolvesPublic(current.hostname);

    let res: Response;
    try {
      res = await fetch(current.toString(), {
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; BidPlatform/1.0; +bid import)',
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new ImportError(
        timedOut
          ? 'That page took too long to respond. Open it in a browser and paste the text instead.'
          : `Could not reach ${current.hostname}. Open it in a browser and paste the text instead.`,
        502,
      );
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new ImportError('That link redirected without a destination.', 502);
      try {
        current = new URL(location, current);
      } catch {
        throw new ImportError('That link redirected to an address we could not read.', 502);
      }
      if (current.protocol !== 'http:' && current.protocol !== 'https:') {
        throw new ImportError('That link redirected to a non-web address.');
      }
      continue;
    }

    if (res.status === 401 || res.status === 403) {
      throw new ImportError(
        'That page requires a login, so it cannot be read from here. Open it in your browser, copy the page text, and paste it instead.',
        502,
      );
    }
    if (!res.ok) {
      throw new ImportError(`That page returned HTTP ${res.status}. Paste the text instead.`, 502);
    }

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('application/pdf')) {
      throw new ImportError(
        'That link is a PDF. Save it to the bid\'s Documents instead, or paste the text from it here.',
      );
    }
    if (contentType && !/text\/|xml|json/.test(contentType)) {
      throw new ImportError('That link is not a readable web page. Paste the text instead.');
    }

    const raw = await readCapped(res);
    const isHtml = contentType.includes('html') || /<\/?(html|body|div|p)\b/i.test(raw.slice(0, 4000));
    const { title, text } = isHtml ? htmlToText(raw) : { title: null, text: raw.trim() };

    if (text.replace(/\s/g, '').length < 40) {
      throw new ImportError(
        'That page had no readable text (it may need JavaScript or a login). Open it in your browser, copy the text, and paste it instead.',
        502,
      );
    }

    return {
      url: current.toString(),
      title,
      text,
      links: isHtml ? collectDocumentLinks(raw, current.toString()) : [],
    };
  }

  throw new ImportError('That link redirected too many times.', 502);
}

export interface ExtractionResult {
  extracted: Record<string, unknown> | null;
  model: string;
  /** Set when the model did not return readable JSON. Distinct from is_bid: false. */
  failure: 'truncated' | 'unparseable' | null;
}

/** Single-shot extraction over whatever text we ended up with. */
export async function extractBidFromText(args: {
  text: string;
  kind?: 'email' | 'paste' | 'webpage';
  today?: string | null;
  sourceUrl?: string | null;
  links?: string[];
  /** Workspace model override; the caller resolves it, the default applies here. */
  model?: string | null;
  /** Gmail label "PROJECTS TO BID" — the prompt presumes a bid unless it clearly is not. */
  presumedBid?: boolean;
}): Promise<ExtractionResult> {
  const model = args.model || IMPORT_MODEL;
  const prompt = buildBidExtractionPrompt({
    text: args.text.slice(0, MAX_MODEL_CHARS),
    kind: args.kind ?? 'paste',
    today: args.today ?? null,
    sourceUrl: args.sourceUrl ?? null,
    links: args.links ?? [],
    presumedBid: args.presumedBid === true,
  });

  // Gemini and Nous count thinking tokens against max_tokens. Low effort keeps
  // that trace short. OpenRouter models are left alone — Haiku does not need
  // a reasoning flag, and an unknown field there can 400 the whole scan.
  const thinks = !!(parseGeminiModel(model) || parseNousModel(model));
  const res = await chat(
    {
      model,
      max_tokens: thinks ? EXTRACTION_MAX_TOKENS : 1200,
      ...(thinks ? { reasoning: { effort: 'low' as const, exclude: true } } : {}),
      messages: [{ role: 'user', content: prompt }],
    },
    { signal: AbortSignal.timeout(EXTRACTION_TIMEOUT_MS) },
  );

  const raw = messageText(res);
  const extracted = parseBidExtraction(raw);
  if (!extracted) {
    return {
      extracted: null,
      model,
      failure: wasTruncated(res) ? 'truncated' : 'unparseable',
    };
  }
  return { extracted, model, failure: null };
}
