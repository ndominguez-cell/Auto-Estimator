'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { friendlyAuthError } from '@/lib/auth-errors';
import {
  AuthShell,
  Notice,
  fieldClass,
  labelClass,
  linkClass,
  primaryButtonClass,
} from '../AuthShell';

/**
 * Where a recovery link lands after /auth/callback has exchanged its code.
 * The exchange leaves a short-lived session on the browser, which is what
 * authorises the updateUser call below.
 */
export default function ResetPasswordPage() {
  const router = useRouter();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [ready, setReady] = useState<boolean | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const supabase = createClient();
    supabase.auth.getUser().then(({ data }) => setReady(!!data.user));
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (password !== confirm) {
      setError('The two passwords do not match.');
      return;
    }
    setSaving(true);
    setError('');

    const supabase = createClient();
    const { error: updateError } = await supabase.auth.updateUser({ password });
    if (updateError) {
      setError(friendlyAuthError(updateError).message);
      setSaving(false);
      return;
    }
    router.push('/dashboard');
    router.refresh();
  }

  if (ready === null) {
    return (
      <AuthShell caption="Password reset">
        <p className="text-sm text-[var(--text-muted)] text-center">Checking your link…</p>
      </AuthShell>
    );
  }

  if (!ready) {
    return (
      <AuthShell caption="Password reset">
        <h1 className="text-xl font-bold text-[var(--navy)] mb-2">Link expired</h1>
        <p className="text-sm text-[var(--text-muted)] mb-5 leading-relaxed">
          This reset link is no longer valid — they can only be used once, and they expire. Request
          a fresh one from the sign-in page.
        </p>
        <a href="/login" className={`${primaryButtonClass} block text-center`}>Back to sign in</a>
      </AuthShell>
    );
  }

  return (
    <AuthShell caption="Password reset">
      <h1 className="text-xl font-bold text-[var(--navy)] mb-1">Set a new password</h1>
      <p className="text-sm text-[var(--text-muted)] mb-6">Then you will be signed straight in.</p>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className={labelClass}>New password</label>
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
        <div>
          <label className={labelClass}>Confirm password</label>
          <input
            type="password"
            value={confirm}
            onChange={e => setConfirm(e.target.value)}
            required
            minLength={8}
            autoComplete="new-password"
            placeholder="Type it again"
            className={fieldClass}
          />
        </div>

        {error && <Notice tone="error">{error}</Notice>}

        <button type="submit" disabled={saving} className={primaryButtonClass}>
          {saving ? 'Saving…' : 'Save password'}
        </button>
      </form>

      <p className="text-center text-xs text-[var(--text-subtle)] mt-6">
        Changed your mind? <a href="/login" className={linkClass}>Back to sign in</a>
      </p>
    </AuthShell>
  );
}
