// ============================================================
// Project Vacuum — scope classification, geography, fit scoring, dedupe
//
// This file is the filter. If it is wrong, the whole system is noise.
// ============================================================

import type { Candidate, ScopeFamily } from './types';

// ---------- scope keywords ----------

const FAMILY_KEYWORDS: Record<ScopeFamily, string[]> = {
  earthwork: ['excavation', 'embankment', 'mass grading', 'grading', 'site prep', 'site preparation',
    'cut and fill', 'subgrade', 'lime treat', 'cement treat', 'select fill', 'flexible base',
    'flex base', 'earthwork', 'proof roll', 'stabiliz'],
  asphalt: ['asphalt', 'hma', 'hot mix', 'overlay', 'mill and overlay', 'milling', 'planing',
    'seal coat', 'sealcoat', 'chip seal', 'micro-surfacing', 'microsurfacing', 'crack seal',
    'pothole', 'base repair', 'pavement preservation', 'street maintenance', 'street rehabilitation',
    'street rehab', 'resurfacing', 'pavement marking', 'striping', 'full-depth reclamation',
    'paving', 'pavement', 'roadway'],
  concrete: ['sidewalk', 'curb and gutter', 'curb ramp', 'ada ramp', 'driveway approach', 'apron',
    'valley gutter', 'headwall', 'flatwork', 'slab on grade', 'retaining wall', 'riprap',
    'concrete pav', 'concrete'],
  drainage: ['storm sewer', 'storm drain', 'rcp', 'box culvert', 'culvert', 'inlet', 'junction box',
    'detention', 'retention', 'water quality pond', 'channel', 'outfall', 'low water crossing',
    'drainage', 'stormwater', 'storm water'],
  utilities: ['water main', 'water line', 'waterline', 'sanitary sewer', 'wastewater', 'sewer main',
    'lateral', 'force main', 'lift station', 'service line', 'hydrant', 'jack and bore',
    'open cut', 'utility relocation', 'waterworks', 'potable', 'reclaimed water', 'utilities'],
  demolition: ['demolition', 'demo ', 'clearing and grubbing', 'clearing', 'tree removal',
    'pavement removal', 'structure removal', 'debris removal', 'abatement of pavement'],
  erosion: ['silt fence', 'sw3p', 'erosion control', 'inlet protection', 'rock check dam',
    'stabilized construction entrance', 'seeding', 'sodding', 'hydromulch', 'topsoil', 'revegetation'],
  site_misc: ['fencing', 'gates', 'bollard', 'guardrail', 'mobilization', 'traffic control',
    'barricade', 'signage', 'streetscape', 'site work', 'sitework', 'site improvements'],
};

/** Scopes NGU does not perform. A hit here without a site package is a reject. */
const REJECT_KEYWORDS = [
  'hvac', 'roofing', 'roof replacement', 'fire alarm', 'elevator', 'interior finish',
  'tenant improvement', 'janitorial', 'landscaping maintenance', 'mowing', 'security system',
  'software', 'insurance', 'staffing', 'audit', 'legal services', 'uniform', 'catering',
];

/** Professional-services solicitations are watch items, not bids. */
const DESIGN_KEYWORDS = [
  'engineering services', 'design services', 'architectural services', 'on-call engineering',
  'professional services', 'request for qualifications', 'rfq for', 'construction management',
  'program management', 'inspection services', 'surveying services', 'materials testing',
];

/** Supply-only, no installation. */
const SUPPLY_KEYWORDS = [
  'supply of', 'material supply', 'purchase of', 'bulk ', 'aggregate supply',
  'furnish only', 'delivery of',
];

/** Annual / term / task-order vehicles. Winning one buys a year of work. */
const TERM_KEYWORDS = [
  'annual contract', 'annual ', 'term contract', 'task order', 'toc', 'job order contract',
  'joc', 'idiq', 'indefinite delivery', 'unit price contract', 'on-call', 'as-needed',
  'master service agreement', 'rotation list', 'qualified vendor list', 'standby',
];

// ---------- geography ----------

// ---------- geography ----------
//
// NGU runs crews out of THREE bases: San Antonio, Austin, and the DFW
// metroplex. Geography is scored by distance from the nearest crew base, not
// by distance from San Antonio — a Dallas job is home work, not an expansion
// gamble, and it should not be ranked below a Bexar job of equal scope.

/** Counties containing a crew base. */
export const CREW_BASE = ['bexar', 'travis', 'dallas', 'tarrant'];

/** Metro counties of a crew base — same labor pool, same suppliers. */
export const METRO = ['comal', 'guadalupe', 'williamson', 'hays', 'collin', 'denton'];

/** Day-trip from a base. Real work, slightly more travel. */
export const RING = [
  // San Antonio / Austin ring
  'wilson', 'medina', 'kendall', 'atascosa', 'bandera', 'caldwell', 'bastrop',
  // DFW ring
  'rockwall', 'ellis', 'johnson', 'kaufman', 'parker', 'wise', 'hunt',
  'hood', 'somervell', 'navarro', 'erath', 'palo pinto', 'grayson',
];

