// ============================================================
// Project Vacuum — internal types
// ============================================================

export type ScopeFamily =
  | 'earthwork' | 'asphalt' | 'concrete' | 'drainage'
  | 'utilities' | 'demolition' | 'erosion' | 'site_misc';

export type OwnerType =
  | 'city' | 'county' | 'state' | 'federal' | 'school' | 'utility'
  | 'district' | 'transit' | 'authority' | 'private' | 'developer' | 'gc' | 'unknown';

export type Stage =
  | 'funding' | 'planning' | 'design' | 'pre_bid'
  | 'bidding' | 'awarded' | 'construction' | 'dead';

export type DocsAccess = 'open' | 'free_registration' | 'paid' | 'login_required' | 'none_found';
export type SourceTier =
  | 'owner_portal' | 'state_portal' | 'aggregator' | 'plan_room' | 'gc' | 'news'
  | 'social' | 'permit' | 'funding' | 'meeting' | 'entitlement' | 'award';

/** What a source adapter emits. Everything downstream is derived from this. */
export interface Candidate {
  /** Stable per-source id, e.g. the portal's own record id. Used to build dedupe_key. */
  sourceKey: string;
  solicitationNumber?: string | null;
  projectName: string;
  ownerName?: string | null;
  ownerType?: OwnerType;
  city?: string | null;
  county?: string | null;
  scopeSummary?: string | null;
  estValue?: number | null;
  bidDueDate?: string | null;   // YYYY-MM-DD
  bidDueTime?: string | null;
  prebidAt?: string | null;     // ISO
  prebidMandatory?: boolean | null;
  primarySource: string;
  primarySourceUrl: string;
  sourceTier: SourceTier;
  docsUrl?: string | null;
  docsAccess?: DocsAccess;
  role?: 'prime' | 'sub' | 'supplier' | 'teaming' | 'unknown';
  stage?: Stage;
  confidence?: 'high' | 'medium' | 'low';
  needsVerification?: boolean;
  notes?: string | null;
  raw?: unknown;
}

export interface SourceResult {
  source: string;
  url: string;
  ok: boolean;
  /** Why it failed — 403, robots, JS-only, login, timeout, parse. */
  reason?: string;
  candidates: Candidate[];
  /** Rows the page yielded before scope filtering — proves the parser still works. */
  rawCount?: number;
}

export interface SourceAdapter {
  name: string;
  url: string;
  tier: SourceTier;
  run(signal: AbortSignal): Promise<SourceResult>;
}
