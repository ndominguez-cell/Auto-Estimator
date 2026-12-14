'use client';
import { BRAND } from '@/lib/branding';

import { Suspense, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { friendlyAuthError, type FriendlyAuthError } from '@/lib/auth-errors';
import { safeRedirect } from '@/lib/redirects.mjs';
import {
  AuthShell,
  Notice,
  fieldClass,
  inlineActionClass,
  labelClass,
  linkClass,
  primaryButtonClass,
} from '../AuthShell';

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const redirect = safeRedirect(searchParams.get('redirect'));

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // A link that failed at /auth/callback hands us its reason on the query string.
  const [problem, setProblem] = useState<FriendlyAuthError | null>(() => {
    const fromLink = searchParams.get('error');
    return fromLink ? friendlyAuthError({ message: fromLink }) : null;
  });
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);

  function callbackUrl(next: string) {
    return `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`;
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setProblem(null);
    setNotice('');

    const supabase = createClient();
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) {
      setProblem(friendlyAuthError(error));
      setLoading(false);
      return;
    }
    router.push(redirect);
    router.refresh();
  }

  async function resendConfirmation() {
    if (!email) {
      setProblem(friendlyAuthError({ message: 'Enter your email address first.' }));
      return;
    }
    setSending(true);
    setNotice('');
    const supabase = createClient();
    const { error } = await supabase.auth.resend({
      type: 'signup',
      email,
      options: { emailRedirectTo: callbackUrl(redirect) },
    });
    setSending(false);
    if (error) {
      setProblem(friendlyAuthError(error));
      return;
    }
    setProblem(null);
    setNotice(`Confirmation link sent to ${email}. It can take a minute — check spam/junk too.`);
  }

  async function sendPasswordReset() {
    if (!email) {
      setProblem(friendlyAuthError({ message: 'Enter your email address first.' }));
      return;
    }
    setSending(true);
    setNotice('');
    const supabase = createClient();
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: callbackUrl('/reset-password'),
    });
    setSending(false);
    if (error) {
      setProblem(friendlyAuthError(error));
      return;
    }
    setProblem(null);
    setNotice(`Password reset link sent to ${email}. Check spam/junk if it does not arrive.`);
  }

  const signupHref = redirect === '/dashboard'
    ? '/signup'
    : `/signup?redirect=${encodeURIComponent(redirect)}`;

  return (
    <AuthShell caption={BRAND.companyName}>
      <h1 className="text-xl font-bold text-[var(--navy)] mb-1">Sign in</h1>
      <p className="text-sm text-[var(--text-muted)] mb-6">Access your bid pipeline and estimates</p>

      <form onSubmit={handleLogin} className="space-y-4">
        <div>
          <label className={labelClass}>Email</label>
          <input
            type="email"
            value={email}
            onChange={e => setEmail(e.target.value)}
            required
            autoComplete="email"
            placeholder="you@yourcompany.com"
            className={fieldClass}
          />
        </div>
        <div>
          <label className={labelClass}>Password</label>
          <input
            type="password"
            value={password}
            onChange={e => setPassword(e.target.value)}
            required
            autoComplete="current-password"
            placeholder="••••••••"
            className={fieldClass}
          />
        </div>

        {problem && (
          <Notice tone="error">
            <p>{problem.message}</p>
            {(problem.canResendConfirmation || problem.canResetPassword) && (
              <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                {problem.canResendConfirmation && (
                  <button
                    type="button"
                    onClick={resendConfirmation}
                    disabled={sending}
                    className={inlineActionClass}
                  >
                    Resend confirmation email
                  </button>
                )}
                {problem.canResetPassword && (
                  <button
                    type="button"
                    onClick={sendPasswordReset}
                    disabled={sending}
                    className={inlineActionClass}
                  >
                    Send password reset link
                  </button>
                )}
              </p>
            )}
          </Notice>
        )}

        {notice && <Notice tone="ok">{notice}</Notice>}

        <button type="submit" disabled={loading} className={primaryButtonClass}>
          {loading ? 'Signing in…' : 'Sign in'}
        </button>
      </form>

      <p className="text-center text-xs text-[var(--text-muted)] mt-5">
        <button
          type="button"
          onClick={sendPasswordReset}
          disabled={sending}
          className={inlineActionClass}
        >
          Forgot your password?
        </button>
      </p>

      <p className="text-center text-xs text-[var(--text-subtle)] mt-3">
        Need access? <a href={signupHref} className={linkClass}>Create account</a>
      </p>
    </AuthShell>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<AuthShell caption={BRAND.companyName}><p className="text-sm text-[var(--text-muted)]">Loading…</p></AuthShell>}>
      <LoginForm />
    </Suspense>
  );
}
