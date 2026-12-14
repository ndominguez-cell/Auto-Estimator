// Minimal HTML helpers. No cheerio dependency — these portals are plain,
// old server-rendered pages and a tolerant regex pass is enough. Every parser
// reports rawCount so a silent markup change shows up as "0 rows" in the run log.

export function stripTags(s: string): string {
  return s
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function rows(html: string): string[] {
  return html.match(/<tr[\s\S]*?<\/tr>/gi) ?? [];
}

export function cells(row: string): string[] {
  return (row.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) ?? []).map(stripTags);
}

export function firstHref(fragment: string): string | null {
  const m = fragment.match(/href\s*=\s*["']([^"']+)["']/i);
  return m ? m[1] : null;
}

export function absolute(base: string, href: string): string {
  try { return new URL(href, base).toString(); } catch { return href; }
}

const MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

/** Parse the date formats these portals actually emit. Returns YYYY-MM-DD or null. */
export function parseDate(input?: string | null): string | null {
  if (!input) return null;
  const s = input.trim();

  let m = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    const yr = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${yr}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }

  m = s.match(/([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/);
  if (m) {
    const mo = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mo) return `${m[3]}-${mo}-${m[2].padStart(2, '0')}`;
  }
  return null;
}

export function parseTime(input?: string | null): string | null {
  if (!input) return null;
  const m = input.match(/(\d{1,2}:\d{2}\s*(?:[AaPp]\.?[Mm]\.?)?(?:\s*(?:CT|CST|CDT))?)/);
  return m ? m[1].trim() : null;
}

export function parseMoney(input?: string | null): number | null {
  if (!input) return null;
  const m = input.match(/\$\s*([\d,]+(?:\.\d{2})?)/);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

export async function fetchText(url: string, signal: AbortSignal): Promise<string> {
  const res = await fetch(url, {
    signal,
    redirect: 'follow',
    headers: {
      // Identify honestly. Several of these agencies rate-limit anonymous bots.
      'User-Agent': 'AutoEstimator/1.0 (project vacuum)',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}
