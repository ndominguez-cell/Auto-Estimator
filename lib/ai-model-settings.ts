import type { ServiceClient } from '@/lib/jobs';
import { normalizeAiModels, resolveAiModel, type AiRole } from '@/lib/ai-models';

/**
 * Read a workspace's model choices with the service-role client.
 *
 * Best-effort in the same sense as workspaces.default_trades: if the column is
 * not there yet (migration not applied) the select errors, `data` comes back
 * null and every role falls back to its shipped default — the AI features keep
 * working, they just ignore the setting.
 */
export async function workspaceAiModels(
  service: ServiceClient,
  workspaceId: string,
): Promise<Record<AiRole, string>> {
  const { data } = await service
    .from('workspaces')
    .select('ai_models')
    .eq('id', workspaceId)
    .maybeSingle();
  return normalizeAiModels(data?.ai_models);
}

/** The model one feature should run on for this workspace. */
export async function workspaceAiModel(
  service: ServiceClient,
  workspaceId: string,
  role: AiRole,
): Promise<string> {
  const { data } = await service
    .from('workspaces')
    .select('ai_models')
    .eq('id', workspaceId)
    .maybeSingle();
  return resolveAiModel(data?.ai_models, role);
}
