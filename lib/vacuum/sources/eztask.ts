import type { Candidate, SourceAdapter, SourceResult, OwnerType } from '../types';
import { stripTags, parseDate, parseTime, absolute, fetchText } from '../html';

/**
 * ezTask Titanium counties — Wilson, Medina, Bastrop, Caldwell, Lockhart.
 *
 * Flat HTML with open PDF document trees: no login, no JS, no robots block,
 * and the purest site-work content in the corridor (county road construction,
 * paving, hauling, flexible base, asphaltic materials). Cheapest reliable
 * scrape available — build and keep these first.
 */
interface EzSite {
  name: string; url: string; owner: string; ownerType: OwnerType; county: string; city?: string;
}

const SITES: EzSite[] = [
  { name: 'Wilson County', url: 'https://www.co.wilson.tx.us/page/wilson.Bids_RFPs', owner: 'Wilson County', ownerType: 'county', county: 'Wilson' },
  { name: 'Medina County', url: 'https://www.medinatx.gov/page/bid.notices', owner: 'Medina County', ownerType: 'county', county: 'Medina' },
  { name: 'Bastrop County', url: 'https://www.bastropcounty.gov/page/pur.bids', owner: 'Bastrop County', ownerType: 'county', county: 'Bastrop' },
  { name: 'Caldwell County', url: 'https://www.co.caldwell.tx.us/page/caldwell.BidRequests', owner: 'Caldwell County', ownerType: 'county', county: 'Caldwell' },
  { name: 'City of Lockhart', url: 'https://www.lockhart-tx.org/page/bids', owner: 'City of Lockhart', ownerType: 'city', county: 'Caldwell', city: 'Lockhart' },
];

function makeAdapter(site: EzSite): SourceAdapter {
  return {
    name: `${site.name} bid notices`,
    url: site.url,
    tier: 'owner_portal',
    async run(signal): Promise<SourceResult> {
      try {
        const html = await fetchText(site.url, signal);

        // Verified against Wilson County's live page 2026-08-08.
        //
        // These pages are ACCORDIONS: each open solicitation is one
        // <li class="accordion-item"> whose <button><span> holds the project
        // name, and whose body holds the description plus one or more PDFs
        // (bid packet, plan set, addenda).
        //
        // Splitting on PDF links instead would emit one "project" per
        // document — Creekwood alone would arrive three times — and would
        // also pull in unrelated PDFs like the county employment application.
        const candidates: Candidate[] = [];
        let rawCount = 0;

        const items = html.match(/<li[^>]*accordion-item[\s\S]*?<\/li>/gi) ?? [];

        for (const item of items) {
          const heading = item.match(/<button[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/i)?.[1];
          const name = stripTags(heading ?? '').replace(/[\u25b2\u25bc]/g, '').trim();
          if (!name || name.length < 4) continue;

          const body = stripTags(item.replace(/<button[\s\S]*?<\/button>/i, ''));
          const pdfs = Array.from(item.matchAll(/href\s*=\s*["']([^"']*\/upload\/[^"']*\.pdf)["']/gi))
            .map((m) => absolute(site.url, m[1]));

          // A real solicitation has documents attached to it.
          if (!pdfs.length) continue;
          rawCount++;

          const solicitation = body.match(/\b(\d{2}[A-Z]{2,4}\d{2,4}[A-Z]?|RFP\s*[\w-]+|IFB\s*[\w-]+|BID\s*[\w-]+)\b/i)?.[0] ?? null;

          candidates.push({
            sourceKey: `${site.name}|${name}`.slice(0, 120),
            solicitationNumber: solicitation,
            projectName: name.slice(0, 200),
            ownerName: site.owner,
            ownerType: site.ownerType,
            city: site.city ?? null,
            county: site.county,
            scopeSummary: body.slice(0, 800),
            bidDueDate: parseDate(body),
            bidDueTime: parseTime(body),
            primarySource: `${site.name} bid notices`,
            primarySourceUrl: site.url,
            sourceTier: 'owner_portal',
            docsUrl: pdfs[0],
            docsAccess: 'open',
            role: 'prime',
            stage: 'bidding',
            confidence: 'high',
            needsVerification: false,
            notes: pdfs.length > 1 ? `${pdfs.length} documents posted (packet, plans, addenda).` : null,
            raw: { documents: pdfs, body: body.slice(0, 1500) },
          });
        }

        return { source: `${site.name} bid notices`, url: site.url, ok: true, candidates, rawCount };
      } catch (e) {
        return {
          source: `${site.name} bid notices`, url: site.url, ok: false,
          reason: e instanceof Error ? e.message : 'unknown error',
          candidates: [],
        };
      }
    },
  };
}

export const ezTaskAdapters: SourceAdapter[] = SITES.map(makeAdapter);
