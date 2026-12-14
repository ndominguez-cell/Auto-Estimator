import { BRAND } from '@/lib/branding';
import { googleCallbackUri, requestPublicOrigin } from '@/lib/google-oauth.mjs';
import { createClient, createServiceClient } from '@/lib/supabase/server';
import { headers } from 'next/headers';
import Link from 'next/link';
import ProfileEditor from './ProfileEditor';
import GmailDisconnectButton from './GmailDisconnectButton';
import TeamManager from './TeamManager';
import SettingsTabs from './SettingsTabs';

export const revalidate = 0;

export default async function SettingsPage(props: { searchParams: Promise<{ gmail?: string; tab?: string }> }) {
  const searchParams = await props.searchParams;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const [{ data: profile }, { data: membership }] = await Promise.all([
    supabase
      .from('profiles')
      .select('full_name, title, role, gmail_synced_at')
      .eq('id', user!.id)
      .single(),
    supabase
      .from('workspace_members')
      .select('role')
      .eq('user_id', user!.id)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle(),
  ]);
  const canManageTeam = membership?.role === 'owner' || membership?.role === 'admin';

  // Gmail connection status depends on google_refresh_token, which is no longer
  // readable by the authenticated role (note-21 H1 fix). Read it server-side
  // only, via the service client.
  const service = createServiceClient();
  const { data: creds } = await service
    .from('profiles')
    .select('google_refresh_token')
    .eq('id', user!.id)
    .single();
  const gmailConnected = !!creds?.google_refresh_token;
  const gmailStatus = searchParams.gmail;
  const activeTab = searchParams.tab ?? 'general';
  const headerList = await headers();
  const gmailCallbackUri = googleCallbackUri(requestPublicOrigin({
    host: headerList.get('host'),
    forwardedHost: headerList.get('x-forwarded-host'),
    forwardedProto: headerList.get('x-forwarded-proto'),
    appUrl: process.env.NEXT_PUBLIC_APP_URL,
  }));

  return (
    <div className="mx-auto w-full max-w-[1100px] px-7 pb-20 pt-6">
      <h1 className="text-[28px] font-medium leading-tight mb-2" style={{ color: 'var(--text)' }}>Settings</h1>
      <p className="text-[13.5px] mb-6" style={{ color: 'var(--text-muted)' }}>
        Manage your account, estimating defaults, integrations, and team
      </p>

      {/* Status toasts */}
      {gmailStatus === 'connected' && (
        <div
          className="mb-4 text-[13px] rounded px-4 py-3 font-medium"
          style={{ background: 'var(--ok-soft)', color: 'var(--ok)', border: '1px solid var(--ok)' }}
        >
          Gmail connected successfully
        </div>
      )}
      {gmailStatus === 'error' && (
        <div
          className="mb-4 text-[13px] rounded px-4 py-3 font-medium"
          style={{ background: 'var(--bad-soft)', color: 'var(--bad)', border: '1px solid var(--bad)' }}
        >
          Gmail connection failed. Check your Google Cloud credentials and try again.
        </div>
      )}
      {gmailStatus === 'not_configured' && (
        <div
          className="mb-4 text-[13px] rounded px-4 py-3 font-medium"
          style={{ background: 'var(--bad-soft)', color: 'var(--bad)', border: '1px solid var(--bad)' }}
        >
          Gmail is not configured on this deployment. Set the Cloudflare Worker secrets GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, add {gmailCallbackUri} as an authorized redirect URI in Google Cloud Console, then try Connect Gmail again.
        </div>
      )}

      {/* Tabs */}
      <div className="mb-6 flex gap-1 border-b" style={{ borderColor: 'var(--border)' }}>
        {[
          { id: 'general', label: 'General' },
          { id: 'estimating', label: 'Estimating' },
          { id: 'integrations', label: 'Integrations' },
          { id: 'team', label: 'Team' },
          { id: 'notifications', label: 'Notifications' },
        ].map(t => (
          <Link
            key={t.id}
            href={`/settings${t.id === 'general' ? '' : `?tab=${t.id}`}`}
            scroll={false}
            className="-mb-px inline-flex items-center border-b-2 px-4 py-2.5 text-[13px] transition-colors"
            style={{
              color: activeTab === t.id ? 'var(--text)' : 'var(--text-muted)',
              borderColor: activeTab === t.id ? 'var(--orange)' : 'transparent',
              fontWeight: activeTab === t.id ? 500 : 400,
            }}
          >
            {t.label}
          </Link>
        ))}
      </div>

      {/* Tab content */}
      {activeTab === 'general' && (
        <div className="space-y-6">
          <div className="card p-6">
            <ProfileEditor
              userId={user!.id}
              initialName={profile?.full_name ?? null}
              initialTitle={profile?.title ?? null}
              initialRole={profile?.role ?? 'estimator'}
              email={user!.email ?? ''}
            />
          </div>

          <div className="card p-6">
            <h2 className="card-title mb-1">Company on proposals</h2>
            <p className="mb-4 text-[12.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              This is the name, location, and signature that print on estimates and proposals.
            </p>
            <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {([
                ['Company', BRAND.companyName],
                ['Location', BRAND.location],
                ['Signature', BRAND.contactName],
                ['Email', BRAND.contactEmail],
              ] as const).map(([label, value]) => (
                <div key={label}>
                  <dt className="label-mono mb-1">{label}</dt>
                  <dd className="text-[13px]" style={{ color: 'var(--text)' }}>{value}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      )}

      {activeTab === 'estimating' && (
        <SettingsTabs />
      )}

      {activeTab === 'integrations' && (
        <div className="card p-6">
          <h2 className="card-title mb-4">Integrations</h2>
          <div className="space-y-3">
            {/* Gmail */}
            <div className="flex items-center justify-between p-4 rounded" style={{ border: '1px solid var(--border)' }}>
              <div>
                <p className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>Gmail</p>
                <p className="text-[12px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                  Scan inbox for bids, send proposals, sync contacts
                </p>
                {gmailConnected && profile?.gmail_synced_at && (
                  <p className="text-[11px] mt-1" style={{ color: 'var(--text-subtle)' }}>
                    Last synced: {new Date(profile.gmail_synced_at).toLocaleString()}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0 ml-4">
                {gmailConnected ? (
                  <>
                    <span
                      className="text-[11px] font-bold px-2.5 py-1 rounded"
                      style={{ background: 'var(--ok-soft)', color: 'var(--ok)' }}
                    >
                      Connected
                    </span>
                    <Link
                      href="/api/auth/google"
                      className="text-[12px] font-semibold underline transition-colors"
                      style={{ color: 'var(--text-subtle)' }}
                    >
                      Reconnect
                    </Link>
                    <GmailDisconnectButton />
                  </>
                ) : (
                  <Link href="/api/auth/google" className="btn btn-primary btn-sm">
                    Connect Gmail
                  </Link>
                )}
              </div>
            </div>

            {/* AI providers */}
            <div className="flex items-center justify-between p-4 rounded" style={{ border: '1px solid var(--border)' }}>
              <div>
                <p className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>OpenRouter</p>
                <p className="text-[12px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                  Default provider. Used for large plan sets and for plan search when Gemini grounding is not selected. If this account has no credit, those runs stop and point at Upload Project.
                </p>
              </div>
              <span
                className="text-[11px] font-bold px-2.5 py-1 rounded shrink-0"
                style={process.env.OPENROUTER_API_KEY
                  ? { background: 'var(--ok-soft)', color: 'var(--ok)' }
                  : { background: 'var(--warn-soft)', color: 'var(--warn)' }}
              >
                {process.env.OPENROUTER_API_KEY ? 'Key on file' : 'Needs API Key'}
              </span>
            </div>
            <div className="flex items-center justify-between p-4 rounded" style={{ border: '1px solid var(--border)' }}>
              <div>
                <p className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>Google Gemini</p>
                <p className="text-[12px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                  Text features, takeoff of plan sets up to 6 MB, and plan-search grounding. Set GEMINI_API_KEY on the Worker. Larger plan sets stay on OpenRouter.
                </p>
              </div>
              <span
                className="text-[11px] font-bold px-2.5 py-1 rounded"
                style={process.env.GEMINI_API_KEY
                  ? { background: 'var(--ok-soft)', color: 'var(--ok)' }
                  : { background: 'var(--warn-soft)', color: 'var(--warn)' }}
              >
                {process.env.GEMINI_API_KEY ? 'Connected' : 'Needs API Key'}
              </span>
            </div>
            <div className="flex items-center justify-between p-4 rounded" style={{ border: '1px solid var(--border)' }}>
              <div>
                <p className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>Nous Portal</p>
                <p className="text-[12px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                  Optional. Text features only (extraction, narration, proposals). Set NOUS_API_KEY.
                </p>
              </div>
              <span
                className="text-[11px] font-bold px-2.5 py-1 rounded"
                style={process.env.NOUS_API_KEY
                  ? { background: 'var(--ok-soft)', color: 'var(--ok)' }
                  : { background: 'var(--warn-soft)', color: 'var(--warn)' }}
              >
                {process.env.NOUS_API_KEY ? 'Connected' : 'Needs API Key'}
              </span>
            </div>

            <div className="p-4 rounded" style={{ border: '1px solid var(--border)', background: 'var(--surface-2)' }}>
              <p className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>PlanHub and Procore</p>
              <p className="text-[12px] mt-1 leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                On the roadmap. Invitations come in today through Gmail or by pasting the email or a link on Bids → Paste / Link. A bid can still record which room it came from.
              </p>
            </div>
          </div>

          {/* Gmail setup instructions */}
          {!gmailConnected && (
            <div
              className="mt-5 rounded p-4 text-[12px]"
              style={{ background: 'var(--info-soft)', border: '1px solid var(--info-soft)', color: 'var(--info)' }}
            >
              <p className="font-bold mb-1">To connect Gmail:</p>
              <ol className="list-decimal list-inside space-y-1" style={{ color: 'var(--text-2)' }}>
                <li>Create a Google Cloud project and enable the Gmail API</li>
                <li>Create OAuth 2.0 credentials (Web application type)</li>
                <li>
                  Add this callback as an authorized redirect URI:
                  <span className="mt-1 block font-mono break-all" style={{ color: 'var(--text)' }}>{gmailCallbackUri}</span>
                </li>
                <li>
                  Set the Cloudflare Worker secrets GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET
                  (<span className="font-mono">npx wrangler secret put</span>, or the Worker dashboard → Settings → Variables and Secrets).
                  GOOGLE_REDIRECT_URI is optional.
                </li>
              </ol>
            </div>
          )}
        </div>
      )}

      {activeTab === 'team' && (
        <div className="card p-6">
          {canManageTeam ? (
            <TeamManager currentUserId={user!.id} />
          ) : (
            <div className="text-center py-8">
              <p className="text-[14px] font-medium" style={{ color: 'var(--text-muted)' }}>
                Team management is available to admins only
              </p>
              <p className="text-[12px] mt-1" style={{ color: 'var(--text-subtle)' }}>
                Contact your admin to manage team members and roles
              </p>
            </div>
          )}
        </div>
      )}

      {activeTab === 'notifications' && (
        <div className="card p-6">
          <h2 className="card-title mb-2">Notifications</h2>
          <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            The bell in the top bar shows new bids as they are imported. Email digests and deadline alerts are not sent yet — due dates within three days are flagged on the dashboard and the bids list instead.
          </p>
        </div>
      )}
    </div>
  );
}
