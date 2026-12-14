import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser } from '@/lib/auth';
import { DEFAULT_TRADE_SCOPE, MAX_TRADES, normalizeTrades } from '@/lib/trades';
import {
  AI_ROLES,
  CAPABILITY_LABELS,
  aiModelOverrides,
  isAllowedAiModel,
  normalizeAiModels,
  normalizeTakeoffSource,
  toModelSlug,
} from '@/lib/ai-models';
import { geminiModelCatalog, missingCapabilities, modelCatalog, nousModelCatalog, type CatalogModel } from '@/lib/ai-catalog';
import { GEMINI_SUGGESTED, NOUS_SUGGESTED, parseGeminiModel, parseNousModel, roleAllowsGemini, roleAllowsNous } from '@/lib/ai/providers.mjs';

function geminiRoleError(spec: { role: string; label: string }): string {
  return `${spec.label} cannot use that Google Gemini model.`;
}

// GET /api/settings — workspace estimating and AI defaults
export async function GET() {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const serviceClient = createServiceClient();
  const { data, error } = await serviceClient
    .from('workspaces')
    .select('default_markup_pct, default_margin_pct')
    .eq('id', auth.workspaceId)
    .single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // Optional-column reads remain separate so GET still works while a local
  // database is between migrations. PATCH is deliberately stricter: it never
  // claims a requested field was saved when its column is absent.
  const [{ data: scope }, { data: models }, { data: source }] = await Promise.all([
    serviceClient.from('workspaces').select('default_trades').eq('id', auth.workspaceId).maybeSingle(),
    serviceClient.from('workspaces').select('ai_models').eq('id', auth.workspaceId).maybeSingle(),
    serviceClient.from('workspaces').select('takeoff_source').eq('id', auth.workspaceId).maybeSingle(),
  ]);

  return NextResponse.json({
    default_markup_pct: Number(data.default_markup_pct ?? 10),
    default_margin_pct: Number(data.default_margin_pct ?? 8),
    default_trades: normalizeTrades(scope?.default_trades, DEFAULT_TRADE_SCOPE),
    ai_models: normalizeAiModels(models?.ai_models),
    takeoff_source: normalizeTakeoffSource(source?.takeoff_source),
  });
}

