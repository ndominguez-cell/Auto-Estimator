import { chatRetryDelayMs, describeAiHttpError, geminiChatBody, missingProviderKeyMessage, nousChatBody, resolveChatRoute } from '@/lib/ai/providers.mjs';
import { BRAND } from '@/lib/branding';

// The one place the app talks to a language model.
//
// OpenRouter is the default (https://openrouter.ai/api/v1/chat/completions).
// A model id prefixed `nous:` goes to Nous Portal
// (https://inference-api.nousresearch.com/v1/chat/completions) with NOUS_API_KEY.
// A model id prefixed `gemini:` goes to the Gemini API's OpenAI-compatible
// chat endpoint with GEMINI_API_KEY (a Google AI Studio key, Worker secret).
// Plan files and OpenRouter server tools never follow those prefixes — see
// lib/ai/providers.mjs. Plain fetch, no SDK, so all three run inside the Worker.

const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const NOUS_ENDPOINT = 'https://inference-api.nousresearch.com/v1/chat/completions';
const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';

type ChatProvider = 'openrouter' | 'nous' | 'gemini';

export type ChatContentPart =
  | { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'file'; file: { filename: string; file_data: string } };

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ChatContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  /** Parsed-file / citation annotations OpenRouter returned; echo them back to skip re-parsing. */
  annotations?: unknown[];
}

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  max_tokens?: number;
  temperature?: number;
  reasoning?: { effort?: ReasoningEffort; max_tokens?: number; exclude?: boolean };
  response_format?:
    | { type: 'json_object' }
    | { type: 'json_schema'; json_schema: { name: string; strict?: boolean; schema: Record<string, unknown> } };
  tools?: unknown[];
  tool_choice?: 'auto' | 'none' | 'required';
  plugins?: Array<{ id: string; [key: string]: unknown }>;
  provider?: { require_parameters?: boolean; [key: string]: unknown };
  max_tool_calls?: number;
}

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
  /** USD, as billed by OpenRouter. */
  cost?: number;
  server_tool_use?: { web_search_requests?: number };
}

export interface ChatResponse {
  id: string;
  model: string;
  choices: Array<{
    finish_reason: string | null;
    message: {
      role: 'assistant';
      content: string | null;
      tool_calls?: ToolCall[];
      annotations?: unknown[];
    };
  }>;
  usage?: ChatUsage;
}

export class AiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly metadata?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AiError';
  }
}

/** Is at least one model provider configured for this deployment? */
export function isAiConfigured(): boolean {
  return !!process.env.OPENROUTER_API_KEY || !!process.env.NOUS_API_KEY || !!process.env.GEMINI_API_KEY;
}

export const AI_NOT_CONFIGURED =
  'AI is not configured: set OPENROUTER_API_KEY (default), GEMINI_API_KEY, or NOUS_API_KEY on the deployment secrets.';

