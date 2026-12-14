import { createServiceClient } from '@/lib/supabase/server';
import { TIER1_SOURCES, KNOWN_BLOCKED } from './sources';
import { scoreCandidate, dedupeKey, daysUntil } from './scope';
import type { Candidate, SourceResult } from './types';

export interface VacuumRunOptions {
  workspaceId: string;
  /** Parse and score, but write nothing. Use this to verify parsers after a portal changes. */
  dryRun?: boolean;
  /** Per-source timeout. */
  timeoutMs?: number;
  /** How many sources to fetch at once. */
  concurrency?: number;
  /** Hard ceiling for the whole sweep, so a serverless function never times out. */
  overallBudgetMs?: number;
}

export interface VacuumRunSummary {
  runId: string;
  dryRun: boolean;
  sourcesAttempted: number;
  sourcesSucceeded: number;
  rawRows: number;
  scoped: number;
  inserted: number;
  updated: number;
  urgent: number;
  blocked: { source: string; url: string; reason: string }[];
  perSource: { source: string; ok: boolean; rawCount: number; kept: number; reason?: string }[];
  top: { project_name: string; fit_score: number; bid_due_date: string | null; owner_name: string | null }[];
}

function runId(now: Date): string {
  const d = now.toISOString().slice(0, 10);
  const t = now.toISOString().slice(11, 19).replace(/:/g, '');
  return `vac-${d}-${t}`;
}

