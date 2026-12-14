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

function SignupForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const redirect = safeRedirect(searchParams.get('redirect'));

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [problem, setProblem] = useState<FriendlyAuthError | null>(null);
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);

  function callbackUrl(next: string) {
    return `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`;
  }

  async function handleSignup(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setProblem(null);
    setNotice('');

    const supabase = createClient();
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: { full_name: fullName },
        // Without this the confirmation link goes to the project's Site URL,
        // which has no code exchange on it. Send it through /auth/callback.
        emailRedirectTo: callbackUrl(redirect),
      },
    });

    setLoading(false);

    if (error) {
      setProblem(friendlyAuthError(error));
      return;
    }

    // Signing up with an address that already exists is not an error: Supabase
    // returns an obfuscated user with no identities rather than confirming the
    // address is taken. Treating that as success is what produced a cheerful
    // "Account created!" for someone who in fact had no way in — the password
    // they typed was never stored, so every later sign-in read as "invalid
    // login credentials".
    if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      setProblem({
        message:
          'An account already exists for this email, and this form does not change its password. ' +
          'Sign in with the original password, or send yourself a reset link.',
        canResendConfirmation: true,
        canResetPassword: true,
      });
      return;
    }

    // Email confirmation turned off — the user is already signed in.
    if (data.session) {
      router.push(redirect);
      router.refresh();
      return;
    }

    setSent(true);
  }

  async function resendConfirmation() {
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
    setNotice('Sent again. Give it a minute, and check spam/junk.');
  }

  async function sendPasswordReset() {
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
    setNotice(`Password reset link sent to ${email}.`);
  }

  const loginHref = redirect === '/dashboard'
    ? '/login'
    : `/login?redirect=${encodeURIComponent(redirect)}`;

  if (sent) {
    return (
      <AuthShell caption={BRAND.companyName}>
        <div className="text-center">
          <div className="text-4xl mb-4">✉️</div>
          <h2 className="text-lg font-bold text-[var(--navy)] mb-2">Confirm your email</h2>
          <p className="text-sm text-[var(--text-muted)] mb-4 leading-relaxed">
            We sent a confirmation link to{' '}
            <span className="font-semibold text-[var(--text)]">{email}</span>. Open it to finish
            setting up your account — you cannot sign in until you do.
          </p>
          <p className="text-xs text-[var(--text-subtle)] mb-5">
            Nothing after a minute or two? Check spam/junk.
          </p>

          {notice && <div className="mb-4 text-left"><Notice tone="ok">{notice}</Notice></div>}
          {problem && <div className="mb-4 text-left"><Notice tone="error">{problem.message}</Notice></div>}

          <button
            type="button"
            onClick={resendConfirmation}
            disabled={sending}
            className={primaryButtonClass}
          >
            {sending ? 'Sending…' : 'Resend confirmation email'}
          </button>

          <p className="text-xs text-[var(--text-subtle)] mt-5">
            Already confirmed? <a href={loginHref} className={linkClass}>Sign in</a>
          </p>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell caption={BRAND.companyName}>
      <h1 className="text-xl font-bold text-[var(--navy)] mb-1">Create account</h1>
      <p className="text-sm text-[var(--text-muted)] mb-6">Join your team on the bid platform</p>

      <form onSubmit={handleSignup} className="space-y-4">
        <div>
          <label className={labelClass}>Full Name</label>
          <input
            type="text"
            value={fullName}
            onChange={e => setFullName(e.target.value)}
            required
            autoComplete="name"
            placeholder="Jane Estimator"
            className={fieldClass}
          />
        </div>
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
            minLength={8}
            autoComplete="new-password"
            placeholder="Min. 8 characters"
            className={fieldClass}
          />
        </div>

        {problem && (
          <Notice tone="error">
            <p>{problem.message}</p>
            {(problem.canResendConfirmation || problem.canResetPassword) && (
              <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                {problem.canResendConfirmation && (
                  <button type="button" onClick={resendConfirmation} disabled={sending} className={inlineActionClass}>
                    Resend confirmation email
                  </button>
                )}
                {problem.canResetPassword && (
                  <button type="button" onClick={sendPasswordReset} disabled={sending} className={inlineActionClass}>
                    Send password reset link
                  </button>
                )}
              </p>
            )}
          </Notice>
        )}

        {notice && <Notice tone="ok">{notice}</Notice>}

        <button type="submit" disabled={loading} className={primaryButtonClass}>
          {loading ? 'Creating account…' : 'Create account'}
        </button>
      </form>

      <p className="text-center text-xs text-[var(--text-subtle)] mt-6">
        Already have an account? <a href={loginHref} className={linkClass}>Sign in</a>
      </p>
    </AuthShell>
  );
}

export default function SignupPage() {
  return (
    <Suspense fallback={<AuthShell caption={BRAND.companyName}><p className="text-sm text-[var(--text-muted)]">Loading…</p></AuthShell>}>
      <SignupForm />
    </Suspense>
  );
}
