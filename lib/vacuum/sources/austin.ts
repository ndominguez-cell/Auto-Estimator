import type { Candidate, SourceAdapter, SourceResult } from '../types';
import { rows, cells, firstHref, absolute, parseDate, parseTime, stripTags, fetchText } from '../html';

const BASE = 'https://financeonline.austintexas.gov/afo/account_services/solicitation/';
// The Excel export is a real server-rendered table and is the reliable path —
// the ccat= filter on the HTML view behaved inconsistently during source research,
// so pull everything and filter locally in scope.ts.
const URL_ = `${BASE}excel_solicitations.cfm?ccat=View%20All`;

export const austin: SourceAdapter = {
  name: 'Austin Finance Online',
  url: URL_,
  tier: 'owner_portal',

  async run(signal): Promise<SourceResult> {
    try {
      const html = await fetchText(URL_, signal);
      const trs = rows(html);
      const candidates: Candidate[] = [];
      let rawCount = 0;

      for (const tr of trs) {
        const c = cells(tr);
        if (c.length < 3) continue;
        const text = stripTags(tr);
        if (/solicitation\s*(no|number)/i.test(text) && rawCount === 0) continue; // header
        const due = c.map(parseDate).find(Boolean);
        if (!due) continue;
        rawCount++;

        const href = firstHref(tr);
        const sid = href?.match(/sid=(\d+)/i)?.[1] ?? null;
        const solicitation = text.match(/\b(IFB|RFP|RFQ|CLMC)[\s-]*[\w-]+/i)?.[0]?.trim() ?? null;
        const name = c.reduce((a, b) => (b.length > a.length ? b : a), '');

        candidates.push({
          sourceKey: sid ?? solicitation ?? name.slice(0, 60),
          solicitationNumber: solicitation,
          projectName: name.replace(/\s+/g, ' ').trim(),
          ownerName: 'City of Austin',
          ownerType: 'city',
          city: 'Austin',
          county: 'Travis',
          scopeSummary: text.slice(0, 500),
          bidDueDate: due,
          bidDueTime: parseTime(text),
          primarySource: austin.name,
          primarySourceUrl: href ? absolute(BASE, href) : `${BASE}solicitations.cfm`,
          sourceTier: 'owner_portal',
          docsUrl: `${BASE}solicitations.cfm`,
          docsAccess: 'open',
          role: 'prime',
          stage: 'bidding',
          confidence: 'high',
          needsVerification: false,
          raw: { row: text.slice(0, 1000) },
        });
      }
      return { source: austin.name, url: URL_, ok: true, candidates, rawCount };
    } catch (e) {
      return {
        source: austin.name, url: URL_, ok: false,
        reason: e instanceof Error ? e.message : 'unknown error',
        candidates: [],
      };
    }
  },
};
