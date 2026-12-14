import { BRAND } from '@/lib/branding';
import { AiError, chat, messageText, type ChatMessage } from '@/lib/ai/openrouter';
import { GeminiCallError, geminiGenerateContent } from '@/lib/ai/gemini-generate.mjs';
import { parseGeminiModel, parseNousModel } from '@/lib/ai/providers.mjs';
import { GEMINI_GROUNDING_MESSAGE, NOUS_PLAN_SEARCH_MESSAGE, withUploadHint } from '@/lib/ai/upload-hint.mjs';
import { fetchPageText } from '@/lib/bid-extract';
import { DEFAULT_AI_MODELS } from '@/lib/ai-models';
import { applyPlanVerification } from '@/lib/plan-search-verify.mjs';

export interface PlanFinderReport {
  result: 'Found complete docs' | 'Partial docs' | 'Gated only' | 'Not found';
  plans_url: string | null;
  confidence: 'high' | 'medium' | 'low';
  sources_checked: { url: string; status: string; notes?: string }[];
  search_queries_tried: string[];
  document_checklist: {
    drawings: string;
    specifications: string;
    addenda: string;
    bid_form: string;
  };
  recommended_next_step: string;
  notes: string;
  auto_saved?: boolean;
  /** Set when the search was run by hand in Claude Code (.claude/skills/ngu-find-plans). */
  source?: string;
}

export interface PlanSearchUsage {
  model: string;
  api_calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  /** USD billed by OpenRouter across every call, search fees included. */
  cost_usd?: number;
  web_searches?: number;
}

export interface PlanFinderBid {
  id: string;
  project_name: string;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  gc_name?: string | null;
  gc_email?: string | null;
  bid_due_date?: string | null;
  scope?: string | null;
  trades?: unknown;
  source?: string | null;
  plans_link?: string | null;
  notes?: string | null;
}

// Search + verify against real web pages, code-checked (must fetch and confirm
// two anchors before "found") rather than free-form judgment — Sonnet 5 is
// plenty for this at roughly a third of Opus 4.8's cost. The workspace can
// override it in Settings → AI Models; this is the fallback.
const PLAN_FINDER_MODEL = DEFAULT_AI_MODELS.plan_finder;

const SYSTEM_PROMPT = `You are a construction bid plan document finder for ${BRAND.companyName}, ${BRAND.descriptor} based in ${BRAND.location}.

Your task: Given a construction bid invitation's details, search for publicly available plan documents (drawings, specifications, addenda) using the following 5-tier search ladder. Work top to bottom, stop as soon as you find a complete, verified package.

TIER 1 — Exact Identifiers (highest signal):
- "[PROJECT NAME]" "[BID NUMBER]"
- "[BID NUMBER]" plans
- "[BID NUMBER]" specifications filetype:pdf
- "[PROJECT NAME]" addendum

TIER 2 — Owner and Municipality:
- "[PROJECT NAME]" "[CITY]" bids
- site:[city-domain].gov "[PROJECT NAME]"
- "[PROJECT NAME]" procurement
- "[PROJECT NAME]" "invitation to bid"

TIER 3 — Engineer / Architect:
- "[PROJECT NAME]" "[ENGINEER FIRM]"
- site:[engineer-domain].com "[PROJECT NAME]"

TIER 4 — Document-Type Searches:
- "[PROJECT NAME]" filetype:pdf
- "[PROJECT NAME]" "project manual"
- "[PROJECT NAME]" "addendum no"
- "[PROJECT NAME]" "plan holders"

TIER 5 — Public Records / Meeting Packets:
- "[PROJECT NAME]" "agenda packet"
- "[PROJECT NAME]" "bid tab"
- "[PROJECT NAME]" "capital improvement"

Texas-specific sources to always check for Texas public projects:
- txsmartbuy.gov (Texas SmartBuy / ESBD)
- txdot.gov (for highway/road projects)
- City and county .gov procurement pages
- QuestCDN, PlanHub, BidSync free listing pages (project metadata without paywall)

Verification: Before reporting a document as "found", use the web_fetch tool to OPEN the candidate URL and confirm it actually contains the plans/specs (not just a listing page). A document is confirmed only when the fetched page matches at least TWO anchors:
(project name OR bid number OR owner name OR site address OR engineer firm OR bid due date)
Only report result "Found complete docs" or confidence "high" when you have fetched and verified the document. If you could only find it in search results but could not open it, report "Partial docs" or "Gated only" with lower confidence.

Do NOT bypass paywalls or authentication. If docs are gated, report the plan room name and recommend the user request access.

After searching, respond with ONLY a valid JSON object (no markdown, no commentary):
{
  "result": "Found complete docs" | "Partial docs" | "Gated only" | "Not found",
  "plans_url": "<direct URL to plans/specs if found, else null>",
  "confidence": "high" | "medium" | "low",
  "sources_checked": [
    {"url": "<url or domain>", "status": "useful" | "gated" | "no results", "notes": "<brief>"}
  ],
  "search_queries_tried": ["<query1>", "<query2>"],
  "document_checklist": {
    "drawings": "found" | "missing" | "unknown",
    "specifications": "found" | "missing" | "unknown",
    "addenda": "current" | "missing" | "unknown",
    "bid_form": "found" | "missing" | "unknown"
  },
  "recommended_next_step": "<one concrete action>",
  "notes": "<any additional relevant findings>"
}`;

