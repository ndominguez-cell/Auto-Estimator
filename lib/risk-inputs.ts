import type { createServiceClient } from '@/lib/supabase/server';
import { loadObservations, type LoadedObservation } from '@/lib/cost-evidence';
import { loadSeries, pointsByCategory } from '@/lib/index-data';
import { ESTIMATE_CLASSES } from '@/lib/reserve.mjs';
import { buildScurve, SCURVE_SHAPES } from '@/lib/scurve.mjs';

type ServiceClient = ReturnType<typeof createServiceClient>;

export type ScurveShape = keyof typeof SCURVE_SHAPES;
export type EstimateClassKey = keyof typeof ESTIMATE_CLASSES;

/**
 * Validate an estimate-class query parameter against the known classes,
 * defaulting to Class 2 (a hard bid off substantially complete drawings, which
 * is what most of NGU's work is).
 */
export function estimateClassFromQuery(raw: string | null): EstimateClassKey {
  return raw && raw in ESTIMATE_CLASSES ? (raw as EstimateClassKey) : 'class2';
}

export interface EstimateRiskContext {
  estimate: any;
  bid: any;
  lineItems: any[];
  baseTotal: number;
  observations: LoadedObservation[];
  indexPointsByCategory: Record<string, Array<{ period: string; value: number }>>;
  scurve: any;
  bidDate: string | null;
  startDate: string | null;
}

/** Sum an estimate's line items the same way every other read path does. */
export function lineItemTotal(lineItems: any[]): number {
  return (Array.isArray(lineItems) ? lineItems : []).reduce(
    (sum, line) => sum + (Number(line?.total) || 0),
    0
  );
}

/**
 * Assemble everything the risk and valuation models need for one estimate.
 *
 * Callers MUST have already authorised via requireUser(); the workspace id is
 * applied to every query here, but this helper does not authenticate.
 */
