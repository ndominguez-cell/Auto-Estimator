// Which model each AI feature runs on.
//
// Calls go through lib/ai/openrouter.ts. The default provider is OpenRouter,
// and a model is an OpenRouter slug such as `anthropic/claude-opus-5`.
// A Nous Portal model is stored as `nous:<id>` (for example `nous:hermes-4-70b`).
// A Google Gemini model is stored as `gemini:<id>` (for example
// `gemini:gemini-3.8-flash`). Gemini may run text roles, AI Takeoff for plan
// sets up to 6 MB, and Plan Search via Google Search grounding. Nous stays on
// the text roles (lib/ai/providers.mjs).
// Model choice is a workspace setting (Settings → AI Models, stored on
// workspaces.ai_models) rather than a hardcoded constant, because the right
// answer moves: a new model ships, a feature turns out not to need the
// expensive one, or one plan package is worth running on the most capable
// model available. Defaults below are what the app ships with — an empty
// override map behaves exactly as before.
//
// Not every model can serve every role. Each role declares the capabilities
// its call site depends on (reading PDFs, structured output, reasoning, tool
// calls); Settings only offers models whose OpenRouter listing has them, and
// `/api/settings` re-checks against the live catalog (lib/ai-catalog.ts) before
// saving. Letting an unsupported model through turns a settings mistake into a
// 400 that surfaces to the estimator as "the AI failed".

import {
  GEMINI_DEFAULT_MODEL,
  GEMINI_SUGGESTED,
  parseGeminiModel,
  parseNousModel,
  roleAllowsGemini,
  roleAllowsNous,
} from './ai/providers.mjs';

export { GEMINI_DEFAULT_MODEL, GEMINI_SUGGESTED, roleAllowsGemini, roleAllowsNous };

export type AiRole = 'estimator' | 'narration' | 'plan_finder' | 'extraction' | 'proposal';
export type AiProvider = 'openrouter' | 'nous' | 'gemini';

/**
 * Where takeoffs come from. `subscription` imports a takeoff run by hand in
 * Claude Code (.claude/skills/ngu-takeoff) at no API cost; `api` runs it
 * automatically on the workspace's AI Takeoff model. `api_opus` / `api_sonnet`
 * are the pre-OpenRouter values, still accepted on read.
 */
export type TakeoffSource = 'subscription' | 'api';

export const DEFAULT_TAKEOFF_SOURCE: TakeoffSource = 'subscription';

export function normalizeTakeoffSource(value: unknown): TakeoffSource {
  return value === 'api' || value === 'api_opus' || value === 'api_sonnet' ? 'api' : DEFAULT_TAKEOFF_SOURCE;
}

/** What a role's call site needs from a model. */
export type AiCapability = 'file_input' | 'image_input' | 'structured_output' | 'reasoning' | 'tools';

export const CAPABILITY_LABELS: Record<AiCapability, string> = {
  file_input: 'reads PDFs',
  image_input: 'reads images',
  structured_output: 'structured JSON output',
  reasoning: 'reasoning',
  tools: 'tool calling',
};

export interface AiRoleSpec {
  role: AiRole;
  label: string;
  /** What this model actually does, in the estimator's terms. */
  description: string;
  requires: AiCapability[];
  defaultModel: string;
  /** Shown first in the picker; any other eligible model can still be chosen. */
  suggested: string[];
}

export const AI_ROLES: AiRoleSpec[] = [
  {
    role: 'estimator',
    label: 'AI Takeoff',
    description:
      'Reads the plan set and produces quantities and line items. OpenRouter fetches the sheets. Gemini inlines sets up to 6 MB. Larger sets, or a takeoff from Nous, ChatGPT, Grok, or Claude, come in through Upload Project.',
    requires: ['file_input', 'image_input', 'structured_output', 'reasoning'],
    defaultModel: 'anthropic/claude-opus-5',
    suggested: ['anthropic/claude-opus-5.5', 'anthropic/claude-opus-5', 'openai/gpt-6.1-sol', 'google/gemini-4-argon', 'anthropic/claude-sonnet-5.5'],
  },
  {
    role: 'narration',
    label: 'Recommendations & Prescriptions',
    description:
      'Narrates the risk/prescription packet. It never originates a number — every figure is computed in code and re-verified before display.',
    requires: ['structured_output'],
    defaultModel: 'anthropic/claude-sonnet-5',
    suggested: ['anthropic/claude-sonnet-5.5', 'anthropic/claude-sonnet-5', 'openai/gpt-6.1-sol', 'google/gemini-3.8-flash'],
  },
  {
    role: 'plan_finder',
    label: 'Plan Search',
    description:
      'Hunts public plan sources and opens each hit to verify it. OpenRouter uses its web search tool. Gemini uses Search grounding when the key allows it. Nous has no web search.',
    requires: ['tools'],
    defaultModel: 'anthropic/claude-sonnet-5',
    suggested: ['anthropic/claude-sonnet-5.5', 'anthropic/claude-sonnet-5', 'openai/gpt-6.1-sol', 'google/gemini-3.8-flash'],
  },
  {
    role: 'extraction',
    label: 'Bid Extraction',
    description:
      'Pulls due dates, GC contact, trades and plan links out of an email, a pasted page or a URL. Single-shot, high volume.',
    requires: [],
    defaultModel: 'anthropic/claude-haiku-4.5',
    suggested: ['anthropic/claude-haiku-5.5', 'anthropic/claude-haiku-4.5', 'openai/gpt-6-luna', 'google/gemini-3.8-flash'],
  },
  {
    role: 'proposal',
    label: 'Proposal Drafts',
    description: 'Writes the cover email that goes to the GC with a bid.',
    requires: [],
    defaultModel: 'anthropic/claude-haiku-4.5',
    suggested: ['anthropic/claude-haiku-5.5', 'anthropic/claude-haiku-4.5', 'anthropic/claude-sonnet-5.5', 'openai/gpt-6-luna'],
  },
];

