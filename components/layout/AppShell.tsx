import { createClient } from '@/lib/supabase/server';
import { getDaysLeft } from '@/lib/utils';
import type { Bid } from '@/lib/types';
import { BackgroundJobsProvider } from '@/components/jobs/BackgroundJobsProvider';
import Sidebar from './Sidebar';
import ShellFrame from './ShellFrame';
import Topbar from './Topbar';

interface AppShellProps {
  userEmail?: string;
  userName?: string;
  userTitle?: string;
  children: React.ReactNode;
}

export default async function AppShell({ userEmail, userName, userTitle, children }: AppShellProps) {
  const supabase = await createClient();
  const [{ data: bids }, { data: estimates }, { data: proposals }] = await Promise.all([
    supabase.from('bids').select('id, status, bid_due_date'),
    supabase.from('estimates').select('id, status').eq('status', 'Draft'),
    supabase.from('proposals').select('id, status').eq('status', 'Draft'),
  ]);

  const list = (bids ?? []) as Pick<Bid, 'id' | 'status' | 'bid_due_date'>[];
  const active = list.filter(b => !['Won', 'Lost', 'Declined', 'Expired'].includes(b.status));
  const urgentCount = list.filter(b => {
    const d = getDaysLeft(b.bid_due_date);
    return d != null && d >= 0 && d <= 3;
  }).length;

  // The jobs provider wraps the whole shell: long-running AI work is tracked
  // app-wide, so navigating between pages never abandons a running task.
  return (
    <BackgroundJobsProvider>
      <ShellFrame
        sidebar={
          <Sidebar
            userEmail={userEmail}
            userName={userName}
            userTitle={userTitle}
            urgentCount={urgentCount}
            bidsCount={active.length}
            estimateDraftCount={(estimates ?? []).length}
            proposalDraftCount={(proposals ?? []).length}
          />
        }
      >
        <Topbar />
        <main>{children}</main>
      </ShellFrame>
    </BackgroundJobsProvider>
  );
}
