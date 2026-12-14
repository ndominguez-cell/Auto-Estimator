import { NextRequest, NextResponse } from 'next/server';
import type { EmailOtpType } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/server';
import { safeRedirect } from '@/lib/redirects.mjs';

/**
 * Landing route for every emailed auth link (confirm signup, password
 * recovery, invite).
 *
 * The browser client runs the PKCE flow, so those links come back carrying a
 * `code` that still has to be exchanged for a session — and until this route
 * existed there was nothing to exchange it. Supabase marked the address
 * confirmed and then dropped the user on `/`, which redirects to `/dashboard`,
 * which bounces them straight back to `/login` still signed out. From the
 * user's side that is indistinguishable from a signup that never worked.
 *
 * Older links (and any sent with the implicit flow) arrive as
 * `token_hash` + `type` instead; verifyOtp covers those.
 */

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;

  // Redirect relative to the origin this request actually arrived on, never a
  // configured one. exchangeCodeForSession writes host-scoped cookies for the
  // callback's host, so sending the user to a different host (preview
  // deployment, domain alias, NEXT_PUBLIC_APP_URL pointing at production)
  // lands them somewhere with no session — and bounces a just-confirmed user
  // back to /login, the exact failure this route exists to fix. Next builds
  // nextUrl from the forwarded headers, so this is already the public origin
  // behind Vercel's proxy.
  const base = req.nextUrl.origin;

  const next = safeRedirect(searchParams.get('next') ?? searchParams.get('redirect'));

  const code = searchParams.get('code');
  const tokenHash = searchParams.get('token_hash');
  const type = searchParams.get('type') as EmailOtpType | null;

  // An expired or already-used link is rejected before it ever reaches us;
  // Supabase reports that on the query string rather than as a failed exchange.
  let failure = searchParams.get('error_description') ?? searchParams.get('error');

  if (!failure) {
    const supabase = await createClient();
    if (code) {
      const { error } = await supabase.auth.exchangeCodeForSession(code);
      failure = error?.message ?? null;
    } else if (tokenHash && type) {
      const { error } = await supabase.auth.verifyOtp({ type, token_hash: tokenHash });
      failure = error?.message ?? null;
    } else {
      failure = 'That link is missing its confirmation code. Request a new one.';
    }
  }

  if (failure) {
    const to = new URL('/login', base);
    to.searchParams.set('error', failure);
    if (next !== '/dashboard') to.searchParams.set('redirect', next);
    return NextResponse.redirect(to);
  }

  // Recovery links are sent with `next=/reset-password`; the `type` check
  // catches the token_hash form, which has no `next` of its own.
  const dest = type === 'recovery' ? '/reset-password' : next;
  return NextResponse.redirect(new URL(dest, base));
}
