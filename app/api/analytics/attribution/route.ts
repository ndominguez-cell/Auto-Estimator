import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { attributeDrivers } from '@/lib/mle.mjs';
import { loadBidHistory } from '@/lib/risk-inputs';
import { createServiceClient } from '@/lib/supabase/server';

/**
 * Maximum-likelihood root-cause attribution across the workspace's history.
 *
 * Two questions are answered from two different response variables:
 *
 *  1. PRICING GAP — on bids we lost with a known award, how far off were we,
 *     and what predicts that gap? Response: ln(our bid / awarded amount).
 *     A positive coefficient means that driver makes us bid high.
 *
 *  2. OUTCOME — across all decided bids, what distinguishes the ones we won?
 *     Response: won as 0/1. A linear-probability fit is used rather than
 *     logistic because the same likelihood-ratio machinery then applies
 *     directly; with the sample sizes here the difference in which drivers
 *     are flagged is immaterial, and the limitation is stated in the output.
 *
 * Every finding carries a likelihood-ratio chi-square p-value, AIC/BIC for the
 * model it came from, and an order-free Shapley share of the explained
 * variance. Drivers that fail significance are returned too — knowing that the
 * GC does NOT predict your losses is as useful as knowing that it does.
 *
 * Read-only.
 */
export async function GET(req: Request) {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const url = new URL(req.url);
  const alpha = Number(url.searchParams.get('alpha')) || 0.05;

  const supabase = createServiceClient();
  let history;
  try {
    history = await loadBidHistory(supabase, auth.workspaceId!);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Failed to load bid history' }, { status: 500 });
  }

  const season = (iso: string | null) => {
    if (!iso) return 'Unknown';
    const month = new Date(iso).getUTCMonth();
    if (Number.isNaN(month)) return 'Unknown';
    // South-Central Texas seasons as they affect site work, not the calendar.
    if (month >= 2 && month <= 4) return 'Spring';
    if (month >= 5 && month <= 7) return 'Summer';
    if (month >= 8 && month <= 10) return 'Fall';
    return 'Winter';
  };

  const sizeBand = (amount: number) => {
    if (amount < 250_000) return 'Under 250k';
    if (amount < 750_000) return '250k-750k';
    if (amount < 2_000_000) return '750k-2M';
    return 'Over 2M';
  };

  const rows = history.map((h) => ({
    gc: h.gcName ?? 'Unknown',
    primaryTrade: h.trades?.[0] ?? 'Unknown',
    season: season(h.decidedAt),
    sizeBand: sizeBand(h.ourBid),
    logBidSize: Math.log(Math.max(1, h.ourBid)),
    won: h.won ? 1 : 0,
    // Only defined where we lost AND learned the award.
    logPricingGap:
      !h.won && h.awardedAmount && h.awardedAmount > 0 ? Math.log(h.ourBid / h.awardedAmount) : null,
  }));

  const drivers = ['gc', 'primaryTrade', 'season', 'sizeBand', 'logBidSize'];

  const pricingGap = attributeDrivers(
    rows.filter((r) => r.logPricingGap !== null),
    { response: 'logPricingGap', drivers, alpha, label: 'How far off our price was on losses' }
  );

  const outcome = attributeDrivers(rows, {
    response: 'won',
    drivers,
    alpha,
    label: 'What separates the bids we win',
  });

  return NextResponse.json({
    status: 'ok',
    sampleSizes: {
      decidedBids: history.length,
      wins: history.filter((h) => h.won).length,
      losses: history.filter((h) => !h.won).length,
      lossesWithKnownAward: rows.filter((r) => r.logPricingGap !== null).length,
      bidsLinkedToEstimates: history.filter((h) => h.referenceBid !== null).length,
    },
    models: {
      pricingGap,
      outcome: {
        ...outcome,
        note:
          'Fitted as a linear probability model so the likelihood-ratio tests are directly comparable ' +
          'with the pricing-gap model. Predicted probabilities are not constrained to [0,1]; read the ' +
          'driver ranking and significance, not the fitted values.',
      },
    },
    guidance:
      history.length < 12
        ? 'Not enough decided bids yet for attribution. Record win/loss outcomes and the awarded amount on lost bids — the awarded amount is the single most valuable field for this analysis.'
        : rows.filter((r) => r.logPricingGap !== null).length < 12
          ? 'Most losses have no awarded amount recorded, so the pricing-gap model has little to work with. Capturing the winning number on losses sharpens this quickly.'
          : null,
  });
}
