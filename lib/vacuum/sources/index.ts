import type { SourceAdapter } from '../types';
import { cosa } from './cosa';
import { austin } from './austin';
import { ezTaskAdapters } from './eztask';
import { civicPlusAdapters } from './civicplus';

/**
 * Tier 1 — sources that are fully reachable from a server: no login,
 * no JavaScript, no robots block.
 *
 * Deliberately NOT here, because they block automated reads by design and
 * their EMAIL ALERTS are the integration instead:
 *   BidNet Direct (403), Bonfire (robots + login), OpenGov (403),
 *   Ionwave (robots), Public Purchase (login), SAWS (robots).
 * And CivCast, which is a JavaScript SPA and needs a browser session —
 * it is the highest-value source in the corridor, so it gets its own path.
 */
export const TIER1_SOURCES: SourceAdapter[] = [cosa, austin, ...ezTaskAdapters, ...civicPlusAdapters];

/**
 * CivicPlus, checked against live sites on 2026-08-08:
 *
 *  - The Bids module has NO RSS feed. Bexar exposes feeds for Agendas (65),
 *    Calendar (58), Alert Center (63), Jobs (66), Pages (76) and Facilities
 *    (79) — and nothing for bids. Manor exposes no feeds at all. The plan to
 *    replace ~25 scrapers with one RSS reader does not work.
 *
 *  - The URL pattern from source research was WRONG and dangerous:
 *      /Bids.aspx?CatID=showStatus&txtSort=Category&showAllBids=on&Status=open
 *    `showAllBids=on` wins and `Status=open` is ignored. On Boerne that URL
 *    returned 135 bids going back to 2011. Plain /Bids.aspx correctly returns
 *    only current postings ("There are no open bid postings at this time").
 *
 *  - Bids render as repeated <div> blocks, not table rows:
 *      <span><a href="bids.aspx?bidID=NN">TITLE</a></span>
 *      <span><strong>Bid No.</strong> 01-1121</span>
 *      <span>DESCRIPTION [Read on: TITLE]</span>
 *    Closing dates are not reliably in the list block, so the adapter must
 *    follow bidID to the detail page for a due date.
 *
 * Adapter deliberately not shipped until it follows detail pages.
 */
export const CIVICPLUS_LIST_URL = (host: string) => `https://${host}/Bids.aspx`;

export const KNOWN_BLOCKED = [
  { source: 'CivCast', url: 'https://civcast.com/bids?state=TX', reason: 'JavaScript SPA — needs a browser session. Primary plan room for CoSA and Bexar County construction.' },
  { source: 'SAWS Contract Solicitations', url: 'https://apps.saws.org/business_center/contractsol/', reason: 'robots.txt disallowed.' },
  { source: 'BidNet Direct', url: 'https://www.bidnetdirect.com/texas', reason: '403 by design — use their email alerts.' },
  { source: 'Bonfire (Round Rock, Cibolo)', url: 'https://roundrocktexas.bonfirehub.com/portal/', reason: 'robots + login wall — use email alerts.' },
  { source: 'OpenGov (Kyle, NBU)', url: 'https://procurement.opengov.com/portal/cityofkyle', reason: '403 to non-browser clients — use email alerts.' },
];
