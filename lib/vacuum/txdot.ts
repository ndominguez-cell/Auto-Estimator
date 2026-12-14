import { createServiceClient } from '@/lib/supabase/server';

/**
 * TxDOT Bid Tabulations -> public.cost_observations
 *
 * Socrata dataset de7b-7dna on data.texas.gov carries item-level unit prices
 * for EVERY bidder on EVERY TxDOT letting. Pulling the low bidder for the
 * San Antonio and Austin districts gives NGU a real, public, per-item price
 * curve to calibrate against — and, incidentally, a competitor book.
 *
 * The existing cost_observations table already anticipates this: it has a
 * 'public_bid_price' observation_kind and a unique key on
 * (workspace_id, observation_kind, source_name, source_ref, source_line_ref),
 * which makes re-ingesting the same letting idempotent.
 *
 * Gotcha, verified during source research: low_bidder_flag is a JSON boolean.
 * Passing low_bidder_flag=Y returns HTTP 400.
 */

const ENDPOINT = 'https://data.texas.gov/resource/de7b-7dna.json';
const SOURCE_NAME = 'TxDOT Bid Tabulations (de7b-7dna)';

/** TxDOT item-code families that map onto NGU's scope. */
const TRADE_BY_PREFIX: [RegExp, string][] = [
  [/^(100|105|110|120|130|132|134|160|162|164|166|168|169|170)/, 'Earthwork'],
  [/^(247|260|263|265|275|276|292)/, 'Earthwork'],
  [/^(300|301|302|310|314|315|316|330|334|340|341|342|344|346|347|348|350|351|354|360|361)/, 'Asphalt/Paving'],
  [/^(400|402|403|416|420|422|423|425|432|438|440|442|445|450|454|462|464|465|466|467|471|476|478|479|480|496)/, 'Concrete'],
  [/^(500|502|506|508|512|529|530|531|532|536|540|544|550|556|560|610|618|620|628|636|644|656|658|662|666|672|677|678)/, 'Site Work & Civil'],
];

function tradeForCode(code: string): string {
  for (const [re, trade] of TRADE_BY_PREFIX) if (re.test(code)) return trade;
  return 'Site Work & Civil';
}

export interface TxdotIngestOptions {
  workspaceId: string;
  districts?: string[];
  /** Only lettings on or after this date (YYYY-MM-DD). Defaults to 24 months back. */
  since?: string;
  limit?: number;
  dryRun?: boolean;
}

export interface TxdotIngestSummary {
  fetched: number;
  written: number;
  skipped: number;
  districts: string[];
  since: string;
  sample: { item: string; unit: string; price: number; vendor: string; county: string }[];
  note?: string;
}

interface BidTabRow {
  bid_code?: string;
  bid_item_description?: string;
  bid_item_quantity?: string;
  measurement_unit?: string;
  bid_item_unit_price_amount?: string;
  bid_item_sequence_number?: string;
  vendor_name?: string;
  county?: string;
  district_division?: string;
  project_id?: string;
  control_section_job_csj?: string;
  project_name?: string;
  project_actual_let_date?: string;
  sealed_engineer_s_estimate?: string;
  low_bidder_flag?: boolean;
}

export async function ingestTxdotBidTabs(opts: TxdotIngestOptions): Promise<TxdotIngestSummary> {
  const districts = opts.districts ?? ['San Antonio', 'Austin', 'Dallas', 'Fort Worth'];
  const since = opts.since ?? new Date(Date.now() - 730 * 86_400_000).toISOString().slice(0, 10);
  const limit = opts.limit ?? 5000;
  const token = process.env.TXDOT_SOCRATA_APP_TOKEN;

  const all: BidTabRow[] = [];
  for (const district of districts) {
    const url = new URL(ENDPOINT);
    url.searchParams.set('district_division', district);
    url.searchParams.set('low_bidder_flag', 'true');   // boolean, not 'Y'
    url.searchParams.set('$where', `project_actual_let_date >= '${since}T00:00:00'`);
    url.searchParams.set('$limit', String(limit));

    const res = await fetch(url.toString(), {
      headers: token ? { 'X-App-Token': token } : {},
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`Socrata ${res.status} for district ${district}: ${await res.text()}`);
    all.push(...(await res.json()));
  }

  const rows = all
    .filter((r) => r.bid_code && r.measurement_unit && r.bid_item_unit_price_amount)
    .map((r) => {
      const qty = Number(r.bid_item_quantity ?? 0);
      const price = Number(r.bid_item_unit_price_amount);
      return {
        workspace_id: opts.workspaceId,
        observation_kind: 'public_bid_price',
        source_name: SOURCE_NAME,
        source_ref: r.control_section_job_csj ?? r.project_id ?? 'unknown',
        source_line_ref: `${r.bid_code}#${r.bid_item_sequence_number ?? '0'}@${r.vendor_name ?? 'unknown'}`,
        trade: tradeForCode(r.bid_code!),
        item_key: r.bid_code!,
        description: r.bid_item_description ?? null,
        unit: r.measurement_unit!,
        // quantity must be > 0 per the table's own check constraint
        quantity: qty > 0 ? qty : 1,
        unit_cost: price,
        region_code: (r.district_division ?? '').toUpperCase().replace(/\s+/g, '_') || null,
        observed_on: (r.project_actual_let_date ?? '').slice(0, 10) || since,
        // Winning public bids are strong evidence, but they are another firm's
        // cost structure on another firm's job — not NGU's actuals.
        confidence: 0.7,
        provenance: {
          source: 'TxDOT Bid Tabulations',
          dataset: 'de7b-7dna',
          url: 'https://data.texas.gov/resource/de7b-7dna.json',
          district: r.district_division ?? null,
          county: r.county ?? null,
          project_name: r.project_name ?? null,
          csj: r.control_section_job_csj ?? null,
          vendor: r.vendor_name ?? null,
          low_bidder: true,
          engineers_estimate: r.sealed_engineer_s_estimate ?? null,
          let_date: r.project_actual_let_date ?? null,
        },
      };
    })
    .filter((r) => Number.isFinite(r.unit_cost) && r.unit_cost >= 0 && r.observed_on);

  if (opts.dryRun) {
    return {
      fetched: all.length, written: 0, skipped: all.length - rows.length,
      districts, since,
      sample: rows.slice(0, 5).map((r) => ({
        item: `${r.item_key} ${r.description ?? ''}`.trim(),
        unit: r.unit, price: r.unit_cost,
        vendor: String((r.provenance as { vendor?: string }).vendor ?? ''),
        county: String((r.provenance as { county?: string }).county ?? ''),
      })),
      note: 'dry run — nothing written',
    };
  }

  const supabase = createServiceClient();
  let written = 0;
  // Chunk to keep each statement well inside Postgres and Supabase limits.
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const { error } = await supabase
      .from('cost_observations')
      .upsert(chunk, {
        onConflict: 'workspace_id,observation_kind,source_name,source_ref,source_line_ref',
        ignoreDuplicates: true,
      });
    if (error) throw new Error(`cost_observations upsert failed: ${error.message}`);
    written += chunk.length;
  }

  return {
    fetched: all.length, written, skipped: all.length - rows.length, districts, since,
    sample: rows.slice(0, 5).map((r) => ({
      item: `${r.item_key} ${r.description ?? ''}`.trim(),
      unit: r.unit, price: r.unit_cost,
      vendor: String((r.provenance as { vendor?: string }).vendor ?? ''),
      county: String((r.provenance as { county?: string }).county ?? ''),
    })),
  };
}
