/**
 * ilike pattern for the top-bar search, or null when there is nothing to match.
 * Strips LIKE wildcards so a query cannot widen into a full-table scan pattern
 * the user did not type.
 */
export function searchPattern(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[%_\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (cleaned.length < 2) return null;
  return `%${cleaned}%`;
}
