import {
  GEMINI_SUGGESTED,
  NOUS_SUGGESTED,
  geminiListedCapabilities,
  isGeminiChatModel,
  mergeGeminiCatalog,
  normalizeGeminiListedId,
} from '@/lib/ai/providers.mjs';
import { AI_ROLES_BY_NAME, type AiCapability, type AiRole } from '@/lib/ai-models';

// Live model catalogs, reduced to what the model picker needs.
// OpenRouter and Nous listings are public (no key) and OpenRouter-shaped.
// Gemini's list needs GEMINI_API_KEY; without it the picker still offers the
// pinned free-tier Flash models. Each successful fetch is cached per Worker
// isolate for an hour.

const OPENROUTER_CATALOG_URL = 'https://openrouter.ai/api/v1/models';
const NOUS_CATALOG_URL = 'https://inference-api.nousresearch.com/v1/models';
const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const TTL_MS = 60 * 60 * 1000;

const GEMINI_PINNED_META: Record<string, { name: string; contextLength: number }> = {
  'gemini-3.8-flash': { name: 'Gemini 3.8 Flash (free tier)', contextLength: 1_048_576 },
  'gemini-3.6-flash': { name: 'Gemini 3.6 Flash (free tier)', contextLength: 1_048_576 },
  'gemini-3.5-flash-lite': { name: 'Gemini 3.5 Flash-Lite (free tier)', contextLength: 1_048_576 },
  'gemini-3.1-flash-lite': { name: 'Gemini 3.1 Flash-Lite (free tier)', contextLength: 1_048_576 },
};

export interface CatalogModel {
  id: string;
  name: string;
  /** USD per million tokens. */
  inputPer1M: number;
  outputPer1M: number;
  contextLength: number | null;
  capabilities: AiCapability[];
}

interface RawModel {
  id: string;
  name?: string;
  pricing?: { prompt?: string; completion?: string };
  context_length?: number | null;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  supported_parameters?: string[];
}

const caches = new Map<string, { at: number; models: CatalogModel[] }>();

function capabilitiesOf(model: RawModel): AiCapability[] {
  const inputs = model.architecture?.input_modalities ?? [];
  const params = model.supported_parameters ?? [];
  const caps: AiCapability[] = [];
  if (inputs.includes('file')) caps.push('file_input');
  if (inputs.includes('image')) caps.push('image_input');
  if (params.includes('structured_outputs') || params.includes('response_format')) caps.push('structured_output');
  if (params.includes('reasoning')) caps.push('reasoning');
  if (params.includes('tools')) caps.push('tools');
  return caps;
}

function perMillion(value: string | undefined): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 1e6 * 1000) / 1000 : 0;
}