export async function loadEstimateRiskContext(
  supabase: ServiceClient,
  workspaceId: string,
  estimateId: string,
  options: { shape?: ScurveShape; months?: number } = {}
): Promise<{ context: EstimateRiskContext } | { error: string; status: number }> {
  const { data: estimate, error } = await supabase
    .from('estimates')
    .select('id,name,created_at,line_items,total_amount,margin_pct,markup_pct,bid_id,bids(id,project_name,proposed_start_date,email_received,bid_due_date,our_bid_amount)')
    .eq('id', estimateId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();

  if (error) return { error: error.message, status: 500 };
  if (!estimate) return { error: 'Estimate not found', status: 404 };

  const bid = (estimate as any).bids ?? {};
  const lineItems = Array.isArray(estimate.line_items) ? (estimate.line_items as any[]) : [];
  const baseTotal = lineItemTotal(lineItems) || Number(estimate.total_amount) || 0;

  let observations: LoadedObservation[] = [];
  let indexPoints: Record<string, Array<{ period: string; value: number }>> = {};
  try {
    observations = await loadObservations(supabase, workspaceId);
    indexPoints = pointsByCategory(await loadSeries(supabase));
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Failed to load cost evidence', status: 500 };
  }

  const bidDate = (estimate.created_at as string) ?? bid.email_received ?? null;
  const startDate = bid.proposed_start_date ?? null;

  const shape: ScurveShape = options.shape && SCURVE_SHAPES[options.shape] ? options.shape : 'even';
  const months = Math.min(60, Math.max(1, Math.floor(options.months ?? 6)));
  const scurve = baseTotal > 0
    ? buildScurve({ total: baseTotal, start: startDate, durationMonths: months, shape })
    : { status: 'invalid', points: [] };

  return {
    context: {
      estimate,
      bid,
      lineItems,
      baseTotal,
      observations,
      indexPointsByCategory: indexPoints,
      scurve,
      bidDate,
      startDate,
    },
  };
}

export interface BidHistoryRecord {
  bidId: string;
  projectName: string | null;
  ourBid: number;
  awardedAmount: number | null;
  won: boolean;
  referenceBid: number | null;
  gcName: string | null;
  decidedAt: string | null;
  trades: string[] | null;
  lossReason: string | null;
}

/**
 * Load the workspace's decided bids for the competitive model.
 *
 * `referenceBid` is the cost basis the bid was priced off — the linked
 * estimate's line-item total. It is only available where a bid actually has an
 * estimate attached, and is left null otherwise. That distinction matters: a
 * record without it still informs the censored competitive fit (which needs
 * only our bid and the award) but cannot say anything about how PRICING
 * affected the outcome, so it is excluded from the empirical win curve.
 */
export async function loadBidHistory(
  supabase: ServiceClient,
  workspaceId: string
): Promise<BidHistoryRecord[]> {
  const { data: bids, error } = await supabase
    .from('bids')
    .select('id,project_name,status,our_bid_amount,awarded_amount,gc_name,decided_at,trades,loss_reason')
    .eq('workspace_id', workspaceId)
    .in('status', ['Won', 'Lost']);
  if (error) throw new Error(error.message);

  const ids = (bids ?? []).map((b: any) => b.id);
  const referenceByBid = new Map<string, number>();

  if (ids.length) {
    const { data: estimates, error: estError } = await supabase
      .from('estimates')
      .select('bid_id,line_items,total_amount,created_at')
      .eq('workspace_id', workspaceId)
      .in('bid_id', ids);
    if (estError) throw new Error(estError.message);

    // Where a bid has several estimates, take the most recent as the basis.
    const newest = new Map<string, any>();
    for (const est of estimates ?? []) {
      const key = est.bid_id as string;
      const current = newest.get(key);
      if (!current || String(est.created_at) > String(current.created_at)) newest.set(key, est);
    }
    for (const [bidId, est] of Array.from(newest.entries())) {
      const total = lineItemTotal(est.line_items) || Number(est.total_amount) || 0;
      if (total > 0) referenceByBid.set(bidId, total);
    }
  }

  const history: BidHistoryRecord[] = [];
  for (const bid of bids ?? []) {
    const ourBid = Number(bid.our_bid_amount);
    if (!Number.isFinite(ourBid) || ourBid <= 0) continue; // nothing to learn from
    const awarded = Number(bid.awarded_amount);
    history.push({
      bidId: bid.id as string,
      projectName: (bid.project_name as string) ?? null,
      ourBid,
      awardedAmount: Number.isFinite(awarded) && awarded > 0 ? awarded : null,
      won: bid.status === 'Won',
      referenceBid: referenceByBid.get(bid.id as string) ?? null,
      gcName: (bid.gc_name as string) ?? null,
      decidedAt: (bid.decided_at as string) ?? null,
      trades: (bid.trades as string[]) ?? null,
      lossReason: (bid.loss_reason as string) ?? null,
    });
  }
  return history;
}

/**
 * Default financial assumptions. A subcontractor's real cost of capital is
 * usually its line-of-credit rate; these are starting values the request can
 * override, not claims about NGU's actual capital structure.
 */
export const DEFAULT_FINANCE = Object.freeze({
  discountRate: 0.12,
  retainagePct: 0.1,
  paymentLagDays: 45,
  retentionReleaseDays: 180,
});

/** Read finance parameters from a query string, falling back to the defaults. */
export function financeFromQuery(url: URL) {
  const num = (key: string, fallback: number, lo: number, hi: number) => {
    const raw = url.searchParams.get(key);
    if (raw === null) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? Math.min(hi, Math.max(lo, parsed)) : fallback;
  };
  return {
    discountRate: num('discountRate', DEFAULT_FINANCE.discountRate, 0, 1),
    retainagePct: num('retainagePct', DEFAULT_FINANCE.retainagePct, 0, 0.5),
    paymentLagDays: Math.round(num('paymentLagDays', DEFAULT_FINANCE.paymentLagDays, 0, 365)),
    retentionReleaseDays: Math.round(num('retentionReleaseDays', DEFAULT_FINANCE.retentionReleaseDays, 0, 1095)),
  };
}