export async function runVacuum(opts: VacuumRunOptions): Promise<VacuumRunSummary> {
  const now = new Date();
  const id = runId(now);
  const timeoutMs = opts.timeoutMs ?? 20_000;

  // 40+ sources, some of which follow detail pages, against a 60s serverless
  // budget. Run a bounded pool rather than firing everything at once, and hold
  // a global deadline so a slow portal cannot starve the rest.
  const CONCURRENCY = opts.concurrency ?? 8;
  const deadline = Date.now() + (opts.overallBudgetMs ?? 50_000);

  const queue = [...TIER1_SOURCES];
  const results: SourceResult[] = [];

  async function worker() {
    for (;;) {
      const src = queue.shift();
      if (!src) return;
      if (Date.now() > deadline) {
        results.push({
          source: src.name, url: src.url, ok: false,
          reason: 'skipped — run budget exhausted before this source was reached',
          candidates: [],
        });
        continue;
      }
      const ac = new AbortController();
      const remaining = Math.max(2_000, Math.min(timeoutMs, deadline - Date.now()));
      const timer = setTimeout(() => ac.abort(), remaining);
      try {
        results.push(await src.run(ac.signal));
      } catch (e) {
        results.push({
          source: src.name, url: src.url, ok: false,
          reason: e instanceof Error ? e.message : 'unknown error',
          candidates: [],
        });
      } finally {
        clearTimeout(timer);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  // Score, drop what is not NGU's, and merge duplicates arriving from several sources.
  const byKey = new Map<string, { c: Candidate; row: Record<string, unknown> }>();
  const perSource: VacuumRunSummary['perSource'] = [];
  let rawRows = 0;

  for (const r of results) {
    rawRows += r.rawCount ?? 0;
    let kept = 0;

    for (const c of r.candidates) {
      const { families, trades, fit, urgent, drop } = scoreCandidate(c, now);
      if (drop) continue;

      // Skip anything whose bid date has already passed.
      const dd = daysUntil(c.bidDueDate, now);
      if (dd !== null && dd < 0) continue;

      const key = dedupeKey(c);
      const existing = byKey.get(key);
      if (existing) {
        // Same project from a second source: keep the more authoritative record,
        // but never lose a URL.
        const urls = new Set([
          ...((existing.row.source_urls as string[]) ?? []),
          c.primarySourceUrl,
        ]);
        existing.row.source_urls = Array.from(urls);
        continue;
      }
      kept++;

      byKey.set(key, {
        c,
        row: {
          workspace_id: opts.workspaceId,
          dedupe_key: key,
          solicitation_number: c.solicitationNumber ?? null,
          project_name: c.projectName.slice(0, 300),
          owner_name: c.ownerName ?? null,
          owner_type: c.ownerType ?? 'unknown',
          city: c.city ?? null,
          county: c.county ?? null,
          state: 'TX',
          scope_summary: c.scopeSummary ?? null,
          trades,
          scope_families: families,
          est_value: c.estValue ?? null,
          est_value_basis: c.estValue == null ? 'unknown' : 'stated',
          bid_due_date: c.bidDueDate ?? null,
          bid_due_time: c.bidDueTime ?? null,
          bid_date_source: c.sourceTier === 'aggregator' ? 'aggregator' : 'portal',
          prebid_at: c.prebidAt ?? null,
          prebid_mandatory: c.prebidMandatory ?? null,
          primary_source: c.primarySource,
          primary_source_url: c.primarySourceUrl,
          source_urls: [c.primarySourceUrl],
          source_tier: c.sourceTier,
          docs_url: c.docsUrl ?? null,
          docs_access: c.docsAccess ?? 'none_found',
          role: c.role ?? 'unknown',
          stage: c.stage ?? 'bidding',
          fit_score: fit.total,
          fit_breakdown: fit,
          urgent,
          confidence: c.confidence ?? 'medium',
          needs_verification: c.needsVerification ?? false,
          run_id: id,
          notes: c.notes ?? null,
          raw: c.raw ?? null,
        },
      });
    }

    perSource.push({
      source: r.source, ok: r.ok, rawCount: r.rawCount ?? 0, kept, reason: r.reason,
    });
  }

  const rowsToWrite = Array.from(byKey.values()).map((v) => v.row);
  const urgentCount = rowsToWrite.filter((r) => r.urgent === true).length;

  const blocked = [
    ...results.filter((r) => !r.ok).map((r) => ({
      source: r.source, url: r.url, reason: r.reason ?? 'unknown',
    })),
    ...KNOWN_BLOCKED,
  ];

  let inserted = 0;
  let updated = 0;

  if (!opts.dryRun && rowsToWrite.length) {
    const supabase = createServiceClient();

    // Which keys already exist? Needed only so the summary can distinguish
    // "new today" from "still open".
    const { data: existing } = await supabase
      .from('discovered_projects')
      .select('dedupe_key')
      .eq('workspace_id', opts.workspaceId)
      .in('dedupe_key', rowsToWrite.map((r) => r.dedupe_key as string));
    const known = new Set((existing ?? []).map((e) => e.dedupe_key as string));

    // first_seen_at is only set on insert; the DB default handles it, and the
    // upsert deliberately omits it so a re-run never rewrites discovery date.
    const { error } = await supabase
      .from('discovered_projects')
      .upsert(rowsToWrite, { onConflict: 'workspace_id,dedupe_key' });
    if (error) throw new Error(`upsert failed: ${error.message}`);

    inserted = rowsToWrite.filter((r) => !known.has(r.dedupe_key as string)).length;
    updated = rowsToWrite.length - inserted;

    // Expire anything whose bid date has passed and that nobody acted on.
    await supabase
      .from('discovered_projects')
      .update({ triage_status: 'expired' })
      .eq('workspace_id', opts.workspaceId)
      .in('triage_status', ['new', 'reviewed'])
      .lt('bid_due_date', now.toISOString().slice(0, 10));

    await supabase.from('vacuum_runs').insert({
      id,
      workspace_id: opts.workspaceId,
      started_at: now.toISOString(),
      finished_at: new Date().toISOString(),
      depth: 'standard',
      scope_filter: ['site work / civil', 'public works / heavy civil', 'demolition & clearing', 'asphalt repair & maintenance'],
      geo_filter: { tier_a: ['Bexar'], tier_b: ['Comal', 'Guadalupe', 'Wilson', 'Medina', 'Kendall', 'Atascosa', 'Bandera'], tier_c: ['Hays', 'Caldwell', 'Travis', 'Williamson', 'Bastrop'] },
      sources_attempted: results.length,
      sources_succeeded: results.filter((r) => r.ok).length,
      blocked_sources: blocked,
      new_count: inserted,
      updated_count: updated,
      urgent_count: urgentCount,
    });
  }

  const top = rowsToWrite
    .sort((a, b) => (b.fit_score as number) - (a.fit_score as number))
    .slice(0, 10)
    .map((r) => ({
      project_name: r.project_name as string,
      fit_score: r.fit_score as number,
      bid_due_date: (r.bid_due_date as string) ?? null,
      owner_name: (r.owner_name as string) ?? null,
    }));

  return {
    runId: id,
    dryRun: !!opts.dryRun,
    sourcesAttempted: results.length,
    sourcesSucceeded: results.filter((r) => r.ok).length,
    rawRows,
    scoped: rowsToWrite.length,
    inserted,
    updated,
    urgent: urgentCount,
    blocked,
    perSource,
    top,
  };
}