async function fetchCatalog(url: string, label: string): Promise<CatalogModel[]> {
  const hit = caches.get(url);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.models;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${label} model catalog returned HTTP ${res.status}`);
  const body = (await res.json()) as { data?: RawModel[] };
  const models = (body.data ?? [])
    // Batch variants are asynchronous and cannot serve an interactive call.
    .filter(m => typeof m.id === 'string' && !m.id.endsWith(':batch'))
    .filter(m => (m.architecture?.output_modalities ?? ['text']).includes('text'))
    .map(m => ({
      id: m.id,
      name: m.name ?? m.id,
      inputPer1M: perMillion(m.pricing?.prompt),
      outputPer1M: perMillion(m.pricing?.completion),
      contextLength: m.context_length ?? null,
      capabilities: capabilitiesOf(m),
    }));
  caches.set(url, { at: Date.now(), models });
  return models;
}

/** Text-output chat models currently listed on OpenRouter. */
export async function modelCatalog(): Promise<CatalogModel[]> {
  return fetchCatalog(OPENROUTER_CATALOG_URL, 'OpenRouter');
}

/**
 * Nous Portal's public catalog (same shape as OpenRouter's). Hermes 4 70B
 * is pinned in front when the listing omits it — the native text model id
 * is `hermes-4-70b` (portal.nousresearch.com/info: $0.05 / $0.20 per 1M,
 * 128k context). File/PDF plugins are not offered here; callers that need
 * them stay on OpenRouter.
 */
export async function nousModelCatalog(): Promise<CatalogModel[]> {
  const listed = await fetchCatalog(NOUS_CATALOG_URL, 'Nous Portal');
  const ids = new Set(listed.map(m => m.id));
  const pinned: CatalogModel[] = NOUS_SUGGESTED.filter(id => !ids.has(id)).map(id => ({
    id,
    name: id === 'hermes-4-70b' ? 'Hermes 4 70B' : id,
    inputPer1M: 0.05,
    outputPer1M: 0.2,
    contextLength: 128000,
    capabilities: ['structured_output', 'reasoning'],
  }));
  return [...pinned, ...listed];
}

/** Free-tier Flash models, offered even when the live Gemini list is unreachable. */
export function pinnedGeminiModels(): CatalogModel[] {
  return (GEMINI_SUGGESTED as readonly string[]).map(id => ({
    id,
    name: GEMINI_PINNED_META[id]?.name ?? id,
    inputPer1M: 0,
    outputPer1M: 0,
    contextLength: GEMINI_PINNED_META[id]?.contextLength ?? null,
    capabilities: geminiListedCapabilities(id) as AiCapability[],
  }));
}

interface GeminiListModel {
  name?: string;
  displayName?: string;
  inputTokenLimit?: number;
  supportedGenerationMethods?: string[];
}

/**
 * Gemini's model list. `live` is true only after a successful fetch with
 * GEMINI_API_KEY — settings then requires the id to be on that list.
 * A missing key or a failed fetch still returns the pinned free-tier models
 * and sets `live` false so a previously saved id can be re-saved.
 */
export async function geminiModelCatalog(): Promise<{ models: CatalogModel[]; error: string | null; live: boolean }> {
  const pinned = pinnedGeminiModels();
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { models: pinned, error: null, live: false };

  const hit = caches.get(GEMINI_MODELS_URL);
  if (hit && Date.now() - hit.at < TTL_MS) return { models: hit.models, error: null, live: true };

  try {
    const listed = await fetchGeminiModels(key);
    const models = mergeGeminiCatalog(pinned, listed) as CatalogModel[];
    caches.set(GEMINI_MODELS_URL, { at: Date.now(), models });
    return { models, error: null, live: true };
  } catch (err) {
    return {
      models: pinned,
      error: err instanceof Error ? err.message : 'Could not load Google Gemini models',
      live: false,
    };
  }
}

async function fetchGeminiModels(key: string): Promise<CatalogModel[]> {
  const models: CatalogModel[] = [];
  let pageToken = '';
  for (let page = 0; page < 5; page++) {
    const url = new URL(GEMINI_MODELS_URL);
    url.searchParams.set('pageSize', '100');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const res = await fetch(url, {
      headers: { 'x-goog-api-key': key },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Google Gemini model catalog returned HTTP ${res.status}`);
    const body = (await res.json()) as { models?: GeminiListModel[]; nextPageToken?: string };
    for (const row of body.models ?? []) {
      const id = normalizeGeminiListedId(row.name);
      if (!id || !isGeminiChatModel(id)) continue;
      const methods = row.supportedGenerationMethods ?? [];
      if (methods.length > 0 && !methods.includes('generateContent')) continue;
      const context = row.inputTokenLimit;
      models.push({
        id,
        name: row.displayName?.trim() || id,
        inputPer1M: 0,
        outputPer1M: 0,
        contextLength: typeof context === 'number' && Number.isFinite(context) ? context : null,
        capabilities: geminiListedCapabilities(id) as AiCapability[],
      });
    }
    pageToken = body.nextPageToken ?? '';
    if (!pageToken) break;
  }
  return models;
}

/** Capabilities `role` needs that `model` lacks; empty means it can run the role. */
export function missingCapabilities(role: AiRole, model: CatalogModel): AiCapability[] {
  return AI_ROLES_BY_NAME[role].requires.filter(cap => !model.capabilities.includes(cap));
}
