import type { Candidate, SourceAdapter, SourceResult, OwnerType } from '../types';
import { stripTags, parseDate, parseTime, absolute, fetchText } from '../html';

/**
 * CivicPlus / CivicEngage — the widest net available.
 *
 * Verified against live sites 2026-08-08:
 *
 *  1. Use PLAIN /Bids.aspx. The pattern from source research —
 *     ?CatID=showStatus&txtSort=Category&showAllBids=on&Status=open — is a
 *     trap: showAllBids=on wins, Status=open is ignored, and Boerne returned
 *     135 bids going back to 2011. Plain /Bids.aspx correctly shows only
 *     current postings.
 *
 *  2. There is NO bids RSS feed. Probed ModID 12–140 on Bexar: agendas 65,
 *     calendar 58, alerts 63, jobs 66, pages 76, facilities 79 — no bids.
 *     Manor exposes no feeds at all.
 *
 *  3. Listings are repeated blocks, not table rows:
 *       <span><a href="bids.aspx?bidID=NN">TITLE</a></span>
 *       <span><strong>Bid No.</strong> 01-1121</span>
 *       <span>DESCRIPTION [Read on: TITLE]</span>
 *     The closing date is NOT reliably in the block, so we follow bidID to the
 *     detail page for it.
 *
 *  4. Why this adapter is worth the detail fetches: many cities whose real
 *     procurement lives behind a login (Bonfire, Ionwave, BidNet, Public
 *     Purchase) STILL mirror title, bid number and close date in public
 *     CivicPlus HTML. We get the signal even where we cannot get the docs.
 */

interface CpSite {
  host: string; owner: string; ownerType: OwnerType; county: string; city?: string;
  /** Where the documents actually live, when the CivicPlus page is only a mirror. */
  docsNote?: string;
  docsAccess?: 'open' | 'login_required';
}

