import { NextResponse } from 'next/server';
import { forbidNonWriter, requireUser } from '@/lib/auth';
import { fitAllCers } from '@/lib/cer.mjs';
import { loadObservations } from '@/lib/cost-evidence';
import { chatJson } from '@/lib/ai/openrouter';
import { workspaceAiModel } from '@/lib/ai-model-settings';
import { loadSeries, pointsByCategory } from '@/lib/index-data';
import { enforceRateLimit, RATE_PRESETS } from '@/lib/ratelimit';
import {
  assembleCostIntel,
  hasRecommendationSignal,
  NO_SIGNAL_HEADLINE,
  RECOMMENDATIONS_SCHEMA,
  RECOMMENDATIONS_SYSTEM_PROMPT,
} from '@/lib/recommendations.mjs';
import { createServiceClient } from '@/lib/supabase/server';

export const maxDuration = 60;

/**
 * AI-powered performance recommendations for an estimate. The model is handed a
 * deterministic evidence packet (variance + escalation + CER, all computed from
 * real data) and asked for prioritized, grounded advice. It cannot invent
 * numbers — everything it may cite is in the packet.
 */
export async function POST(_req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();

  const limited = await enforceRateLimit(supabase, {
    userId: auth.user!.id,
    workspaceId: auth.workspaceId,
    route: 'estimate-recommendations',
    rules: RATE_PRESETS.lightAI,
  });
  if (limited) return limited;

  const { data: estimate, error } = await supabase
    .from('estimates')
    .select('id,created_at,line_items,bids(proposed_start_date)')
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!estimate) return NextResponse.json({ error: 'Estimate not found' }, { status: 404 });

  let observations;
  let series;
  try {
    [observations, series] = await Promise.all([
      loadObservations(supabase, auth.workspaceId!),
      loadSeries(supabase),
    ]);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Failed to load evidence' }, { status: 500 });
  }

  const fromDate = (estimate.created_at as string) ?? undefined;
  const toDate = (estimate as any).bids?.proposed_start_date ?? null;

  const evidence = assembleCostIntel({
    workspaceId: auth.workspaceId,
    lineItems: estimate.line_items,
    observations,
    pointsByCategory: pointsByCategory(series),
    fromDate,
    toDate,
  });

  // Fold in the workspace-wide CER inventory so the model can reference what the
  // history does and does not yet support.
  const cerModels = fitAllCers(observations);

  // Nothing to compare against: do not spend a model call inventing findings.
  if (!hasRecommendationSignal(evidence)) {
    return NextResponse.json({
      headline: NO_SIGNAL_HEADLINE,
      recommendations: [],
      evidence,
      modelCount: cerModels.length,
    });
  }

  let parsed: { headline?: string; recommendations?: unknown[] };
  try {
    const { data } = await chatJson<typeof parsed>({
      model: await workspaceAiModel(supabase, auth.workspaceId, 'narration'),
      // Reasoning shares this budget on most providers; leave room for the answer.
      max_tokens: 16000,
      reasoning: { effort: 'medium', exclude: true },
      schema: RECOMMENDATIONS_SCHEMA,
      schemaName: 'recommendations',
      messages: [
        { role: 'system', content: [{ type: 'text', text: RECOMMENDATIONS_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }] },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `Review this estimate and return prioritized, grounded recommendations. Cite only numbers present in the packet.\n\nEVIDENCE PACKET:\n${JSON.stringify(evidence)}\n\nCOST MODELS AVAILABLE (CERs the history currently supports):\n${JSON.stringify(cerModels)}`,
            },
          ],
        },
      ],
    });
    parsed = data ?? {};
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'The analysis engine returned an unreadable result — please retry.' },
      { status: 502 }
    );
  }

  return NextResponse.json({
    headline: parsed.headline ?? '',
    recommendations: parsed.recommendations ?? [],
    evidence,
    modelCount: cerModels.length,
  });
}
