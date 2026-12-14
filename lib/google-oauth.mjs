/**
 * Gmail OAuth helpers shared by the connect routes and token refresh.
 *
 * The callback URI is derived from the host the browser is actually on.
 * A Worker secret GOOGLE_REDIRECT_URI left over from the Vercel deployment
 * must not win: Google would send the authorization code there, and this
 * Worker would never see the callback.
 */

const HOST = /^[a-z0-9.-]+(?::\d+)?$/i;

function firstHeader(value) {
  if (typeof value !== 'string') return '';
  return value.split(',')[0].trim();
}

export function googleOAuthConfigError(env) {
  const source = env ?? {};
  const missing = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'].filter(name => !String(source[name] ?? '').trim());
  if (missing.length === 0) return null;
  const noun = missing.length === 1 ? 'secret' : 'secrets';
  return `Gmail is not configured on this deployment: set the Cloudflare Worker ${noun} ${missing.join(' and ')} (\`npx wrangler secret put ${missing[0]}\`). Then reconnect Gmail in Settings.`;
}

/**
 * Public origin of the incoming request. Prefer the Host header Cloudflare
 * sets; ignore `*.internal` (the in-process cron/queue origin). Fall back to
 * NEXT_PUBLIC_APP_URL, then the framework's parsed origin.
 */
export function requestPublicOrigin({ host, forwardedHost, forwardedProto, appUrl, nextUrlOrigin } = {}) {
  const raw = firstHeader(host) || firstHeader(forwardedHost);
  const protoHeader = firstHeader(forwardedProto);
  const local = raw === 'localhost' || raw.startsWith('localhost:') || raw.startsWith('127.0.0.1');
  const proto = protoHeader === 'http' || protoHeader === 'https'
    ? protoHeader
    : (local ? 'http' : 'https');
  if (raw && HOST.test(raw) && !raw.endsWith('.internal')) {
    return `${proto}://${raw}`;
  }
  const configured = typeof appUrl === 'string' ? appUrl.trim().replace(/\/$/, '') : '';
  if (configured) return configured;
  return typeof nextUrlOrigin === 'string' ? nextUrlOrigin.replace(/\/$/, '') : '';
}

export function googleCallbackUri(origin) {
  const base = String(origin || '').replace(/\/$/, '');
  return `${base}/api/auth/google/callback`;
}

/**
 * Always the callback on `origin`. `configured` (GOOGLE_REDIRECT_URI) is
 * reported when it disagrees, so logs can show the stale value, but it is
 * never returned as the URI Google is sent.
 */
export function resolveGoogleCallbackUri(origin, configured) {
  const redirectUri = googleCallbackUri(origin);
  const cfg = typeof configured === 'string' ? configured.trim().replace(/\/$/, '') : '';
  return {
    redirectUri,
    ignoredConfigured: cfg && cfg !== redirectUri ? cfg : null,
  };
}

export function googleTokenErrorMessage(bodyText) {
  let parsed = null;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    parsed = null;
  }
  const code = parsed && typeof parsed.error === 'string' ? parsed.error : '';
  const description = parsed && typeof parsed.error_description === 'string' ? parsed.error_description : '';
  if (code === 'invalid_client' || /oauth client was not found/i.test(description)) {
    return 'Google rejected the Gmail connection: the OAuth client was not found. Set the Worker secrets GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to the current Google Cloud OAuth client, add this site\'s /api/auth/google/callback as an authorized redirect URI, then reconnect Gmail in Settings. A mailbox connected to a different OAuth client will not refresh until you reconnect.';
  }
  if (code === 'invalid_grant') {
    return 'Gmail access expired or was revoked. Reconnect Gmail in Settings.';
  }
  const detail = typeof bodyText === 'string' && bodyText.trim() ? bodyText.trim().slice(0, 300) : 'unknown error';
  return `Token refresh failed: ${detail}`;
}
