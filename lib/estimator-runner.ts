import {
  loadPlanDocuments,
  buildTakeoff,
  buildScopeInstruction,
  ESTIMATOR_PROTOCOL_PROMPT,
  ESTIMATE_SCHEMA,
  type EstimateAI,
  type LoadedPlans,
  type TakeoffMeta,
} from '@/lib/estimator';
import { AiError, chatJson, type ChatContentPart } from '@/lib/ai/openrouter';
import { parseGeminiModel, parseNousModel } from '@/lib/ai/providers.mjs';
import { takeoffWithGemini } from '@/lib/ai/gemini-takeoff';
import {
  NOUS_TAKEOFF_MESSAGE,
  geminiPlanSetTooLargeMessage,
  withUploadHint,
} from '@/lib/ai/upload-hint.mjs';
import { computeEstimateTotals, reconcileLineItems } from '@/lib/estimate-math';
import { JobFailure, type ServiceClient } from '@/lib/jobs';
import { DEFAULT_TRADE_SCOPE, mergeTrades, normalizeTrades } from '@/lib/trades';
import { workspaceAiModel } from '@/lib/ai-model-settings';
import { normalizeTakeoffSource, resolveTakeoffModel } from '@/lib/ai-models';
import { assertEstimateStoragePaths } from '@/lib/estimate-upload-validation.mjs';
import { loadPlanBytes, type InlinedPlanFile, type InlinedPlans } from '@/lib/plan-inline';

/**
 * The estimator's model work, lifted out of the API routes so it can run
 * inside a background job instead of inside the request the browser is
 * waiting on. Everything here is service-role: every query is scoped by
 * workspaceId explicitly.
 */

export interface EstimateCreateInput {
  jobId: string;
  workspaceId: string;
  /** Files uploaded for this request. Only these are registered and cleaned up. */
  storagePaths: string[];
  fileNames: string[];
  /** Documents already on the bid, read by the takeoff and linked to the new estimate. */
  existingDocuments?: Array<{ path: string; name: string }>;
  bidId: string | null;
  name: string;
  trades?: unknown;
  model?: string;
}

export const LOCKED_MESSAGE =
  'This estimate is locked as the approved budget. Unlock it before re-analyzing.';

export interface EstimateReanalyzeInput {
  jobId: string;
  workspaceId: string;
  estimateId: string;
  storagePaths: string[];
  fileNames: string[];
  trades?: unknown;
  model?: string;
  expectedUpdatedAt: string;
}

function commitDocuments(paths: string[], names: string[], plans: LoadedPlans) {
  const sent = new Map(plans.files.map(file => [file.path, file]));
  return paths.map((storagePath, index) => {
    const name = names[index] || storagePath.split('/').pop() || 'plan';
    const file = sent.get(storagePath);
    return {
      storage_path: storagePath,
      name,
      mime_type: name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : null,
      file_size: file?.bytes ?? null,
      // Files go to the model as signed URLs now; there is no provider file id.
      ai_file_id: null,
    };
  });
}

/**
 * The takeoff model this workspace has chosen (Settings → AI Models), or the
 * shipped default. Read per run rather than captured at module load so a change
 * takes effect on the next estimate instead of the next deploy.
 */
async function estimatorModel(service: ServiceClient, workspaceId: string, acceptedModel?: string) {
  // The route resolved the model when it accepted the job; honour exactly that
  // so the cost warning the user saw matches the model that runs.
  if (acceptedModel) return acceptedModel;
  const { data, error } = await service
    .from('workspaces')
    .select('takeoff_source, ai_models')
    .eq('id', workspaceId)
    .maybeSingle();
  // Before the source migration, preserve the existing per-workspace picker.
  if (error) return workspaceAiModel(service, workspaceId, 'estimator');
  const model = resolveTakeoffModel(normalizeTakeoffSource(data?.takeoff_source), data?.ai_models);
  if (!model) throw new JobFailure('This workspace imports Claude Code subscription takeoffs instead of running a paid API takeoff.');
  return model;
}