const SITES: CpSite[] = [
  // ---- San Antonio–Austin corridor ----
  { host: 'www.bexar.org', owner: 'Bexar County', ownerType: 'county', county: 'Bexar' },
  { host: 'www.ci.boerne.tx.us', owner: 'City of Boerne', ownerType: 'city', county: 'Kendall', city: 'Boerne' },
  { host: 'bulverdetx.gov', owner: 'City of Bulverde', ownerType: 'city', county: 'Comal', city: 'Bulverde', docsNote: 'Documents on CivCast', docsAccess: 'login_required' },
  { host: 'www.schertz.com', owner: 'City of Schertz', ownerType: 'city', county: 'Guadalupe', city: 'Schertz' },
  { host: 'www.manortx.gov', owner: 'City of Manor', ownerType: 'city', county: 'Travis', city: 'Manor' },
  { host: 'www.pflugervilletx.gov', owner: 'City of Pflugerville', ownerType: 'city', county: 'Travis', city: 'Pflugerville' },
  { host: 'www.lakeway-tx.gov', owner: 'City of Lakeway', ownerType: 'city', county: 'Travis', city: 'Lakeway' },
  { host: 'www.comalcounty.gov', owner: 'Comal County', ownerType: 'county', county: 'Comal' },
  { host: 'www.sanmarcostx.gov', owner: 'City of San Marcos', ownerType: 'city', county: 'Hays', city: 'San Marcos' },
  { host: 'www.hondo-tx.org', owner: 'City of Hondo', ownerType: 'city', county: 'Medina', city: 'Hondo' },
  { host: 'www.fairoaksranchtx.org', owner: 'City of Fair Oaks Ranch', ownerType: 'city', county: 'Bexar', city: 'Fair Oaks Ranch' },
  { host: 'www.olmospark.org', owner: 'City of Olmos Park', ownerType: 'city', county: 'Bexar', city: 'Olmos Park' },
  { host: 'ci.selma.tx.us', owner: 'City of Selma', ownerType: 'city', county: 'Bexar', city: 'Selma' },
  { host: 'www.universalcitytexas.gov', owner: 'City of Universal City', ownerType: 'city', county: 'Bexar', city: 'Universal City' },
  { host: 'cityofcastlehills.com', owner: 'City of Castle Hills', ownerType: 'city', county: 'Bexar', city: 'Castle Hills' },
  { host: 'lytletx.org', owner: 'City of Lytle', ownerType: 'city', county: 'Atascosa', city: 'Lytle' },
  { host: 'www.ci.garden-ridge.tx.us', owner: 'City of Garden Ridge', ownerType: 'city', county: 'Comal', city: 'Garden Ridge' },
  { host: 'westlakehills.org', owner: 'City of West Lake Hills', ownerType: 'city', county: 'Travis', city: 'West Lake Hills' },

  // ---- DFW (added 2026-08-09). Several are mirrors over login-walled
  // platforms — we still get title, bid number and close date. ----
  { host: 'www.friscotexas.gov', owner: 'City of Frisco', ownerType: 'city', county: 'Collin', city: 'Frisco', docsNote: 'Documents on Bonfire', docsAccess: 'login_required' },
  { host: 'www.cityofmesquite.com', owner: 'City of Mesquite', ownerType: 'city', county: 'Dallas', city: 'Mesquite', docsNote: 'Documents on BidNet', docsAccess: 'login_required' },
  { host: 'www.garlandtx.gov', owner: 'City of Garland', ownerType: 'city', county: 'Dallas', city: 'Garland', docsNote: 'Documents on Ionwave', docsAccess: 'login_required' },
  { host: 'www.mansfieldtexas.gov', owner: 'City of Mansfield', ownerType: 'city', county: 'Tarrant', city: 'Mansfield', docsNote: 'Documents on Public Purchase' },
  { host: 'www.rowletttx.gov', owner: 'City of Rowlett', ownerType: 'city', county: 'Dallas', city: 'Rowlett' },
  { host: 'www.flowermound.gov', owner: 'Town of Flower Mound', ownerType: 'city', county: 'Denton', city: 'Flower Mound' },
  { host: 'www.burlesontx.com', owner: 'City of Burleson', ownerType: 'city', county: 'Johnson', city: 'Burleson' },
  { host: 'www.littleelm.gov', owner: 'Town of Little Elm', ownerType: 'city', county: 'Denton', city: 'Little Elm' },
  { host: 'www.prospertx.gov', owner: 'Town of Prosper', ownerType: 'city', county: 'Collin', city: 'Prosper' },
  { host: 'www.annatexas.gov', owner: 'City of Anna', ownerType: 'city', county: 'Collin', city: 'Anna' },
  { host: 'www.cityofmelissa.com', owner: 'City of Melissa', ownerType: 'city', county: 'Collin', city: 'Melissa' },
  { host: 'www.midlothian.tx.us', owner: 'City of Midlothian', ownerType: 'city', county: 'Ellis', city: 'Midlothian' },
  { host: 'www.parkercountytx.gov', owner: 'Parker County', ownerType: 'county', county: 'Parker' },
  { host: 'www.co.wise.tx.us', owner: 'Wise County', ownerType: 'county', county: 'Wise' },
  { host: 'www.rockwallcountytexas.com', owner: 'Rockwall County', ownerType: 'county', county: 'Rockwall' },
  { host: 'www.elliscountytx.gov', owner: 'Ellis County', ownerType: 'county', county: 'Ellis' },
  { host: 'weatherfordtx.gov', owner: 'City of Weatherford', ownerType: 'city', county: 'Parker', city: 'Weatherford' },
  { host: 'www.cedarhilltx.com', owner: 'City of Cedar Hill', ownerType: 'city', county: 'Dallas', city: 'Cedar Hill' },
];

/** Pull the closing date off a bid detail page. Labels vary by install. */
function closingFromDetail(html: string): { date: string | null; time: string | null; label: string | null } {
  const text = stripTags(html);
  const patterns = [
    /Bid\s*Closes?\s*[:\-]?\s*([^|]{0,60})/i,
    /Clos(?:ing|es)\s*Date\s*[:\-]?\s*([^|]{0,60})/i,
    /Due\s*Date\s*[:\-]?\s*([^|]{0,60})/i,
    /Bids?\s*Due\s*[:\-]?\s*([^|]{0,60})/i,
    /Submittal\s*Deadline\s*[:\-]?\s*([^|]{0,60})/i,
    /Deadline\s*[:\-]?\s*([^|]{0,60})/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (!m) continue;
    const d = parseDate(m[1]);
    if (d) return { date: d, time: parseTime(m[1]), label: m[0].slice(0, 60) };
  }
  return { date: null, time: null, label: null };
}