export type GeoTier = 'BASE' | 'METRO' | 'RING';

export function geoTier(county?: string | null): GeoTier | null {
  if (!county) return null;
  const c = county.toLowerCase().replace(/\s+county$/, '').trim();
  if (CREW_BASE.includes(c)) return 'BASE';
  if (METRO.includes(c)) return 'METRO';
  if (RING.includes(c)) return 'RING';
  return null;
}

const GEO_POINTS: Record<GeoTier, number> = {
  BASE: 20, METRO: 18, RING: 14,
};

/** Which crew base covers a county — used for labelling and crew routing. */
export function crewBase(county?: string | null): 'San Antonio' | 'Austin' | 'DFW' | null {
  if (!county) return null;
  const c = county.toLowerCase().replace(/\s+county$/, '').trim();
  if (['bexar', 'comal', 'guadalupe', 'wilson', 'medina', 'kendall', 'atascosa', 'bandera'].includes(c)) return 'San Antonio';
  if (['travis', 'williamson', 'hays', 'caldwell', 'bastrop'].includes(c)) return 'Austin';
  if (['dallas', 'tarrant', 'collin', 'denton', 'rockwall', 'ellis', 'johnson', 'kaufman',
       'parker', 'wise', 'hunt', 'hood', 'somervell', 'navarro', 'erath', 'palo pinto', 'grayson'].includes(c)) return 'DFW';
  return null;
}

// ---------- classification ----------

export function classify(text: string): {
  families: ScopeFamily[];
  isDesign: boolean;
  isSupply: boolean;
  isReject: boolean;
  isTerm: boolean;
} {
  const t = ` ${text.toLowerCase()} `;
  const families = (Object.keys(FAMILY_KEYWORDS) as ScopeFamily[])
    .filter((f) => FAMILY_KEYWORDS[f].some((k) => t.includes(k)));
  return {
    families,
    isDesign: DESIGN_KEYWORDS.some((k) => t.includes(k)),
    isSupply: SUPPLY_KEYWORDS.some((k) => t.includes(k)),
    isReject: families.length === 0 && REJECT_KEYWORDS.some((k) => t.includes(k)),
    isTerm: TERM_KEYWORDS.some((k) => t.includes(k)),
  };
}

/** Map scope families onto the trade vocabulary already used by public.bids. */
const FAMILY_TO_TRADE: Record<ScopeFamily, string[]> = {
  earthwork: ['Earthwork', 'Grading'],
  asphalt: ['Asphalt/Paving'],
  concrete: ['Concrete'],
  drainage: ['Drainage'],
  utilities: ['Utilities'],
  demolition: ['Demolition'],
  erosion: ['Erosion Control'],
  site_misc: ['Site Work & Civil'],
};

export function tradesFor(families: ScopeFamily[]): string[] {
  const out = new Set<string>();
  families.forEach((f) => FAMILY_TO_TRADE[f].forEach((t) => out.add(t)));
  return Array.from(out);
}

// ---------- fit score ----------

export interface FitBreakdown {
  scope: number; geo: number; size: number; role: number;
  timing: number; docs: number; relationship: number;
  termBonus: number; total: number; reasons: string[];
}