export const AI_ROLES_BY_NAME: Record<AiRole, AiRoleSpec> = Object.fromEntries(
  AI_ROLES.map(spec => [spec.role, spec]),
) as Record<AiRole, AiRoleSpec>;

export const DEFAULT_AI_MODELS: Record<AiRole, string> = Object.fromEntries(
  AI_ROLES.map(spec => [spec.role, spec.defaultModel]),
) as Record<AiRole, string>;

/** One-click defaults for a high-quality, low incremental-cost demo. */
export const DEMO_ECONOMY_AI_MODELS: Record<AiRole, string> = {
  estimator: 'anthropic/claude-opus-5',
  narration: 'anthropic/claude-sonnet-5',
  plan_finder: 'anthropic/claude-sonnet-5',
  extraction: 'anthropic/claude-haiku-4.5',
  proposal: 'anthropic/claude-haiku-4.5',
};

const SLUG = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i;

/**
 * Map a pre-OpenRouter Anthropic id (`claude-opus-4-8`) to its OpenRouter slug
 * (`anthropic/claude-opus-4.8`). A Nous id (`nous:hermes-4-70b`) and a Gemini id
 * (`gemini:gemini-3.8-flash`) pass through with the prefix kept. Anything
 * already a slug passes through.
 */
export function toModelSlug(id: unknown): string | null {
  if (typeof id !== 'string') return null;
  const trimmed = id.trim();
  const nous = parseNousModel(trimmed);
  if (nous) return nous.stored;
  const gemini = parseGeminiModel(trimmed);
  if (gemini) return gemini.stored;
  if (SLUG.test(trimmed)) return trimmed;
  const versioned = trimmed.match(/^(claude-[a-z]+)-(\d+)-(\d+)$/);
  if (versioned) return `anthropic/${versioned[1]}-${versioned[2]}.${versioned[3]}`;
  if (/^claude-[a-z]+-\d+$/.test(trimmed)) return `anthropic/${trimmed}`;
  return null;
}

export function modelProvider(id: string): AiProvider {
  if (parseNousModel(id)) return 'nous';
  if (parseGeminiModel(id)) return 'gemini';
  return 'openrouter';
}

/**
 * Is `id` shaped like a model this role could be set to? Capability checks
 * need the live catalog and happen in `/api/settings`; this is the cheap,
 * synchronous guard that keeps garbage out of the API call.
 */
export function isAllowedAiModel(role: AiRole, id: unknown): id is string {
  const slug = toModelSlug(id);
  if (!slug || !AI_ROLES_BY_NAME[role]) return false;
  if (modelProvider(slug) === 'nous' && !roleAllowsNous(role)) return false;
  if (modelProvider(slug) === 'gemini' && !roleAllowsGemini(role)) return false;
  return true;
}

/**
 * Turn whatever is on the workspace row into a complete role → model map.
 * Unknown roles and malformed ids are dropped in favour of the default rather
 * than passed to the API; legacy Claude ids become their OpenRouter slugs.
 */
export function normalizeAiModels(raw: unknown): Record<AiRole, string> {
  const overrides = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const resolved = { ...DEFAULT_AI_MODELS };
  for (const spec of AI_ROLES) {
    const slug = toModelSlug(overrides[spec.role]);
    if (slug && isAllowedAiModel(spec.role, slug)) resolved[spec.role] = slug;
  }
  return resolved;
}

/** The model one role should run on, given the raw workspace value. */
export function resolveAiModel(raw: unknown, role: AiRole): string {
  return normalizeAiModels(raw)[role];
}

/**
 * The model a paid takeoff runs on, or null when the workspace imports
 * subscription takeoffs instead. A workspace still on the legacy `api_sonnet`
 * source keeps Sonnet unless it has since picked an AI Takeoff model.
 */
export function resolveTakeoffModel(rawSource: unknown, rawModels: unknown): string | null {
  if (normalizeTakeoffSource(rawSource) !== 'api') return null;
  const overrides = rawModels && typeof rawModels === 'object' && !Array.isArray(rawModels)
    ? (rawModels as Record<string, unknown>)
    : {};
  if (rawSource === 'api_sonnet' && !toModelSlug(overrides.estimator)) return 'anthropic/claude-sonnet-5';
  return resolveAiModel(rawModels, 'estimator');
}

/** Only what differs from the defaults, so the stored JSON stays small. */
export function aiModelOverrides(models: Record<AiRole, string>): Record<string, string> {
  const diff: Record<string, string> = {};
  for (const spec of AI_ROLES) {
    if (models[spec.role] && models[spec.role] !== spec.defaultModel) {
      diff[spec.role] = models[spec.role];
    }
  }
  return diff;
}
