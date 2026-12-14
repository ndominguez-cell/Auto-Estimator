/**
 * Which provider a chat call uses.
 *
 * OpenRouter is the default. A stored model id is an OpenRouter slug
 * (`anthropic/claude-haiku-4.5`) unless it is prefixed:
 * - `nous:` (`nous:hermes-4-70b`) is sent to Nous Portal as `hermes-4-70b`.
 * - `gemini:` (`gemini:gemini-3.8-flash`) is sent to the Gemini API
 *   (Google AI Studio) as `gemini-3.8-flash`.
 *
 * OpenRouter takeoff sends PDFs and sheet images as `file` / `image_url`
 * parts whose `file_data` / `url` is a signed Storage URL that OpenRouter
 * fetches. The Worker does not download that set (128MB isolate). Gemini
 * cannot fetch those URLs. When AI Takeoff is a Gemini model, a separate
 * path inlines the bytes only if the whole set is 6 MB or smaller and
 * refuses anything larger. Doing otherwise by flattening a plan set to text would drop the drawings
 * the bid is priced from, so Nous Portal is not offered for
 * takeoff. Plan search on OpenRouter uses the `web_search` server tool.
 * Gemini plan search uses Google Search grounding on the native API, which
 * is often unavailable on the free tier and then fails with a message that
 * points at Upload Project. Remote file parts and OpenRouter-only tools are
 * still rejected on a Nous or Gemini chat completion.
 */

export const NOUS_PREFIX = 'nous:';
export const GEMINI_PREFIX = 'gemini:';

/** Always offered for text roles, even when the public catalog omits it. */
export const NOUS_SUGGESTED = Object.freeze(['hermes-4-70b']);

/**
 * Free-tier Gemini models pinned in the picker (Google AI Studio, checked
 * 2026-10-22). `gemini-3.8-flash` is the default: the current Flash model,
 * free input and output. The lite ids are the high-volume alternatives.
 * The live list (when GEMINI_API_KEY is set) adds the rest.
 */
export const GEMINI_DEFAULT_MODEL = 'gemini-3.8-flash';
export const GEMINI_SUGGESTED = Object.freeze([
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
]);

// Bare ids (`hermes-4-70b`) and one OpenRouter-style slug (`vendor/model`).
// The public Nous catalog is that slug list; Hermes is the native exception.
const NOUS_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}(?:\/[A-Za-z0-9][A-Za-z0-9._:-]{0,80})?$/;

// Gemini ids are bare (`gemini-3.8-flash`, `gemma-4-31b-it`). No slash:
// `google/gemini-3.8-flash` is an OpenRouter slug and must stay on OpenRouter.
const GEMINI_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

// Non-chat Gemini products. A substring match is enough: embeddings, image
// generation, speech, video, and live/audio models are not text chat.
const GEMINI_NON_CHAT = /embed|imagen|image|tts|veo|aqa|live|transcribe|robot|audio|computer-use|deep-research/i;

/** Text roles, plus nothing that has to see a drawing or search the web. */
export function roleAllowsNous(role) {
  return role === 'extraction' || role === 'narration' || role === 'proposal';
}

/**
 * Text roles, AI Takeoff (inline plan bytes, 6 MB cap), and Plan Search
 * (Google Search grounding). Nous stays off those two.
 */
export function roleAllowsGemini(role) {
  return role === 'extraction' || role === 'narration' || role === 'proposal'
    || role === 'estimator' || role === 'plan_finder';
}

/**
 * @returns {{ provider: 'nous', model: string, stored: string } | null}
 * Null means "not a Nous id" — the caller still accepts OpenRouter slugs.
 */
export function parseNousModel(id) {
  if (typeof id !== 'string') return null;
  const trimmed = id.trim();
  if (!trimmed.toLowerCase().startsWith(NOUS_PREFIX)) return null;
  const model = trimmed.slice(NOUS_PREFIX.length).trim();
  if (!NOUS_MODEL_ID.test(model)) return null;
  return { provider: 'nous', model, stored: `${NOUS_PREFIX}${model}` };
}

/**
 * @returns {{ provider: 'gemini', model: string, stored: string } | null}
 * Null means "not a Gemini id".
 */
export function parseGeminiModel(id) {
  if (typeof id !== 'string') return null;
  const trimmed = id.trim();
  if (!trimmed.toLowerCase().startsWith(GEMINI_PREFIX)) return null;
  const model = trimmed.slice(GEMINI_PREFIX.length).trim();
  if (!GEMINI_MODEL_ID.test(model)) return null;
  return { provider: 'gemini', model, stored: `${GEMINI_PREFIX}${model}` };
}

