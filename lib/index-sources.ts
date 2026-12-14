/**
 * Fetchers for the public material-price series in MATERIAL_INDEX_CATALOG.
 *
 * These call external public APIs (BLS Producer Price Index, EIA petroleum
 * prices) and normalize their responses to `{ period, value, sourceRef }`
 * monthly points. They perform NO database work — the refresh route owns
 * persistence. Every fetch is best-effort and returns a typed result so one
 * failing series never blocks the others.
 *
 * Keys (optional but recommended for rate limits / access):
 *   BLS_API_KEY  — BLS registration key (v2). Without it, v2 still works at a
 *                  low daily quota.
 *   EIA_API_KEY  — required by the EIA v2 API; diesel is skipped without it.
 *
 * Note: in the sandboxed dev/session network these hosts may be blocked by the
 * proxy; the route surfaces that as a per-series 'error' status. In production
 * (Cloudflare Workers) the calls run normally.
 */

export interface IndexPoint {
  period: string; // YYYY-MM-01
  value: number;
  sourceRef: string;
}

export interface SeriesFetchResult {
  status: 'ok' | 'empty' | 'error';
  points: IndexPoint[];
  message?: string;
}

const BLS_ENDPOINT = 'https://api.bls.gov/publicAPI/v2/timeseries/data/';
const EIA_ENDPOINT = 'https://api.eia.gov/v2/petroleum/pri/gnd/data/';

const MONTH_FROM_BLS: Record<string, string> = {
  M01: '01', M02: '02', M03: '03', M04: '04', M05: '05', M06: '06',
  M07: '07', M08: '08', M09: '09', M10: '10', M11: '11', M12: '12',
};

/**
 * Fetch one or more BLS series. Returns a map keyed by series id. Annual-average
 * rows (period M13) are skipped; only true monthly points are kept.
 */
export async function fetchBlsSeries(
  seriesIds: string[],
  startYear: number,
  endYear: number,
  apiKey?: string
): Promise<Record<string, SeriesFetchResult>> {
  const out: Record<string, SeriesFetchResult> = {};
  for (const id of seriesIds) out[id] = { status: 'empty', points: [] };
  if (seriesIds.length === 0) return out;

  try {
    const body: Record<string, unknown> = {
      seriesid: seriesIds,
      startyear: String(startYear),
      endyear: String(endYear),
    };
    if (apiKey) body.registrationkey = apiKey;

    const res = await fetch(BLS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    if (!res.ok) {
      const msg = `BLS HTTP ${res.status}`;
      for (const id of seriesIds) out[id] = { status: 'error', points: [], message: msg };
      return out;
    }

    const json: any = await res.json();
    if (json?.status && json.status !== 'REQUEST_SUCCEEDED') {
      const msg = Array.isArray(json.message) && json.message.length ? json.message.join('; ') : 'BLS request not succeeded';
      for (const id of seriesIds) out[id] = { status: 'error', points: [], message: msg };
      return out;
    }

    for (const series of json?.Results?.series ?? []) {
      const id: string = series.seriesID;
      const points: IndexPoint[] = [];
      for (const row of series.data ?? []) {
        const month = MONTH_FROM_BLS[row.period];
        const value = Number(row.value);
        if (!month || !Number.isFinite(value)) continue;
        points.push({ period: `${row.year}-${month}-01`, value, sourceRef: `${id}:${row.year}${row.period}` });
      }
      out[id] = { status: points.length ? 'ok' : 'empty', points };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'BLS fetch failed';
    for (const id of seriesIds) if (out[id].status === 'empty') out[id] = { status: 'error', points: [], message: msg };
  }
  return out;
}

/**
 * Fetch the U.S. average on-highway diesel monthly price from EIA v2.
 * `seriesId` is informational (used for provenance); the product/area facets
 * pin the actual series. Requires EIA_API_KEY.
 */
export async function fetchEiaDiesel(
  seriesId: string,
  startYear: number,
  apiKey?: string
): Promise<SeriesFetchResult> {
  if (!apiKey) return { status: 'error', points: [], message: 'EIA_API_KEY not configured' };
  try {
    const url = new URL(EIA_ENDPOINT);
    url.searchParams.set('api_key', apiKey);
    url.searchParams.set('frequency', 'monthly');
    url.searchParams.append('data[]', 'value');
    url.searchParams.append('facets[product][]', 'EPD2D'); // No. 2 diesel
    url.searchParams.append('facets[duoarea][]', 'NUS');    // U.S. average
    url.searchParams.set('start', `${startYear}-01`);
    url.searchParams.set('sort[0][column]', 'period');
    url.searchParams.set('sort[0][direction]', 'asc');
    url.searchParams.set('length', '5000');

    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return { status: 'error', points: [], message: `EIA HTTP ${res.status}` };

    const json: any = await res.json();
    const rows: any[] = json?.response?.data ?? [];
    const points: IndexPoint[] = [];
    for (const row of rows) {
      // EIA monthly period is YYYY-MM.
      const period = typeof row.period === 'string' ? `${row.period}-01` : null;
      const value = Number(row.value);
      if (!period || !Number.isFinite(value)) continue;
      points.push({ period, value, sourceRef: `${seriesId}:${row.period}` });
    }
    return { status: points.length ? 'ok' : 'empty', points };
  } catch (err) {
    return { status: 'error', points: [], message: err instanceof Error ? err.message : 'EIA fetch failed' };
  }
}