function makeAdapter(site: CpSite): SourceAdapter {
  const listUrl = `https://${site.host}/Bids.aspx`;
  const name = `${site.owner} (CivicPlus)`;

  return {
    name,
    url: listUrl,
    tier: 'owner_portal',
    async run(signal): Promise<SourceResult> {
      try {
        const html = await fetchText(listUrl, signal);

        if (/no\s+(open|current|active)\s+bid/i.test(stripTags(html))) {
          return { source: name, url: listUrl, ok: true, candidates: [], rawCount: 0 };
        }

        // One entry per distinct bidID.
        const seen = new Map<string, { title: string; block: string }>();
        const anchorMatches = Array.from(html.matchAll(/<a[^>]+href\s*=\s*["'][^"']*bids?\.aspx\?bidID=(\d+)[^"']*["'][^>]*>([\s\S]{0,300}?)<\/a>/gi));
        for (const m of anchorMatches) {
          const [, id, inner] = m;
          const title = stripTags(inner).replace(/^Read\s*on\s*:?\s*/i, '').trim();
          if (!title || /^read\s*on/i.test(title)) continue;
          const prev = seen.get(id);
          if (!prev || title.length > prev.title.length) {
            const at = html.indexOf(m[0]);
            seen.set(id, { title, block: stripTags(html.slice(at, at + 1400)) });
          }
        }

        const rawCount = seen.size;
        const entries = Array.from(seen.entries());

        // Cap detail fetches so one busy city cannot stall the whole sweep.
        const MAX_DETAIL = 25;
        const candidates: Candidate[] = [];

        for (const [id, { title, block }] of entries.slice(0, MAX_DETAIL)) {
          const detailUrl = absolute(listUrl, `bids.aspx?bidID=${id}`);
          let due: string | null = null;
          let dueTime: string | null = null;
          let dateSource: 'portal' | 'unknown' = 'unknown';
          let scope = block.slice(0, 600);

          try {
            const detail = await fetchText(detailUrl, signal);
            const c = closingFromDetail(detail);
            if (c.date) { due = c.date; dueTime = c.time; dateSource = 'portal'; }
            scope = stripTags(detail).slice(0, 900) || scope;
          } catch {
            // Detail unreachable — keep the listing, flag it for verification
            // rather than dropping a real solicitation on a fetch hiccup.
          }

          const solicitation = block.match(/Bid\s*No\.?\s*([\w\-\/]+)/i)?.[1] ?? null;

          candidates.push({
            sourceKey: `${site.host}|${id}`,
            solicitationNumber: solicitation,
            projectName: title.slice(0, 200),
            ownerName: site.owner,
            ownerType: site.ownerType,
            city: site.city ?? null,
            county: site.county,
            scopeSummary: scope,
            bidDueDate: due,
            bidDueTime: dueTime,
            primarySource: name,
            primarySourceUrl: detailUrl,
            sourceTier: 'owner_portal',
            docsUrl: detailUrl,
            docsAccess: site.docsAccess ?? 'open',
            role: 'prime',
            stage: 'bidding',
            confidence: due ? 'high' : 'medium',
            needsVerification: !due,
            notes: [
              site.docsNote,
              due ? null : 'No closing date found on the detail page — confirm with the owner.',
            ].filter(Boolean).join(' ') || null,
            raw: { bidID: id, dateSource },
          });
        }

        return {
          source: name, url: listUrl, ok: true, candidates, rawCount,
          reason: entries.length > MAX_DETAIL
            ? `capped at ${MAX_DETAIL} of ${entries.length} listings this run`
            : undefined,
        };
      } catch (e) {
        return {
          source: name, url: listUrl, ok: false,
          reason: e instanceof Error ? e.message : 'unknown error',
          candidates: [],
        };
      }
    },
  };
}

export const civicPlusAdapters: SourceAdapter[] = SITES.map(makeAdapter);
export const CIVICPLUS_SITE_COUNT = SITES.length;