/** `models/gemini-3.8-flash` (native list) or a bare id. Null if it is not an id. */
export function normalizeGeminiListedId(id) {
  if (typeof id !== 'string') return null;
  let trimmed = id.trim();
  if (trimmed.toLowerCase().startsWith('models/')) trimmed = trimmed.slice('models/'.length);
  if (!GEMINI_MODEL_ID.test(trimmed)) return null;
  return trimmed;
}

/** Chat models a text role can call. Drops embeddings, image, speech, video, live. */
export function isGeminiChatModel(id) {
  return typeof id === 'string' && GEMINI_MODEL_ID.test(id) && /^(gemini|gemma)-/i.test(id) && !GEMINI_NON_CHAT.test(id);
}

/**
 * Capabilities we will claim for a Gemini chat model. `file_input` and
 * `image_input` mean the inline-byte takeoff path, not signed URLs.
 * Narration needs structured output. Gemma is not claimed to read drawings.
 */
export function geminiListedCapabilities(id) {
  if (!isGeminiChatModel(id)) return [];
  const caps = ['structured_output'];
  if (/^gemini-/i.test(id)) caps.push('reasoning', 'tools', 'file_input', 'image_input');
  else if (/^gemma-/i.test(id)) caps.push('tools');
  return caps;
}

/**
 * Pinned free-tier models stay first. A live listing can refresh context
 * length; the pinned display name (including the free-tier note) stays.
 */
export function mergeGeminiCatalog(pinned, listed) {
  const byId = new Map((Array.isArray(pinned) ? pinned : []).map(model => [model.id, { ...model }]));
  for (const model of Array.isArray(listed) ? listed : []) {
    if (!model || typeof model.id !== 'string') continue;
    const existing = byId.get(model.id);
    if (!existing) {
      byId.set(model.id, { ...model });
      continue;
    }
    byId.set(model.id, {
      ...existing,
      contextLength: model.contextLength ?? existing.contextLength,
    });
  }
  const pinnedIds = new Set((Array.isArray(pinned) ? pinned : []).map(model => model.id));
  const rest = [...byId.values()]
    .filter(model => !pinnedIds.has(model.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  return (Array.isArray(pinned) ? pinned : []).map(model => byId.get(model.id)).concat(rest);
}

/**
 * Why this body has to stay on OpenRouter. Null means a text chat is fine
 * for Nous Portal or Google Gemini.
 * `provider` (OpenRouter routing hints such as require_parameters) is not a
 * reason: structured-output calls set it, and both portals still accept
 * response_format (Gemini via its OpenAI-compatible endpoint).
 */
export function openRouterOnlyReason(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) {
      if (part?.type === 'file' || part?.type === 'image_url') return 'file';
    }
  }
  if (Array.isArray(request?.plugins) && request.plugins.length > 0) return 'plugin';
  const tools = Array.isArray(request?.tools) ? request.tools : [];
  for (const tool of tools) {
    if (typeof tool?.type === 'string' && tool.type.startsWith('openrouter:')) return 'plugin';
  }
  return null;
}

export const FILE_ON_NOUS_ERROR =
  'This request includes plan files or an OpenRouter tool. Nous Portal cannot read drawings or run web search, so this chat stays on OpenRouter. Use Upload Project for a takeoff done elsewhere, or pick Gemini (plan sets up to 6 MB) or an OpenRouter model.';

export const FILE_ON_GEMINI_ERROR =
  'This request includes remote plan files or an OpenRouter tool. Google Gemini does not fetch signed plan URLs, and OpenRouter web search is not a Gemini tool. AI Takeoff inlines sets up to 6 MB on a separate call; larger sets stay on OpenRouter.';

/**
 * @returns {{ provider: 'openrouter' | 'nous' | 'gemini', model: string, stripPortalFields: boolean } | { error: string }}
 */
export function resolveChatRoute(request) {
  const nous = parseNousModel(request?.model);
  const gemini = nous ? null : parseGeminiModel(request?.model);
  const provider = nous ? 'nous' : gemini ? 'gemini' : 'openrouter';
  const model = nous ? nous.model : gemini ? gemini.model : String(request?.model ?? '');
  if (openRouterOnlyReason(request) && provider !== 'openrouter') {
    return { error: provider === 'nous' ? FILE_ON_NOUS_ERROR : FILE_ON_GEMINI_ERROR };
  }
  return { provider, model, stripPortalFields: provider !== 'openrouter' };
}

const PROVIDER_NAMES = {
  nous: 'Nous Portal',
  gemini: 'Google Gemini',
  openrouter: 'OpenRouter',
};

