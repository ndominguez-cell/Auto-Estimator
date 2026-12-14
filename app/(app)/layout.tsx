import { BRAND } from '@/lib/branding';
import { redirect } from 'next/navigation';
import { createClient, createServiceClient } from '@/lib/supabase/server';
import AppShell from '@/components/layout/AppShell';
import { SignOutButton } from './SignOutButton';

/**
 * New accounts deliberately land with no workspace (tier-0 security: authority
 * comes from workspace_members, never from signup). Without a gate here that
 * reads as a broken product — every RLS-scoped query returns nothing, so the
 * user gets an app-shaped shell full of zeroes and API routes answer "No
 * workspace assigned to this user". Say so plainly instead, and hand them
 * their pending invitation if one is waiting.
 */
async function pendingInviteToken(email: string | undefined) {
  if (!email) return null;
  // Scoped to the caller's own verified email only.
  const { data } = await createServiceClient()
    .from('workspace_invitations')
    .select('token')
    .eq('email', email.toLowerCase())
    .is('accepted_at', null)
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return data?.token ?? null;
}

function NoWorkspace({ email, inviteToken }: { email?: string; inviteToken: string | null }) {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-[var(--bg)] px-4 py-10">
      <div className="flex items-center gap-3 mb-8">
        <div className="bg-[var(--orange)] px-3 py-2 rounded-lg">
          <span className="text-white font-black text-xl tracking-widest">{BRAND.companyMark}</span>
        </div>
        <div>
          <div className="text-[var(--navy)] font-bold text-lg tracking-wide">BID PLATFORM</div>
          <div className="text-[var(--text-subtle)] text-xs">Access pending</div>
        </div>
      </div>

      <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl shadow-lg p-8 w-full max-w-md">
        {inviteToken ? (
          <>
            <h1 className="text-xl font-bold text-[var(--navy)] mb-2">You have an invitation waiting</h1>
            <p className="text-sm text-[var(--text-muted)] mb-5 leading-relaxed">
              Your account is confirmed. Accept the invitation to join the workspace and finish
              setting up.
            </p>
            <a
              href={`/invite/${inviteToken}`}
              className="block text-center w-full bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--on-primary)] font-bold py-2.5 rounded-lg transition-colors text-sm"
            >
              Accept invitation
            </a>
          </>
        ) : (
          <>
            <h1 className="text-xl font-bold text-[var(--navy)] mb-2">Your account is ready</h1>
            <p className="text-sm text-[var(--text-muted)] mb-4 leading-relaxed">
              You are signed in as{' '}
              <span className="font-semibold text-[var(--text)]">{email}</span>, but you have not
              been added to a workspace yet — so there is nothing to show.
            </p>
            <p className="text-sm text-[var(--text-muted)] leading-relaxed">
              Ask a workspace admin to invite you from{' '}
              <span className="font-semibold text-[var(--text)]">Settings → Team</span>. The
              invitation must go to this exact address.
            </p>
          </>
        )}

        <p className="text-center text-xs text-[var(--text-subtle)] mt-6">
          Wrong account?{' '}
          <SignOutButton className="font-semibold underline underline-offset-2 hover:text-[var(--orange)]" />
        </p>
      </div>
    </div>
  );
}

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) redirect('/login');

  const [{ data: profile }, { data: membership }] = await Promise.all([
    supabase.from('profiles').select('full_name, title').eq('id', user.id).maybeSingle(),
    supabase.from('workspace_members').select('workspace_id').eq('user_id', user.id).limit(1).maybeSingle(),
  ]);

  if (!membership) {
    return <NoWorkspace email={user.email} inviteToken={await pendingInviteToken(user.email)} />;
  }

  return (
    <AppShell
      userEmail={user.email}
      userName={profile?.full_name ?? undefined}
      userTitle={profile?.title ?? undefined}
    >
      {children}
    </AppShell>
  );
}