// Transient failures worth one more attempt. 429s and 5xx come from upstream
// providers often enough that a single retry turns most of them into a success.
const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function providerHeaders(provider: ChatProvider, key: string): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${key}`,
    'content-type': 'application/json',
  };
  if (provider === 'openrouter') {
    headers['X-OpenRouter-Title'] = `${BRAND.companyName} Bid Platform`;
    if (process.env.NEXT_PUBLIC_APP_URL) headers['HTTP-Referer'] = process.env.NEXT_PUBLIC_APP_URL;
  }
  return headers;
}

function providerKey(provider: ChatProvider): string | undefined {
  if (provider === 'nous') return process.env.NOUS_API_KEY;
  if (provider === 'gemini') return process.env.GEMINI_API_KEY;
  return process.env.OPENROUTER_API_KEY;
}

function providerEndpoint(provider: ChatProvider): string {
  if (provider === 'nous') return NOUS_ENDPOINT;
  if (provider === 'gemini') return GEMINI_ENDPOINT;
  return OPENROUTER_ENDPOINT;
}

function providerPayload(provider: ChatProvider, request: ChatRequest, model: string): ChatRequest {
  if (provider === 'nous') return nousChatBody(request, model);
  if (provider === 'gemini') return geminiChatBody(request, model);
  return { ...request, model };
}

/** One Chat Completions call, with retries on transient failures. */
export async function chat(request: ChatRequest, { signal }: { signal?: AbortSignal } = {}): Promise<ChatResponse> {
  const route = resolveChatRoute(request);
  if ('error' in route) throw new AiError(route.error, 400);

  const provider = route.provider as ChatProvider;
  const key = providerKey(provider);
  if (!key) throw new AiError(missingProviderKeyMessage(provider), 503);

  const endpoint = providerEndpoint(provider);
  const headers = providerHeaders(provider, key);
  const payload = providerPayload(provider, request, route.model);

  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let res: Response;
    try {
      res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload), signal });
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = err;
      if (attempt < MAX_ATTEMPTS) await sleep(chatRetryDelayMs(provider, attempt, null));
      continue;
    }

    const text = await res.text();
    let body: (ChatResponse & { error?: { message?: string; code?: number; metadata?: Record<string, unknown> } }) | null = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }

    // OpenRouter can report a provider failure inside a 200 body.
    const error = body?.error;
    if (!res.ok || error) {
      const status = typeof error?.code === 'number' ? error.code : res.status;
      const message = error?.message ?? (text.slice(0, 300) || res.statusText);
      lastError = new AiError(describeAiHttpError(status, message, provider), status, error?.metadata);
      if (RETRY_STATUSES.has(status) && attempt < MAX_ATTEMPTS) {
        await sleep(chatRetryDelayMs(provider, attempt, res.headers.get('retry-after')));
        continue;
      }
      throw lastError;
    }
    if (!body?.choices?.length) {
      lastError = new AiError('AI returned an empty response', 502);
      if (attempt < MAX_ATTEMPTS) continue;
      throw lastError;
    }
    return body;
  }
  throw lastError instanceof Error ? lastError : new AiError('AI request failed', 502);
}

/** The assistant's text. */
export function messageText(response: ChatResponse): string {
  return response.choices[0]?.message?.content ?? '';
}

/** Did the model stop because it ran out of output budget? */
export function wasTruncated(response: ChatResponse): boolean {
  return response.choices[0]?.finish_reason === 'length';
}

/**
 * Pull a JSON object out of model text. Structured-output mode returns bare
 * JSON, but a provider that ignores response_format may wrap it in a fence or
 * prose, so be forgiving about the wrapper and strict about the content.
 */
export function extractJson(text: string): unknown {
  let body = text.trim();
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) body = fence[1].trim();
  try {
    return JSON.parse(body);
  } catch {
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start === -1 || end <= start) throw new Error('AI response contained no JSON object');
    return JSON.parse(body.slice(start, end + 1));
  }
}

/**
 * A structured-output call: the response must be JSON matching `schema`.
 *
 * `require_parameters` keeps OpenRouter from routing to a provider that would
 * silently drop response_format (or reasoning), so the schema is enforced
 * wherever the model runs. Callers still validate what comes back — every
 * number the app shows is re-checked in code regardless.
 */
export async function chatJson<T>(
  request: Omit<ChatRequest, 'response_format'> & { schema: Record<string, unknown>; schemaName: string },
  options: { signal?: AbortSignal } = {},
): Promise<{ data: T; response: ChatResponse }> {
  const { schema, schemaName, ...rest } = request;
  const response = await chat(
    {
      ...rest,
      response_format: { type: 'json_schema', json_schema: { name: schemaName, strict: false, schema } },
      provider: { require_parameters: true, ...rest.provider },
    },
    options,
  );
  if (wasTruncated(response)) {
    throw new AiError('The AI ran out of room before finishing its answer.', 422);
  }
  try {
    return { data: extractJson(messageText(response)) as T, response };
  } catch {
    throw new AiError('The AI response could not be read as structured data.', 422);
  }
}

/** Token + cost receipt in the shape the app already stores on jobs. */
export function usageReceipt(usage: ChatUsage | undefined) {
  return {
    input_tokens: usage?.prompt_tokens ?? 0,
    output_tokens: usage?.completion_tokens ?? 0,
    cache_read_input_tokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
    cache_creation_input_tokens: usage?.prompt_tokens_details?.cache_write_tokens ?? 0,
    reasoning_tokens: usage?.completion_tokens_details?.reasoning_tokens ?? 0,
    cost_usd: typeof usage?.cost === 'number' ? usage.cost : null,
  };
}