export function describeAiHttpError(status, providerMessage, provider = 'openrouter') {
  const name = PROVIDER_NAMES[provider] ?? 'OpenRouter';
  const detail = String(providerMessage ?? '').trim();
  const lowBalance = status === 402
    || /requires at least|insufficient credit|payment required|not enough credit|insufficient balance/i.test(detail);
  if (lowBalance) {
    const extra = detail ? ` ${name} said: ${detail}` : '';
    const where = provider === 'nous'
      ? 'https://portal.nousresearch.com'
      : provider === 'gemini'
        ? 'https://aistudio.google.com/'
        : 'https://openrouter.ai/settings/credits';
    return `${name} declined this request because the account balance is too low to run it.${extra} Add credits at ${where}, then start it again.`;
  }
  const rateLimited = status === 429
    || /rate limit/i.test(detail)
    || (provider === 'gemini' && /quota|resource[_\s-]?exhausted/i.test(detail));
  if (rateLimited) {
    const extra = detail ? ` ${name} said: ${detail}` : '';
    if (provider === 'gemini') {
      return `Google Gemini rate-limited this request (HTTP ${status}). The free-tier quota or requests-per-minute limit was hit.${extra} Wait and try again, or check the quota in Google AI Studio at https://aistudio.google.com/.`;
    }
    const why = provider === 'nous'
      ? 'Nous Portal rate-limited this request (the account\'s request limit).'
      : 'OpenRouter rate-limited this request.';
    return `${why}${extra} Wait and try again.`;
  }
  return `AI request failed (${status}): ${detail || 'unknown error'}`;
}

/**
 * Drop OpenRouter routing fields (`provider`, `plugins`) and prompt-cache
 * breakpoints. The input request is not mutated.
 */
function portalChatBody(request, model) {
  const body = { ...request, model };
  delete body.provider;
  delete body.plugins;
  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map(message => {
      if (!Array.isArray(message?.content)) return message;
      return {
        ...message,
        content: message.content.map(part => {
          if (part?.type !== 'text' || !part.cache_control) return part;
          const { cache_control: _cache, ...text } = part;
          return text;
        }),
      };
    });
  }
  return body;
}

/**
 * Chat Completions body for Nous Portal. The wire model id has no `nous:` prefix.
 */
export function nousChatBody(request, model) {
  return portalChatBody(request, model);
}

/**
 * OpenAI-compatible body for the Gemini API. Maps OpenRouter's `reasoning`
 * object onto `reasoning_effort` and drops it. Gemini 3 cannot turn thinking
 * off, so `none` is omitted rather than sent. `xhigh` is not a Gemini effort.
 */
export function geminiChatBody(request, model) {
  const body = portalChatBody(request, model);
  const effort = body.reasoning && typeof body.reasoning === 'object' ? body.reasoning.effort : undefined;
  delete body.reasoning;
  if (body.reasoning_effort == null && typeof effort === 'string') {
    const mapped = mapGeminiEffort(effort);
    if (mapped) body.reasoning_effort = mapped;
  }
  return body;
}

function mapGeminiEffort(effort) {
  if (effort === 'none') return null;
  if (effort === 'xhigh') return 'high';
  if (effort === 'minimal' || effort === 'low' || effort === 'medium' || effort === 'high') return effort;
  return null;
}

/**
 * How long to wait before another attempt after a transient failure.
 * Gemini and Nous free tiers need a longer pause than OpenRouter; a
 * Retry-After header wins when it asks for more.
 *
 * @param {string} provider
 * @param {number} attempt 1-based attempt that just failed
 * @param {string | null | undefined} retryAfterHeader
 */
export function chatRetryDelayMs(provider, attempt, retryAfterHeader) {
  const attemptN = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 1;
  const base = provider === 'gemini' || provider === 'nous'
    ? 8000 * attemptN
    : 1000 * 2 ** (attemptN - 1);
  return Math.max(base, retryAfterToMs(retryAfterHeader));
}

function retryAfterToMs(header) {
  if (header == null) return 0;
  const raw = String(header).trim();
  if (!raw) return 0;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.max(0, Number(raw)) * 1000;
  const when = Date.parse(raw);
  if (!Number.isFinite(when)) return 0;
  return Math.max(0, when - Date.now());
}

export function missingProviderKeyMessage(provider) {
  if (provider === 'nous') {
    return 'Nous Portal is not configured: NOUS_API_KEY is missing from the deployment secrets. Text features use it once the secret is set. Plan reading stays on OpenRouter.';
  }
  if (provider === 'gemini') {
    return 'Google Gemini is not configured: GEMINI_API_KEY is missing from the deployment secrets. Text features (bid extraction, narration, proposals), takeoff of plan sets up to 6 MB, and plan-search grounding use it once the secret is set.';
  }
  return 'OpenRouter is not configured: OPENROUTER_API_KEY is missing from the deployment secrets.';
}
