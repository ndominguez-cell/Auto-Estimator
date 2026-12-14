// Shared trade / scope catalog for estimating.
//
// Estimating is no longer hard-locked to the trades NGU self-performs. A
// workspace picks its "main" trades in Settings → Estimating (stored on
// workspaces.default_trades) and every estimate starts from that default, but
// any single estimate can add scope on top of it (stored on estimates.trades)
// so a full-project estimate can be built when a GC asks for one.

export interface TradeGroup {
  group: string;
  trades: string[];
}

export const TRADE_GROUPS: TradeGroup[] = [
  {
    group: 'Site Work & Civil',
    trades: [
      'Concrete',
      'Earthwork',
      'Asphalt/Paving',
      'Drainage',
      'Utilities',
      'Sitework',
      'Striping',
      'Demolition',
      'Erosion Control',
      'Retaining Walls',
      'Fencing & Gates',
      'Landscaping & Irrigation',
      'Surveying & Layout',
    ],
  },
  {
    group: 'Structure & Shell',
    trades: [
      'Masonry',
      'Structural Steel',
      'Precast Concrete',
      'Wood Framing',
      'Metal Framing',
      'Roofing',
      'Waterproofing & Insulation',
      'Doors, Frames & Hardware',
      'Glass & Glazing',
      'Exterior Finishes',
    ],
  },
  {
    group: 'Interiors & Finishes',
    trades: [
      'Drywall & Plaster',
      'Acoustical Ceilings',
      'Flooring',
      'Painting & Coatings',
      'Millwork & Casework',
      'Specialties',
      'Equipment & Appliances',
      'Furnishings',
    ],
  },
  {
    group: 'MEP & Systems',
    trades: [
      'Plumbing',
      'HVAC / Mechanical',
      'Electrical',
      'Fire Protection',
      'Fire Alarm',
      'Low Voltage & Data',
      'Elevators & Conveying',
    ],
  },
  {
    group: 'Project-Wide',
    trades: [
      'General Conditions',
      'Mobilization',
      'Permits & Fees',
      'Testing & Inspection',
      'Bonds & Insurance',
      'Contingency',
      'Other',
    ],
  },
];

export const ALL_TRADES: string[] = TRADE_GROUPS.flatMap(g => g.trades);

/**
 * The trades NGU self-performs — the out-of-the-box default for a workspace and
 * the fallback whenever no scope has been chosen yet.
 */
export const DEFAULT_TRADE_SCOPE: string[] = [
  'Concrete',
  'Earthwork',
  'Asphalt/Paving',
  'Drainage',
  'Utilities',
  'Masonry',
  'Structural Steel',
  'Striping',
  'Sitework',
];

/** Everything, for the "estimate the whole project" one-click preset. */
export const FULL_PROJECT_SCOPE: string[] = ALL_TRADES.filter(t => t !== 'Other');

// Extra wording handed to the estimator so a trade name carries the same
// meaning it did when the trade list was a hardcoded prompt string.
const TRADE_DETAIL: Record<string, string> = {
  Concrete: 'flatwork, foundations, walls, curbs & gutters',
  Earthwork: 'grading, excavation, fill, haul-off',
  Utilities: 'water, sewer, storm',
  Drainage: 'storm drainage, inlets, culverts',
  Sitework: 'general site improvements',
  'General Conditions': 'supervision, temp facilities, cleanup',
};

export const MAX_TRADES = 60;
const MAX_TRADE_LENGTH = 60;

/**
 * Coerce untrusted input (request body, jsonb column) into a clean trade list:
 * strings only, trimmed, length-capped, de-duplicated case-insensitively.
 * Returns `fallback` when nothing usable is left.
 */
export function normalizeTrades(value: unknown, fallback: string[] = []): string[] {
  if (!Array.isArray(value)) return [...fallback];

  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const trade = raw.trim().replace(/\s+/g, ' ').slice(0, MAX_TRADE_LENGTH);
    if (!trade) continue;
    const key = trade.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trade);
    if (out.length >= MAX_TRADES) break;
  }

  return out.length ? out : [...fallback];
}

/** Union of two trade lists, preserving order and ignoring case-only differences. */
export function mergeTrades(...lists: (string[] | null | undefined)[]): string[] {
  return normalizeTrades(lists.flatMap(l => l ?? []));
}

export function describeTrade(trade: string): string {
  const detail = TRADE_DETAIL[trade];
  return detail ? `${trade} (${detail})` : trade;
}

/** Bulleted scope block for the estimator system prompt. */
export function tradeScopeList(trades: string[]): string {
  const scope = trades.length ? trades : DEFAULT_TRADE_SCOPE;
  return scope.map(t => `- ${describeTrade(t)}`).join('\n');
}
