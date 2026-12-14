import { NextRequest, NextResponse } from 'next/server';
import { randomBytes } from 'crypto';
import { createClient } from '@/lib/supabase/server';
import {
  googleOAuthConfigError,
  requestPublicOrigin,
  resolveGoogleCallbackUri,
} from '@/lib/google-oauth.mjs';

function originOf(req: NextRequest): string {
  return requestPublicOrigin({
    host: req.headers.get('host'),
    forwardedHost: req.headers.get('x-forwarded-host'),
    forwardedProto: req.headers.get('x-forwarded-proto'),
    appUrl: process.env.NEXT_PUBLIC_APP_URL,
    nextUrlOrigin: req.nextUrl.origin,
  });
}

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';

// Only the scopes the app actually uses: read inbox for bid detection, send
// proposals. gmail.modify was requested but never exercised — dropped to
// minimize the blast radius of the stored tokens.
const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
].join(' ');

export async function GET(req: NextRequest) {
  const origin = originOf(req);
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.redirect(new URL('/login', req.url));

  const configError = googleOAuthConfigError({
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
  });
  if (configError) {
    console.error('[gmail-oauth]', configError);
    return NextResponse.redirect(`${origin}/settings?tab=integrations&gmail=not_configured`);
  }

  // CSRF protection: a random, single-use state stored in an HttpOnly cookie
  // and echoed back by Google. The user's identity is NOT carried in the state
  // — on callback it comes from the caller's own Supabase session instead.
  const state = randomBytes(32).toString('hex');
  const { redirectUri, ignoredConfigured } = resolveGoogleCallbackUri(origin, process.env.GOOGLE_REDIRECT_URI);
  if (ignoredConfigured) {
    console.warn(
      `[gmail-oauth] ignoring GOOGLE_REDIRECT_URI (${ignoredConfigured}); sending Google back to ${redirectUri}. Register that callback in Google Cloud Console.`,
    );
  }

  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });

  const res = NextResponse.redirect(`${GOOGLE_AUTH_URL}?${params.toString()}`);
  res.cookies.set('google_oauth_state', state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 600, // 10 minutes
  });
  return res;
}