// PATCH /api/settings — update only fields explicitly supplied by the caller.
export async function PATCH(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  if (auth.role === 'viewer') {
    return NextResponse.json({ error: 'Viewers cannot change settings' }, { status: 403 });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Settings must be an object' }, { status: 400 });
  }

  const updates: Record<string, unknown> = {};
  if (body.default_markup_pct !== undefined) {
    const markup = Number(body.default_markup_pct);
    if (!Number.isFinite(markup) || markup < 0 || markup > 100) {
      return NextResponse.json({ error: 'Markup must be between 0 and 100' }, { status: 400 });
    }
    updates.default_markup_pct = markup;
  }
  if (body.default_margin_pct !== undefined) {
    const margin = Number(body.default_margin_pct);
    if (!Number.isFinite(margin) || margin < 0 || margin > 100) {
      return NextResponse.json({ error: 'Margin must be between 0 and 100' }, { status: 400 });
    }
    updates.default_margin_pct = margin;
  }

  if (body.default_trades !== undefined) {
    if (!Array.isArray(body.default_trades) || body.default_trades.length > MAX_TRADES) {
      return NextResponse.json({ error: `Select 1-${MAX_TRADES} default trades` }, { status: 400 });
    }
    const trades = normalizeTrades(body.default_trades);
    if (trades.length === 0) {
      return NextResponse.json({ error: 'Select at least one default trade' }, { status: 400 });
    }
    updates.default_trades = trades;
  }

  if (body.ai_models !== undefined) {
    if (typeof body.ai_models !== 'object' || body.ai_models === null || Array.isArray(body.ai_models)) {
      return NextResponse.json({ error: 'ai_models must be an object' }, { status: 400 });
    }
    // The live catalog is the authority on what a model can do. If a provider
    // is unreachable, accept well-formed ids for that provider rather than
    // block every save; a bad pick then fails loudly on its first run.
    let catalog: Map<string, CatalogModel> | null = null;
    let nousCatalog: Map<string, CatalogModel> | null = null;
    let geminiCatalog: Map<string, CatalogModel> | null = null;
    try {
      catalog = new Map((await modelCatalog()).map(m => [m.id, m]));
    } catch {
      catalog = null;
    }
    try {
      nousCatalog = new Map((await nousModelCatalog()).map(m => [m.id, m]));
    } catch {
      nousCatalog = null;
    }
    try {
      const gemini = await geminiModelCatalog();
      // A live list is the authority. A missing key or a failed fetch leaves
      // this null so a well-formed id already on the workspace can be re-saved.
      geminiCatalog = gemini.live ? new Map(gemini.models.map(m => [m.id, m])) : null;
    } catch {
      geminiCatalog = null;
    }
    for (const [role, id] of Object.entries(body.ai_models as Record<string, unknown>)) {
      const spec = AI_ROLES.find(r => r.role === role);
      if (!spec) return NextResponse.json({ error: `Unknown AI feature "${role}"` }, { status: 400 });
      if (!isAllowedAiModel(spec.role, id)) {
        const nous = parseNousModel(typeof id === 'string' ? id : '');
        if (nous && !roleAllowsNous(spec.role)) {
          return NextResponse.json(
            { error: `${spec.label} reads plan files or uses OpenRouter tools, which Nous Portal cannot serve. Keep it on an OpenRouter model.` },
            { status: 400 },
          );
        }
        const gemini = parseGeminiModel(typeof id === 'string' ? id : '');
        if (gemini && !roleAllowsGemini(spec.role)) {
          return NextResponse.json({ error: geminiRoleError(spec) }, { status: 400 });
        }
        return NextResponse.json({ error: `${spec.label} cannot run on "${String(id)}"` }, { status: 400 });
      }
      const slug = toModelSlug(id)!;
      const nous = parseNousModel(slug);
      if (nous) {
        if (nousCatalog) {
          const model = nousCatalog.get(nous.model);
          const suggested = (NOUS_SUGGESTED as readonly string[]).includes(nous.model);
          if (!model && !suggested) {
            return NextResponse.json({ error: `"${nous.model}" is not a Nous Portal model` }, { status: 400 });
          }
          if (model) {
            const missing = missingCapabilities(spec.role, model);
            if (missing.length) {
              return NextResponse.json(
                { error: `${spec.label} needs ${missing.map(c => CAPABILITY_LABELS[c]).join(', ')}, which ${model.name} does not support` },
                { status: 400 },
              );
            }
          }
        }
        continue;
      }
      const gemini = parseGeminiModel(slug);
      if (gemini) {
        if (geminiCatalog) {
          const model = geminiCatalog.get(gemini.model);
          const suggested = (GEMINI_SUGGESTED as readonly string[]).includes(gemini.model);
          if (!model && !suggested) {
            return NextResponse.json({ error: `"${gemini.model}" is not a Google Gemini model` }, { status: 400 });
          }
          if (model) {
            const missing = missingCapabilities(spec.role, model);
            if (missing.length) {
              return NextResponse.json(
                { error: `${spec.label} needs ${missing.map(c => CAPABILITY_LABELS[c]).join(', ')}, which ${model.name} does not support` },
                { status: 400 },
              );
            }
          }
        }
        continue;
      }
      if (catalog) {
        const model = catalog.get(slug);
        if (!model) {
          return NextResponse.json({ error: `"${String(id)}" is not an OpenRouter model` }, { status: 400 });
        }
        const missing = missingCapabilities(spec.role, model);
        if (missing.length) {
          return NextResponse.json(
            { error: `${spec.label} needs ${missing.map(c => CAPABILITY_LABELS[c]).join(', ')}, which ${model.name} does not support` },
            { status: 400 },
          );
        }
      }
    }
    const models = aiModelOverrides(normalizeAiModels(body.ai_models));
    updates.ai_models = models;
  }

  if (body.takeoff_source !== undefined) {
    const takeoffSource = normalizeTakeoffSource(body.takeoff_source);
    if (body.takeoff_source !== 'subscription' && body.takeoff_source !== 'api') {
      return NextResponse.json({ error: 'Invalid takeoff_source' }, { status: 400 });
    }
    updates.takeoff_source = takeoffSource;
  }

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: 'No settings supplied' }, { status: 400 });
  }

  const serviceClient = createServiceClient();
  const { data: written, error } = await serviceClient
    .from('workspaces')
    .update(updates)
    .eq('id', auth.workspaceId)
    .select('id')
    .maybeSingle();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!written) return NextResponse.json({ error: 'Workspace settings were not saved' }, { status: 409 });

  return NextResponse.json({ success: true });
}
