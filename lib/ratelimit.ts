import { NextResponse } from 'next/server';
import type { createServiceClient } from '@/lib/supabase/server';
import { evaluateRateLimit, GMAIL_SCAN_RULES, rateLimitMessage } from '@/lib/ratelimit-window.mjs';

// Per-user, per-route sliding-window rate limiting backed by the ai_rate_limits
// table. Each rule is (limit within windowSec); ALL rules must pass. Combine a
// short burst rule (debounce double-clicks) with a longer sustained rule (cap
// cost/abuse) — e.g. [{limit:1,windowSec:6},{limit:15,windowSec:3600}].
export interface RateRule { limit: number; windowSec: number; }

export interface RateLimitArgs {
  userId: string;
  workspaceId?: string | null;
  route: string;
  rules: RateRule[];
}

// Sensible presets. Heavy = Opus + full plan sets / multi-turn web search.
export const RATE_PRESETS = {
  // Estimator (Opus reads whole plan sets) and plan finder (up to 8 web-search turns).
  heavyAI: [{ limit: 1, windowSec: 8 }, { limit: 15, windowSec: 3600 }] as RateRule[],
  // Gmail scans re-read a 21-day window and pay to re-extract mail that was
  // not saved. Debounce a double-click and cap the hour. A scan that fails
  // before it lists mail or calls the model is refunded (releaseRateLimit),
  // so a bad OAuth config does not burn the only slot for the day.
  gmailScan: GMAIL_SCAN_RULES as unknown as RateRule[],
  // Cheaper single-shot generations.
  lightAI: [{ limit: 1, windowSec: 4 }, { limit: 40, windowSec: 3600 }] as RateRule[],
  // Outbound send: cheap, but debounce + a daily-ish cap.
  send: [{ limit: 1, windowSec: 3 }, { limit: 80, windowSec: 3600 }] as RateRule[],
};

export interface RateCharge {
  /** 429 when the caller is over a rule. Null when the request may proceed. */
  response: NextResponse | null;
  /** Row written for this acceptance. Null when refused, or when the insert failed. */
  chargeId: string | null;
}

/**
 * Returns a 429 when the caller is over any rule, otherwise records the
 * request and returns its row id. Fails OPEN: if the limiter itself errors —
 * e.g. the ai_rate_limits migration hasn't been applied yet — it allows the
 * request rather than breaking the endpoint.
 */
export async function chargeRateLimit(
  supabase: ReturnType<typeof createServiceClient>,
  { userId, workspaceId, route, rules }: RateLimitArgs,
): Promise<RateCharge> {
  const now = Date.now();
  const maxWindowSec = Math.max(...rules.map(r => r.windowSec));
  const sinceIso = new Date(now - maxWindowSec * 1000).toISOString();

  const { data, error } = await supabase
    .from('ai_rate_limits')
    .select('created_at')
    .eq('user_id', userId)
    .eq('route', route)
    .gte('created_at', sinceIso);

  if (error) {
    // Table missing or query failed — don't block the product on the limiter.
    console.error('[ratelimit] check failed (run the ai_rate_limits migration):', error.message);
    return { response: null, chargeId: null };
  }

  const times = (data ?? []).map(r => new Date(r.created_at as string).getTime());
  const decision = evaluateRateLimit(times, rules, now);
  if (decision) {
    return {
      response: NextResponse.json(
        { error: decision.message || rateLimitMessage(decision.retryAfterSec) },
        { status: 429, headers: { 'Retry-After': String(decision.retryAfterSec) } },
      ),
      chargeId: null,
    };
  }

  // Record this request (best-effort) and opportunistically prune old rows.
  const { data: inserted, error: insertError } = await supabase
    .from('ai_rate_limits')
    .insert({ user_id: userId, workspace_id: workspaceId ?? null, route })
    .select('id')
    .single();
  if (insertError) {
    console.error('[ratelimit] charge insert failed:', insertError.message);
  }
  if (times.length > rules.reduce((m, r) => Math.max(m, r.limit), 0) * 2) {
    await supabase.from('ai_rate_limits').delete().eq('user_id', userId).eq('route', route).lt('created_at', sinceIso);
  }
  return { response: null, chargeId: (inserted?.id as string | undefined) ?? null };
}

/** Same as chargeRateLimit, for callers that only need the 429 response. */
export async function enforceRateLimit(
  supabase: ReturnType<typeof createServiceClient>,
  args: RateLimitArgs,
): Promise<NextResponse | null> {
  const charged = await chargeRateLimit(supabase, args);
  return charged.response;
}

/**
 * Give back a charge that never reached billable work (token refresh failed,
 * Gmail could not be listed, OAuth client missing). Deleting a missing row is
 * fine. A scan that already called the model must not be released.
 */
export async function releaseRateLimit(
  supabase: ReturnType<typeof createServiceClient>,
  chargeId: string | null | undefined,
): Promise<void> {
  if (!chargeId) return;
  const { error } = await supabase.from('ai_rate_limits').delete().eq('id', chargeId);
  if (error) console.error('[ratelimit] release failed:', error.message);
}