const FALLBACK_REPORT: PlanFinderReport = {
  result: 'Not found',
  plans_url: null,
  confidence: 'low',
  sources_checked: [],
  search_queries_tried: [],
  document_checklist: {
    drawings: 'unknown',
    specifications: 'unknown',
    addenda: 'unknown',
    bid_form: 'unknown',
  },
  recommended_next_step: 'Contact the GC directly for plan documents.',
  notes: 'Search completed but no structured result was returned.',
};

const WEB_FETCH_TOOL = {
  type: 'function',
  function: {
    name: 'web_fetch',
    description:
      'Open a public web page and return its text and document links. Use it to verify a candidate plans URL before reporting it as found.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Absolute http(s) URL to open' } },
      required: ['url'],
    },
  },
} as const;

/** Page text handed back to the model per fetch. ~12k chars ≈ 3k tokens. */
const MAX_FETCH_CHARS = 12_000;

async function runWebFetch(rawArgs: string): Promise<string> {
  let url = '';
  try {
    url = String((JSON.parse(rawArgs) as { url?: unknown }).url ?? '');
  } catch {
    return 'web_fetch error: arguments must be JSON like {"url": "https://..."}';
  }
  try {
    const page = await fetchPageText(url);
    const links = page.links.slice(0, 40).join('\n');
    return [
      `URL: ${page.url}`,
      page.title ? `Title: ${page.title}` : '',
      `Text:\n${page.text.slice(0, MAX_FETCH_CHARS)}`,
      links ? `Document links:\n${links}` : '',
    ].filter(Boolean).join('\n\n');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/is a PDF/i.test(message)) {
      return `URL ${url} is reachable and serves a PDF; its contents were not extracted. Count it as verified only if the page that linked it matched two anchors.`;
    }
    return `web_fetch could not read ${url}: ${message}`;
  }
}