async function workspaceDefaultTrades(service: ServiceClient, workspaceId: string) {
  const { data } = await service
    .from('workspaces')
    .select('default_trades')
    .eq('id', workspaceId)
    .maybeSingle();
  return normalizeTrades(data?.default_trades, DEFAULT_TRADE_SCOPE);
}

async function assertBidInWorkspace(
  service: ServiceClient,
  workspaceId: string,
  bidId: string | null,
): Promise<void> {
  if (!bidId) return;
  const { data, error } = await service
    .from('bids')
    .select('id')
    .eq('id', bidId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (error || !data) throw new JobFailure('Bid not found in this workspace');
}

function plansFromInline(loaded: InlinedPlans): LoadedPlans {
  return {
    parts: [],
    reviewed: loaded.reviewed,
    skipped: loaded.skipped,
    files: loaded.files.map(file => ({ path: file.path, bytes: file.bytes.byteLength })),
  };
}

/**
 * Plans for the model that was actually selected.
 * OpenRouter keeps the signed-URL path (the Worker does not hold the set).
 * Gemini inlines up to 6 MB. Nous cannot see drawings.
 */
async function loadPlansForModel(
  service: ServiceClient,
  model: string,
  storagePaths: string[],
  fileNames: string[],
  emptyLabel: string,
): Promise<{ plans: LoadedPlans; inline: InlinedPlanFile[] | null }> {
  if (parseNousModel(model)) throw new JobFailure(withUploadHint(NOUS_TAKEOFF_MESSAGE));
  if (parseGeminiModel(model)) {
    const loaded = await loadPlanBytes(service, storagePaths, fileNames);
    if (loaded.overBudget) throw new JobFailure(withUploadHint(geminiPlanSetTooLargeMessage(loaded.totalBytes)));
    if (loaded.files.length === 0) {
      throw new JobFailure(withUploadHint(
        `Could not read any of the ${emptyLabel}. Skipped: ${loaded.skipped.join('; ') || 'unknown'}`,
      ));
    }
    return { plans: plansFromInline(loaded), inline: loaded.files };
  }
  const plans = await loadPlanDocuments(service, storagePaths, fileNames);
  if (plans.parts.length === 0) {
    throw new JobFailure(
      `Could not read any of the ${emptyLabel}. Skipped: ${plans.skipped.join('; ') || 'unknown'}`,
    );
  }
  return { plans, inline: null };
}

/**
 * One takeoff call. On OpenRouter, plans go first and the run-varying
 * instructions last, so providers that cache a stable prefix can reuse the
 * sheets. Gemini receives the same protocol and instructions, with the plan
 * bytes inlined instead of signed URLs.
 */
async function runTakeoff(
  model: string,
  plans: LoadedPlans,
  instructions: string,
  inlineFiles: InlinedPlanFile[] | null = null,
): Promise<EstimateAI> {
  if (parseGeminiModel(model)) {
    if (!inlineFiles?.length) {
      throw new JobFailure(withUploadHint('Google Gemini was selected for AI Takeoff, but no plan files were available to inline.'));
    }
    try {
      return await takeoffWithGemini({
        model: parseGeminiModel(model)!.model,
        files: inlineFiles,
        protocol: ESTIMATOR_PROTOCOL_PROMPT,
        instructions,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Takeoff failed';
      throw new JobFailure(withUploadHint(message));
    }
  }
  const content: ChatContentPart[] = [...plans.parts, { type: 'text', text: instructions }];
  try {
    const { data } = await chatJson<EstimateAI>({
      model,
      // Reading a plan set and deriving quantities is exactly the work
      // reasoning is for, and a wrong quantity costs far more than the
      // reasoning tokens. Reasoning shares max_tokens on most providers
      // (Anthropic gets 80% of it at "high"), so the budget leaves ~12k tokens
      // for the JSON itself.
      max_tokens: 64000,
      reasoning: { effort: 'high', exclude: true },
      schema: ESTIMATE_SCHEMA,
      schemaName: 'estimate',
      messages: [
        { role: 'system', content: [{ type: 'text', text: ESTIMATOR_PROTOCOL_PROMPT, cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content },
      ],
    });
    return data ?? {};
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Takeoff failed';
    if (err instanceof AiError && err.status === 422) {
      throw new JobFailure(withUploadHint(
        `${message} Try again, or upload fewer documents at once (start with just the plan sheets).`,
      ));
    }
    throw new JobFailure(withUploadHint(message));
  }
}

export async function runEstimateCreate(
  service: ServiceClient,
  input: EstimateCreateInput,
): Promise<Record<string, unknown>> {
  const { workspaceId, storagePaths, fileNames, bidId } = input;
  const existing = input.existingDocuments ?? [];
  const planPaths = [...storagePaths, ...existing.map(doc => doc.path)];
  const planNames = [...fileNames, ...existing.map(doc => doc.name)];

  assertEstimateStoragePaths(workspaceId, bidId, storagePaths);
  if (existing.length) assertEstimateStoragePaths(workspaceId, bidId, planPaths);
  await assertBidInWorkspace(service, workspaceId, bidId);

  const { data: ws } = await service
    .from('workspaces')
    .select('default_markup_pct, default_margin_pct')
    .eq('id', workspaceId)
    .maybeSingle();
  const workspaceTrades = await workspaceDefaultTrades(service, workspaceId);
  const scopeTrades = normalizeTrades(input.trades, workspaceTrades);

  const model = await estimatorModel(service, workspaceId, input.model);
  // Load the actual drawings/specs so the model does a real takeoff instead
  // of guessing from filenames. Gemini inlines a small set; OpenRouter uses
  // signed URLs and never pulls the files into the Worker.
  const { plans, inline } = await loadPlansForModel(
    service,
    model,
    planPaths,
    planNames,
    'uploaded plan documents, so no estimate was generated',
  );

  // Pull bid context so the model knows the project scope and trades.
  let bidContext = '';
  if (bidId) {
    const { data: bid } = await service
      .from('bids')
      .select('project_name, address, city, state, scope, trades, notes')
      .eq('id', bidId)
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    if (bid) {
      bidContext = `Project: ${bid.project_name}
Location: ${[bid.address, bid.city, bid.state].filter(Boolean).join(', ') || 'Texas'}
Stated scope: ${bid.scope || 'see plans'}
Trades of interest: ${(bid.trades ?? []).join(', ') || 'site work / concrete / paving'}
GC notes: ${bid.notes || 'none'}`;
    }
  }

  const ai = await runTakeoff(
    model,
    plans,
    `${buildScopeInstruction(scopeTrades)}\n\nPrepare a detailed bid takeoff for the following project, covering that scope. Base every quantity on the attached documents.\n\n${bidContext || 'No bid record — rely entirely on the attached documents.'}`,
    inline,
  );

  // Enforce total = qty x unit_price and fold priced-but-unquantified scope in
  // as lump-sum allowances, so added-on trades cannot total to nothing.
  const { items: lineItems, adjustments } = reconcileLineItems(ai.line_items);

  // Apply the workspace's estimating defaults (markup + margin). The model may
  // propose a markup; otherwise fall back to the workspace default, then a constant.
  const wsMargin = Number(ws?.default_margin_pct ?? 8);
  const markup =
    typeof ai.markup_pct === 'number' ? ai.markup_pct : Number(ws?.default_markup_pct ?? 10);
  const totalAmount = computeEstimateTotals(lineItems, markup, wsMargin).grandTotal;

  const takeoff = buildTakeoff(ai, plans, new Date().toISOString(), null, adjustments);
  const result = {
    line_item_count: lineItems.length,
    total_amount: totalAmount,
    trades: scopeTrades,
    documents_reviewed: plans.reviewed,
    documents_skipped: plans.skipped,
  };
  const { data: committed, error: commitError } = await service.rpc('commit_estimate_create_job', {
    p_job_id: input.jobId,
    p_workspace_id: workspaceId,
    p_bid_id: bidId,
    p_estimate: {
      name: input.name,
      total_amount: totalAmount,
      markup_pct: markup,
      margin_pct: wsMargin,
      ai_summary: ai.ai_summary || null,
      line_items: lineItems,
    },
    p_trades: scopeTrades,
    p_takeoff: takeoff,
    p_documents: commitDocuments(storagePaths, fileNames, plans),
    p_result: result,
  });
  if (commitError || !committed) {
    throw new JobFailure(commitError?.message ?? 'Could not commit the estimate');
  }
  const created = committed as Record<string, unknown>;
  if (existing.length && typeof created.estimate_id === 'string') {
    await attachExistingDocuments(service, { workspaceId, bidId, estimateId: created.estimate_id, existing });
  }
  return created;
}

/**
 * Link the bid's existing files to the estimate that just used them, so the
 * estimate page lists its plans and a later re-run has them. The commit above
 * is already final, so a failure here is logged rather than failing the job.
 * Only unlinked rows are claimed; a file another estimate already owns is not
 * duplicated (the runner never inserts documents outside the commit RPC).
 */
async function attachExistingDocuments(
  service: ServiceClient,
  args: { workspaceId: string; bidId: string | null; estimateId: string; existing: Array<{ path: string; name: string }> },
): Promise<void> {
  const { workspaceId, bidId, estimateId, existing } = args;
  try {
    let query = service
      .from('documents')
      .select('id, name, type, storage_path, file_size, mime_type, estimate_id, uploaded_by')
      .eq('workspace_id', workspaceId)
      .in('storage_path', existing.map(doc => doc.path));
    query = bidId ? query.eq('bid_id', bidId) : query.is('bid_id', null);
    const { data: rows, error } = await query;
    if (error) throw new Error(error.message);

    const byPath = new Map<string, NonNullable<typeof rows>>();
    for (const row of rows ?? []) {
      const list = byPath.get(row.storage_path as string) ?? [];
      list.push(row);
      byPath.set(row.storage_path as string, list);
    }
    for (const doc of existing) {
      const group = byPath.get(doc.path) ?? [];
      if (!group.length || group.some(row => row.estimate_id === estimateId)) continue;
      const unlinked = group.find(row => !row.estimate_id);
      if (unlinked) {
        await service.from('documents').update({ estimate_id: estimateId })
          .eq('id', unlinked.id).eq('workspace_id', workspaceId).is('estimate_id', null);
        continue;
      }
      // Already linked to an earlier estimate: leave that link alone. The file
      // stays on the bid, and this estimate read it for the takeoff.
    }
  } catch (error) {
    console.error('[estimate-create] could not link existing documents:', error instanceof Error ? error.message : error);
  }
}

export async function runEstimateReanalyze(
  service: ServiceClient,
  input: EstimateReanalyzeInput,
): Promise<Record<string, unknown>> {
  const { workspaceId, estimateId } = input;

  const { data: existing, error: fetchErr } = await service
    .from('estimates')
    .select('*')
    .eq('id', estimateId)
    .eq('workspace_id', workspaceId)
    .single();

  if (fetchErr || !existing) throw new JobFailure('Estimate not found');
  if (existing.locked_at) throw new JobFailure(LOCKED_MESSAGE);

  // Freshly uploaded plans come in on the request. Re-running the takeoff
  // from the estimating window (e.g. after adding trades to the scope) sends
  // no files, so fall back to the documents already attached to the estimate.
  let paths = input.storagePaths.filter((p) => typeof p === 'string');
  let names = input.fileNames;
  const newUpload = paths.length > 0;

  if (!newUpload) {
    const { data: docs } = await service
      .from('documents')
      .select('storage_path, name')
      .eq('estimate_id', estimateId)
      .eq('workspace_id', workspaceId)
      .order('created_at', { ascending: true });
    paths = (docs ?? []).map((d) => d.storage_path).filter(Boolean);
    names = (docs ?? []).map((d) => d.name ?? '');
  }

  if (!paths.length) {
    throw new JobFailure('No plan documents are attached to this estimate — upload plans first.');
  }

  assertEstimateStoragePaths(workspaceId, existing.bid_id, paths);

  const model = await estimatorModel(service, workspaceId, input.model);
  const { plans, inline } = await loadPlansForModel(
    service,
    model,
    paths,
    names,
    newUpload ? 'newly uploaded plan documents' : "estimate's plan documents",
  );

  const existingItems = (existing.line_items ?? []) as Array<{
    trade: string;
    description: string;
    qty: number;
    unit: string;
    unit_price: number;
    total: number;
  }>;
  const existingList = existingItems.length
    ? existingItems.map((li) => `- ${li.trade}: ${li.description} (${li.qty} ${li.unit})`).join('\n')
    : '(none yet)';
  const existingSummary = existing.ai_summary
    ? `\n\nExisting scope summary: ${existing.ai_summary}`
    : '';

  // Re-analysis stays inside the scope the estimate was priced against, unless
  // the caller sends additional trades to fold in.
  const workspaceTrades = await workspaceDefaultTrades(service, workspaceId);
  const estimateTrades = normalizeTrades(existing.trades, workspaceTrades);
  const requested = normalizeTrades(input.trades);
  const scopeTrades = requested.length ? mergeTrades(estimateTrades, requested) : estimateTrades;

  const ai = await runTakeoff(
    model,
    plans,
    `${buildScopeInstruction(scopeTrades)}\n\n${
      newUpload
        ? 'Additional plan documents were uploaded for an existing estimate.'
        : 'An existing estimate is being re-run against its plan documents because the bid scope changed.'
    } Do a takeoff from the attached documents, covering the bid scope above, and return ONLY the NEW line items it adds — do not repeat scope already covered below.\n\nExisting line items:\n${existingList}${existingSummary}`,
    inline,
  );

  // Reconcile the whole merged set: the new scope gets its allowances counted,
  // and any stale zero-total rows already on the estimate are repaired too.
  const { items: mergedItems, adjustments } = reconcileLineItems([
    ...existingItems,
    ...(ai.line_items ?? []),
  ]);
  const markup = existing.markup_pct ?? ai.markup_pct ?? 10;
  const margin = Number(existing.margin_pct ?? 8);
  const totalAmount = computeEstimateTotals(mergedItems, markup, margin).grandTotal;
  const combinedSummary = [existing.ai_summary, ai.ai_summary].filter(Boolean).join(' | ');

  // Merge the new takeoff metadata with what was already recorded.
  const takeoff = buildTakeoff(
    ai,
    plans,
    new Date().toISOString(),
    existing.takeoff as Partial<TakeoffMeta> | null,
    adjustments,
  );

  const result = {
    estimate_id: estimateId,
    line_item_count: mergedItems.length,
    added_line_items: mergedItems.length - existingItems.length,
    total_amount: totalAmount,
    trades: scopeTrades,
    documents_reviewed: plans.reviewed,
    documents_skipped: plans.skipped,
  };
  const { data: committed, error: commitError } = await service.rpc('commit_estimate_reanalysis_job', {
    p_job_id: input.jobId,
    p_workspace_id: workspaceId,
    p_estimate_id: estimateId,
    p_expected_updated_at: input.expectedUpdatedAt,
    p_estimate: {
      name: existing.name,
      line_items: mergedItems,
      total_amount: totalAmount,
      markup_pct: markup,
      margin_pct: margin,
      ai_summary: combinedSummary,
    },
    p_trades: scopeTrades,
    p_takeoff: takeoff,
    p_documents: newUpload ? commitDocuments(paths, names, plans) : [],
    p_result: result,
  });
  if (commitError || !committed) {
    throw new JobFailure(commitError?.message ?? 'Could not commit the reanalysis');
  }

  return committed as Record<string, unknown>;
}
