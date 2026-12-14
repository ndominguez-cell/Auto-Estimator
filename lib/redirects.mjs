/**
 * Post-auth redirect validation.
 *
 * Lives in .mjs (like lib/invitations.mjs) so the node test runner can cover it
 * directly — this is security-relevant enough to want assertions on.
 *
 * A "starts with / but not //" check is NOT sufficient. WHATWG URL treats a
 * backslash as a path separator for special schemes, so `/\evil.example`
 * survives that test and then resolves to https://evil.example/ the moment it
 * is passed to `new URL(path, origin)`. Since /auth/callback redirects to
 * whatever `next` it is handed, that would turn the trusted auth origin into
 * an open redirect: a crafted confirmation link could bounce a just-confirmed
 * user straight to an attacker's page.
 *
 * So resolve the candidate against a sentinel origin and require the origin to
 * survive unchanged. Anything that escapes — protocol-relative, backslash,
 * absolute URL, embedded authority — moves the origin and is rejected.
 */

const FALLBACK = '/dashboard';
const SENTINEL = 'https://redirect.invalid';

/**
 * @param {unknown} raw
 * @returns {string} a same-origin absolute path, never an off-site URL
 */
export function safeRedirect(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return FALLBACK;

  // Must be an absolute path. Reject backslashes outright rather than relying
  // on normalisation to reveal them.
  if (!raw.startsWith('/') || raw.includes('\\')) return FALLBACK;

  let url;
  try {
    url = new URL(raw, SENTINEL);
  } catch {
    return FALLBACK;
  }

  // Backstop: catches //host, /\host, and anything else that relocates.
  if (url.origin !== SENTINEL) return FALLBACK;

  // Never send the user back into the auth screens in a loop.
  if (url.pathname === '/auth/callback') return FALLBACK;

  return `${url.pathname}${url.search}${url.hash}`;
}
