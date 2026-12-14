import type { createServiceClient } from '@/lib/supabase/server';

type ServiceClient = ReturnType<typeof createServiceClient>;

/** Shape the pure cost modules (suggestUnitCost / detectEstimateVariance / CER) consume. */
export interface LoadedObservation {
  workspaceId: string;
  observationKind: string;
  trade: string;
  itemKey: string;
  unit: string;
  quantity: number;
  unitCost: number;
  observedOn: string;
  confidence: number;
}

/**
 * Load a workspace's cost evidence and map DB columns to the camelCase shape the
 * pure cost modules expect. Service-role read — caller MUST have already scoped
 * to the workspace via requireUser.
 */
export async function loadObservations(
  supabase: ServiceClient,
  workspaceId: string
): Promise<LoadedObservation[]> {
  const { data, error } = await supabase
    .from('cost_observations')
    .select('observation_kind,trade,item_key,unit,quantity,unit_cost,observed_on,confidence')
    .eq('workspace_id', workspaceId);
  if (error) throw new Error(error.message);

  return (data ?? []).map((row: any) => ({
    workspaceId,
    observationKind: row.observation_kind,
    trade: row.trade,
    itemKey: row.item_key,
    unit: row.unit,
    quantity: Number(row.quantity),
    unitCost: Number(row.unit_cost),
    observedOn: row.observed_on,
    confidence: Number(row.confidence),
  }));
}
