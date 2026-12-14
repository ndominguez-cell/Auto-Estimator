import type { Candidate, SourceAdapter, SourceResult } from '../types';
import { rows, cells, firstHref, absolute, parseDate, parseTime, stripTags, fetchText } from '../html';

const BASE = 'https://webapp1.sanantonio.gov/BidContractOpps/';
const URL_ = `${BASE}Default.aspx`;

/**
 * City of San Antonio — Bid & Contract Opportunities.
 * Plain ASP.NET table, no login, no robots block. The single most
 * productive source in the corridor.
 *
 * Note: CoSA's *public works* documents live on CivCast; this page carries
 * the solicitation record and the due date, which is what we need to triage.
 */
export const cosa: SourceAdapter = {
  name: 'CoSA Bid & Contract Opportunities',
  url: URL_,
  tier: 'owner_portal',

  async run(signal): Promise<SourceResult> {
    try {
      const html = await fetchText(URL_, signal);
      const trs = rows(html);
      const candidates: Candidate[] = [];
      let rawCount = 0;

      for (const tr of trs) {
        const href = firstHref(tr);
        if (!href || !/Content\.aspx\?id=(\d+)/i.test(href)) continue;
        rawCount++;

        const id = href.match(/id=(\d+)/i)![1];
        const c = cells(tr);
        const text = stripTags(tr);

        // Verified against the live page 2026-08-08. Columns are:
        //   0 solicitation number + title   1 solicitation type
        //   2 department                    3 issue date
        //   4 pre-bid date                  5 due date
        // The first date in the row is the ISSUE date. Reading dates
        // positionally instead of "first date found" is the difference
        // between a correct due date and a bid that looks two months stale.
        const titleCell = c[0] ?? '';
        const solicitation = titleCell.match(/^\s*([\w-]+)\s/)?.[1] ?? null;
        const name = (solicitation ? titleCell.replace(solicitation, '') : titleCell).trim()
          || text.slice(0, 160);

        // The due-date cell can read "07/13/2026 Extended to 08/10/2026".
        // Always take the LAST date in that cell — extensions supersede.
        const dueCell = c[5] ?? c[c.length - 1] ?? '';
        const dueMatches = dueCell.match(/\d{1,2}\/\d{1,2}\/\d{2,4}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}/g) ?? [];
        const due = dueMatches.length ? parseDate(dueMatches[dueMatches.length - 1]) : null;
        const extended = /extended/i.test(dueCell);
        const prebid = parseDate(c[4] ?? '');
        const solType = c[1] ?? '';

        candidates.push({
          sourceKey: id,
          solicitationNumber: solicitation,
          projectName: name.replace(/\s+/g, ' ').trim(),
          ownerName: 'City of San Antonio',
          ownerType: 'city',
          city: 'San Antonio',
          county: 'Bexar',
          scopeSummary: text.slice(0, 500),
          bidDueDate: due,
          bidDueTime: parseTime(dueCell),
          prebidAt: prebid ? `${prebid}T00:00:00-05:00` : null,
          primarySource: cosa.name,
          primarySourceUrl: absolute(BASE, href),
          sourceTier: 'owner_portal',
          docsUrl: 'https://civcast.com/bids',
          docsAccess: 'free_registration',
          stage: 'bidding',
          confidence: 'high',
          needsVerification: false,
          // An RFCSP/RFQ is a qualifications-based selection, not a low bid.
          role: /qualification|proposal/i.test(solType) ? 'prime' : 'prime',
          notes: extended ? 'Due date was extended — confirm the current addendum.' : null,
          raw: { row: text.slice(0, 1000), solicitationType: solType, dueCell },
        });
      }
      return { source: cosa.name, url: URL_, ok: true, candidates, rawCount };
    } catch (e) {
      return {
        source: cosa.name, url: URL_, ok: false,
        reason: e instanceof Error ? e.message : 'unknown error',
        candidates: [],
      };
    }
  },
};
