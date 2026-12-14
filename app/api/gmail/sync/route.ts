import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';
import { chargeRateLimit, releaseRateLimit, RATE_PRESETS } from '@/lib/ratelimit';
import { getValidAccessToken, gmailFetch } from '@/lib/gmail';
import { parseFromHeader } from '@/lib/gmail-message.mjs';

export const maxDuration = 60;


export async function POST(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;
  const user = auth.user;
  const workspaceId = auth.workspaceId;

  const serviceClient = createServiceClient();
  const charged = await chargeRateLimit(serviceClient, { userId: user.id, workspaceId, route: 'gmail-sync', rules: RATE_PRESETS.gmailScan });
  if (charged.response) return charged.response;

  // Refund the charge if we fail before any extraction. A missing OAuth
  // client or a dead refresh token must not lock the next sync.
  let billed = false;
  try {
    const accessToken = await getValidAccessToken(user.id);

    // List recent bid-related emails
    const listRes = await gmailFetch(
      accessToken,
      '/messages?q=subject:(bid+OR+estimate+OR+proposal+OR+quote)&maxResults=20'
    );
    if (!listRes.ok) throw new Error('Failed to list Gmail messages');
    const listData = await listRes.json();
    const messages: { id: string }[] = listData.messages ?? [];
    billed = true;

    // GC details the bid scan already extracted, keyed by Gmail thread.
    const { data: bidRows } = await serviceClient
      .from('bids')
      .select('thread_id, gc_name, gc_email, gc_contact_phone')
      .eq('workspace_id', workspaceId)
      .not('thread_id', 'is', null)
      .limit(1000);
    const bidsByThread = new Map<string, { gc_name: string | null; gc_email: string | null; gc_contact_phone: string | null }>();
    for (const row of bidRows ?? []) {
      if (row.thread_id) bidsByThread.set(row.thread_id as string, row as never);
    }

    let contactsFound = 0;
    const conversationsInserted: string[] = [];

    for (const msg of messages) {
      const msgRes = await gmailFetch(accessToken, `/messages/${msg.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`);
      if (!msgRes.ok) continue;
      const msgData = await msgRes.json();

      const headers: { name: string; value: string }[] = msgData.payload?.headers ?? [];
      const fromHeader = headers.find(h => h.name === 'From')?.value ?? '';
      const subject = headers.find(h => h.name === 'Subject')?.value ?? '';
      const dateHeader = headers.find(h => h.name === 'Date')?.value ?? '';
      const snippet: string = msgData.snippet ?? '';
      const threadId: string = msgData.threadId ?? msg.id;
      const internalDate = msgData.internalDate
        ? new Date(parseInt(msgData.internalDate)).toISOString()
        : dateHeader ? new Date(dateHeader).toISOString() : new Date().toISOString();

      // Skip if we already have this conversation
      const { data: existing } = await serviceClient
        .from('conversations')
        .select('id')
        .eq('gmail_thread_id', threadId)
        .eq('workspace_id', workspaceId)
        .limit(1)
        .maybeSingle();
      if (existing) continue;

      // No model call: the sender comes from the From header, and when this
      // thread already became a bid the bid scan has extracted the GC contact
      // from the same email, so reuse it instead of paying to read it again.
      const sender = parseFromHeader(fromHeader);
      const bid = bidsByThread.get(threadId);
      const bidIsSender = !!bid && !!sender.email && bid.gc_email?.toLowerCase() === sender.email;
      const contactInfo = {
        first_name: sender.first_name,
        last_name: sender.last_name,
        email: sender.email,
        phone: bidIsSender ? (bid?.gc_contact_phone ?? null) : null,
        title: null as string | null,
        company_name: bid?.gc_name ?? null,
        company_type: 'GC',
      };

      let companyId: string | null = null;
      let contactId: string | null = null;

      // Upsert company if we have a name
      if (contactInfo.company_name) {
        const { data: company } = await serviceClient
          .from('companies')
          .upsert(
            { workspace_id: workspaceId, name: contactInfo.company_name, type: contactInfo.company_type ?? 'GC' },
            { onConflict: 'workspace_id,name' }
          )
          .select('id')
          .single();
        companyId = company?.id ?? null;
      }

      // Upsert contact if we have enough info
      if (contactInfo.first_name && contactInfo.email) {
        const { data: contact } = await serviceClient
          .from('contacts')
          .upsert({
            workspace_id: workspaceId,
            first_name: contactInfo.first_name,
            last_name: contactInfo.last_name,
            email: contactInfo.email,
            phone: contactInfo.phone,
            title: contactInfo.title,
            company_id: companyId,
            source: 'gmail',
          }, { onConflict: 'workspace_id,email' })
          .select('id')
          .single();
        contactId = contact?.id ?? null;
        contactsFound++;
      }

      // Save conversation record
      await serviceClient.from('conversations').insert({
        workspace_id: workspaceId,
        contact_id: contactId,
        gmail_thread_id: threadId,
        subject,
        snippet,
        direction: 'inbound',
        date: internalDate,
      });
      conversationsInserted.push(threadId);
    }

    // Update last sync time
    await serviceClient.from('profiles').update({ gmail_synced_at: new Date().toISOString() }).eq('id', user.id);

    return NextResponse.json({ success: true, synced: conversationsInserted.length, contacts_found: contactsFound });
  } catch (err: unknown) {
    if (!billed) {
      await releaseRateLimit(serviceClient, charged.chargeId).catch((releaseError) => {
        console.error('[gmail-sync] rate-limit release failed:', releaseError);
      });
    }
    const message = err instanceof Error ? err.message : 'Sync failed';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