export async function findPlansForBid(
  bid: PlanFinderBid,
  /** Workspace model override; the caller resolves it, defaults apply here. */
  modelOverride?: string | null,
): Promise<{
  report: PlanFinderReport;
  usage: PlanSearchUsage;
}> {
  const model = modelOverride || PLAN_FINDER_MODEL;
  const trades = Array.isArray(bid.trades)
    ? bid.trades.filter((trade): trade is string => typeof trade === 'string').join(', ')
    : '';
  const userPrompt = `Find plan documents for this construction bid:

Project: ${bid.project_name}
Bid ID: ${bid.id}
Location: ${[bid.address, bid.city, bid.state].filter(Boolean).join(', ') || 'Texas'}
GC / Owner: ${bid.gc_name || 'Unknown'}
GC Email: ${bid.gc_email || 'Unknown'}
Bid Due: ${bid.bid_due_date || 'Unknown'}
Scope: ${bid.scope || 'Site work / paving'}
Trades: ${trades || 'Unknown'}
Source: ${bid.source || 'Unknown'}
Existing Plans Link: ${bid.plans_link || 'None'}
Notes: ${bid.notes || 'None'}

Search for publicly available plan documents using the 5-tier search ladder. Return the JSON report.`;

  let fullText = '';
  let attempts = 0;
  const maxAttempts = 8;
  const usage: PlanSearchUsage = {
    model,
    api_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };
  const nous = parseNousModel(model);
  if (nous) throw new AiError(NOUS_PLAN_SEARCH_MESSAGE, 400);
  const gemini = parseGeminiModel(model);
  if (gemini) {
    const report = await findPlansWithGemini(bid, gemini.model, userPrompt, usage);
    return { report, usage };
  }

  // The system prompt is identical for every bid, so it carries the cache
  // breakpoint; providers that cache implicitly (OpenAI, Gemini) get the same
  // effect from the stable prefix.
  const messages: ChatMessage[] = [
    { role: 'system', content: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }] },
    { role: 'user', content: userPrompt },
  ];

  while (attempts < maxAttempts) {
    attempts++;
    const response = await chat({
      model,
      max_tokens: 2000,
      // Search runs server-side at OpenRouter; web_fetch runs here, through the
      // same SSRF-guarded fetcher the bid importer uses.
      tools: [
        { type: 'openrouter:web_search', parameters: { max_results: 8 } },
        WEB_FETCH_TOOL,
      ],
      provider: { require_parameters: true },
      messages,
    });

    usage.api_calls += 1;
    usage.input_tokens += response.usage?.prompt_tokens ?? 0;
    usage.output_tokens += response.usage?.completion_tokens ?? 0;
    usage.cache_creation_input_tokens += response.usage?.prompt_tokens_details?.cache_write_tokens ?? 0;
    usage.cache_read_input_tokens += response.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    usage.cost_usd = (usage.cost_usd ?? 0) + (response.usage?.cost ?? 0);
    usage.web_searches = (usage.web_searches ?? 0) + (response.usage?.server_tool_use?.web_search_requests ?? 0);

    const text = messageText(response);
    if (text) fullText = text;

    const choice = response.choices[0];
    const toolCalls = choice.message.tool_calls ?? [];
    if (choice.finish_reason !== 'tool_calls' || toolCalls.length === 0) break;

    messages.push({ role: 'assistant', content: choice.message.content, tool_calls: toolCalls });
    for (const call of toolCalls) {
      messages.push({ role: 'tool', tool_call_id: call.id, content: await runWebFetch(call.function.arguments) });
    }
  }

  const match = fullText.match(/\{[\s\S]*\}/);
  if (!match) return { report: { ...FALLBACK_REPORT }, usage };
  return { report: JSON.parse(match[0]) as PlanFinderReport, usage };
}

async function findPlansWithGemini(
  bid: PlanFinderBid,
  model: string,
  userPrompt: string,
  usage: PlanSearchUsage,
): Promise<PlanFinderReport> {
  if (!/^gemini-/i.test(model)) {
    throw new AiError(
      `Plan Search on Google Gemini uses Search grounding, which needs a Gemini model (got ${model}). Pick a Gemini Flash model or an OpenRouter model, or paste a plans link on the bid.`,
      400,
    );
  }
  let generated;
  try {
    generated = await geminiGenerateContent({
      model,
      systemText: SYSTEM_PROMPT,
      parts: [{
        text: `${userPrompt}\n\nUse Google Search. Do not call a web_fetch tool. Return only the JSON report. Use confidence "high" only when a page you found matches at least two of: project name, bid id, GC, address, city, or due date.`,
      }],
      googleSearch: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Plan search failed';
    const status = error instanceof GeminiCallError ? error.status : 502;
    if (/search|grounding|google_search|billing|not supported|tool/i.test(message)) {
      throw new AiError(`${GEMINI_GROUNDING_MESSAGE} ${message}`, status);
    }
    throw new AiError(withUploadHint(message), status);
  }
  usage.api_calls += 1;
  usage.input_tokens += generated.usage.input_tokens;
  usage.output_tokens += generated.usage.output_tokens;

  const match = generated.text.match(/\{[\s\S]*\}/);
  if (!match) return { ...FALLBACK_REPORT, notes: 'Gemini search returned no JSON report.' };
  let report: PlanFinderReport;
  try {
    report = JSON.parse(match[0]) as PlanFinderReport;
  } catch {
    return { ...FALLBACK_REPORT, notes: 'Gemini search returned JSON that could not be read.' };
  }
  const candidate = (typeof report.plans_url === 'string' && report.plans_url) || generated.urls[0] || null;
  if (candidate && !report.plans_url) report = { ...report, plans_url: candidate };
  if (!candidate) return applyPlanVerification(report, '', bid).report;
  try {
    const page = await fetchPageText(candidate);
    report = applyPlanVerification(report, `${page.title ?? ''}\n${page.text}`, bid).report;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    report = applyPlanVerification(report, '', bid).report;
    report.notes = [report.notes, `Could not open ${candidate}: ${message}`].filter(Boolean).join(' ');
  }
  return report;
}
