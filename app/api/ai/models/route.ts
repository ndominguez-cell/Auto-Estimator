import { NextResponse } from 'next/server';

import { geminiModelCatalog, modelCatalog, missingCapabilities, nousModelCatalog, pinnedGeminiModels, type CatalogModel } from '@/lib/ai-catalog';
import { AI_ROLES, roleAllowsGemini, roleAllowsNous, type AiRole } from '@/lib/ai-models';
import { requireUser } from '@/lib/auth';

function rolesFor(models: CatalogModel[], allow: (role: AiRole) => boolean): Record<AiRole, string[]> {
  return Object.fromEntries(
    AI_ROLES.map(spec => [
      spec.role,
      allow(spec.role) ? models.filter(m => missingCapabilities(spec.role, m).length === 0).map(m => m.id) : [],
    ]),
  ) as Record<AiRole, string[]>;
}

// GET /api/ai/models — models each AI feature can run on, per provider.
// `models` and `roles` stay the OpenRouter lists so existing clients keep working.
// Nous is offered on text roles. Gemini is also offered for AI Takeoff (6 MB inline) and Plan Search grounding.
export async function GET() {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const [openrouterResult, nousResult, geminiResult] = await Promise.allSettled([
    modelCatalog(),
    nousModelCatalog(),
    geminiModelCatalog(),
  ]);
  if (openrouterResult.status === 'rejected' && nousResult.status === 'rejected' && geminiResult.status === 'rejected') {
    const err = openrouterResult.reason;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Could not load the model catalog' },
      { status: 502 },
    );
  }

  const openrouterModels = openrouterResult.status === 'fulfilled' ? openrouterResult.value : [];
  const nousModels = nousResult.status === 'fulfilled' ? nousResult.value : [];
  const gemini = geminiResult.status === 'fulfilled'
    ? geminiResult.value
    : { models: pinnedGeminiModels(), error: 'Could not load Google Gemini models', live: false };
  const openrouterRoles = rolesFor(openrouterModels, () => true);
  const nousRoles = rolesFor(nousModels, roleAllowsNous);
  const geminiRoles = rolesFor(gemini.models, roleAllowsGemini);

  return NextResponse.json({
    models: openrouterModels,
    roles: openrouterRoles,
    providers: {
      openrouter: {
        label: 'OpenRouter',
        configured: !!process.env.OPENROUTER_API_KEY,
        models: openrouterModels,
        roles: openrouterRoles,
        error: openrouterResult.status === 'rejected'
          ? (openrouterResult.reason instanceof Error ? openrouterResult.reason.message : 'Could not load OpenRouter models')
          : null,
      },
      nous: {
        label: 'Nous Portal',
        configured: !!process.env.NOUS_API_KEY,
        models: nousModels,
        roles: nousRoles,
        error: nousResult.status === 'rejected'
          ? (nousResult.reason instanceof Error ? nousResult.reason.message : 'Could not load Nous Portal models')
          : null,
      },
      gemini: {
        label: 'Google Gemini',
        configured: !!process.env.GEMINI_API_KEY,
        models: gemini.models,
        roles: geminiRoles,
        error: gemini.error,
      },
    },
  });
}