export function daysUntil(date?: string | null, now = new Date()): number | null {
  if (!date) return null;
  const d = new Date(`${date}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  return Math.round((d.getTime() - new Date(now.toDateString()).getTime()) / 86_400_000);
}

export function scoreCandidate(c: Candidate, now = new Date()): {
  families: ScopeFamily[]; trades: string[]; fit: FitBreakdown; urgent: boolean; drop: boolean;
} {
  const text = [c.projectName, c.scopeSummary, c.solicitationNumber].filter(Boolean).join(' ');
  const cls = classify(text);
  const reasons: string[] = [];

  // Scope — 35
  // NGU is STRICTLY HORIZONTAL. Asphalt and concrete paving are the business;
  // everything else is site work that rides along with them.
  //
  //   PRIMARY   — what NGU sells. A job made of these is the target.
  //   SECONDARY — real self-perform scope, but on its own it is a smaller,
  //               lower-margin pursuit than a paving package.
  //
  // A job with NO primary family can still score, but it is capped below the
  // 60-point action line unless several secondary families stack up, so the
  // digest never leads with a pure dirt or pipe job over a paving contract.
  const PRIMARY: ScopeFamily[] = ['asphalt', 'concrete'];
  const SECONDARY: ScopeFamily[] = ['earthwork', 'drainage', 'utilities', 'demolition', 'erosion', 'site_misc'];
  const pri = cls.families.filter((f) => PRIMARY.includes(f)).length;
  const sec = cls.families.filter((f) => SECONDARY.includes(f)).length;

  let scope = 0;
  if (cls.isReject) scope = 0;
  else if (pri === 2) scope = 35;                       // asphalt + concrete
  else if (pri === 1 && sec >= 2) scope = 33;           // paving with real site work
  else if (pri === 1 && sec === 1) scope = 30;
  else if (pri === 1) scope = 26;                       // straight paving job
  else if (sec >= 3) scope = 20;                        // heavy site package, no paving
  else if (sec === 2) scope = 15;
  else if (sec === 1) scope = 10;                       // single secondary trade only
  if (pri === 0 && scope > 0) reasons.push('no paving scope — site work only');
  if (cls.isDesign && cls.families.length === 0) { scope = 0; reasons.push('professional services, not construction'); }
  if (cls.isSupply) { scope = Math.min(scope, 10); reasons.push('supply only'); }

  // Geography — 20
  const tier = geoTier(c.county);
  const geo = tier ? GEO_POINTS[tier] : 0;
  if (!tier) reasons.push('outside the county net');
  const base = crewBase(c.county);
  if (base) reasons.push(`${base} crew`);

  // Size — 15. Unknown scores 8: unknown is not bad news.
  const v = c.estValue ?? null;
  const size = v === null ? 8 : v >= 250_000 && v <= 8_000_000 ? 15 : v > 8_000_000 ? 10 : 6;

  // Role — 10
  const role = c.role === 'prime' ? 10 : c.role === 'sub' ? 5 : c.role === 'supplier' ? 2 : 7;

  // Timing — 10
  const dd = daysUntil(c.bidDueDate, now);
  const timing = dd === null ? 5 : dd >= 21 ? 10 : dd >= 10 ? 7 : dd >= 3 ? 4 : dd >= 0 ? 1 : 0;
  if (dd !== null && dd < 0) reasons.push('bid date has passed');

  // Docs — 5
  const docs = c.docsAccess === 'open' ? 5 : c.docsAccess === 'free_registration' ? 3
    : c.docsAccess === 'paid' || c.docsAccess === 'login_required' ? 1 : 0;

  const relationship = 0; // reserved: raise when the owner appears in bids/companies history
  const termBonus = cls.isTerm && scope > 0 ? 10 : 0;
  if (termBonus) reasons.push('annual/term/task-order vehicle');

  let total = Math.max(0, Math.min(100,
    scope + geo + size + role + timing + docs + relationship + termBonus));

  // Calibration guard. The non-scope components (geography, role, timing, open
  // docs) sum to ~53 on their own, so without this a single-trade job in Bexar
  // clears the 60-point action line on location alone. A job carrying only one
  // secondary trade and no paving stays visible but never leads the digest.
  if (scope <= 10) total = Math.min(total, 59);

  const urgent =
    (dd !== null && dd >= 0 && dd <= 5 && total >= 60) ||
    (total >= 85 && dd !== null && dd <= 14) ||
    (c.prebidMandatory === true && dd !== null && dd <= 5);

  // Drop what is clearly not ours: no scope match, or outside the county net.
  // Geography is a hard gate — a perfect paving job in Houston is still a job
  // NGU cannot staff, and letting it through on scope alone floods the digest.
  const drop = scope === 0 || geo === 0;

  return {
    families: cls.families,
    trades: tradesFor(cls.families),
    fit: { scope, geo, size, role, timing, docs, relationship, termBonus, total, reasons },
    urgent,
    drop,
  };
}

// ---------- dedupe ----------

const ABBREV: [RegExp, string][] = [
  [/\bst\b/g, 'street'], [/\brd\b/g, 'road'], [/\bave\b/g, 'avenue'], [/\bdr\b/g, 'drive'],
  [/\bblvd\b/g, 'boulevard'], [/\bwwtp\b/g, 'wastewater treatment plant'],
  [/\bwtp\b/g, 'water treatment plant'], [/\bls\b/g, 'lift station'],
  [/\bph\b/g, 'phase'], [/\bpkg\b/g, 'package'], [/\btoc\b/g, 'task order contract'],
];
const GENERIC = new Set(['project', 'improvements', 'improvement', 'construction', 'contract',
  'city', 'of', 'county', 'package', 'phase', 'no', 'number', 'bid', 'ifb', 'rfp', 'rfcsp',
  'rfq', 'the', 'and', 'for', 'to', 'a', 'an']);

export function normalizeName(name: string): string {
  let s = name.toLowerCase().replace(/[^a-z0-9\s]/g, ' ');
  ABBREV.forEach(([re, full]) => { s = s.replace(re, full); });
  return s.split(/\s+/).filter((w) => w && !GENERIC.has(w)).sort().join(' ');
}

export function dedupeKey(c: Candidate): string {
  const owner = (c.ownerName ?? c.primarySource).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
  if (c.solicitationNumber) {
    return `${owner}|${c.solicitationNumber.toLowerCase().replace(/[^a-z0-9]+/g, '')}`;
  }
  return `${owner}|${normalizeName(c.projectName).replace(/\s+/g, '-').slice(0, 80)}`;
}

/** Token-set similarity, for merging rows that arrived from different sources. */
export function similarity(a: string, b: string): number {
  const A = new Set(normalizeName(a).split(' ').filter(Boolean));
  const B = new Set(normalizeName(b).split(' ').filter(Boolean));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  A.forEach((t) => { if (B.has(t)) inter++; });
  return inter / Math.max(A.size, B.size);
}
