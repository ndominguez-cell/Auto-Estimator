/**
 * Sliding-window decision for lib/ratelimit.ts. Pure so tests can assert the
 * Gmail preset without a database: one failed scan must not lock a mailbox
 * for a day, and the 429 must say how long is left.
 */

/** Debounce a double-click, then cap re-scans of the same 21-day window. */
export const GMAIL_SCAN_RULES = Object.freeze([
  Object.freeze({ limit: 1, windowSec: 30 }),
  Object.freeze({ limit: 6, windowSec: 3600 }),
]);

export function rateLimitMessage(retryAfterSec) {
  const sec = Math.max(1, Math.ceil(Number(retryAfterSec) || 1));
  return `Too many requests — try again in ${formatWait(sec)}.`;
}

function formatWait(sec) {
  if (sec < 90) return `${sec} second${sec === 1 ? '' : 's'}`;
  const minutes = Math.ceil(sec / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.ceil(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.ceil(hours / 24);
  return `${days} day${days === 1 ? '' : 's'}`;
}

/**
 * @param {number[]} timesMs epoch ms of prior charges, any order
 * @param {{ limit: number, windowSec: number }[]} rules
 * @param {number} nowMs
 * @returns {{ retryAfterSec: number, message: string } | null}
 */
export function evaluateRateLimit(timesMs, rules, nowMs) {
  const times = (timesMs ?? []).filter(t => Number.isFinite(t));
  for (const rule of rules) {
    const cutoff = nowMs - rule.windowSec * 1000;
    const inWindow = times.filter(t => t >= cutoff);
    if (inWindow.length >= rule.limit) {
      const oldest = Math.min(...inWindow);
      const retryAfterSec = Math.max(1, Math.ceil((oldest + rule.windowSec * 1000 - nowMs) / 1000));
      return { retryAfterSec, message: rateLimitMessage(retryAfterSec) };
    }
  }
  return null;
}
