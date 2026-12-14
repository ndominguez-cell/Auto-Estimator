import { AiError } from '@/lib/ai/openrouter';
import { insertBidWithId } from '@/lib/bid-id';
import { extractBidFromText } from '@/lib/bid-extract';
import { workspaceAiModel } from '@/lib/ai-model-settings';
import { normalizeBidDraft } from '@/lib/bid-import.mjs';
import { getValidAccessToken, gmailFetch } from '@/lib/gmail';
import {
  BID_KEYWORD_QUERY,
  KEYWORD_LOOKAHEAD,
  KEYWORD_SCAN_LIMIT,
  LABELED_SCAN_LIMIT,
  LABELED_WINDOW_QUERY,
  PROJECTS_TO_BID_LABEL,
  classifyDocument,
  describeExtractionThrow,
  describeGmailScan,
  extractEmailContent,
  extractionFailureReason,
  extractionPaceMs,
  findLabelId,
  findSameProjectBid,
  listDocumentAttachments,
  mergeBidPatch,
  noteExtractionError,
  selectScanTargets,
} from '@/lib/gmail-message.mjs';
import { JobFailure, type ServiceClient } from '@/lib/jobs';
import { releaseRateLimit } from '@/lib/ratelimit';

/**
 * Gmail bid detection, lifted out of the API route so it can run as a
 * background job. The PROJECTS TO BID label is read first (its own cap), then
 * up to 60 keyword matches that the label did not already include.
 *
 * The extraction itself is shared with the paste/URL importer
 * (`lib/bid-extract.ts` + `lib/bid-import.mjs`) so the two ways a bid enters the
 * system can never drift into reading different things out of the same
 * invitation.
 */

interface KnownBid {
  id: string;
  thread_id?: string | null;
  project_name?: string | null;
  archived_at?: string | null;
  email_received?: string | null;
  notes?: string | null;
  trades?: string[] | null;
  bid_due_date?: string | null;
  bid_due_time?: string | null;
  [key: string]: unknown;
}

interface FailureRecord {
  message_id: string;
  subject: string;
  reason: string;
}

const FAILURES_KEPT = 25;

export async function runGmailDetectBids(
  service: ServiceClient,
  {
    workspaceId,
    userId,
    rateLimitChargeId = null,
    jobId = null,
  }: { workspaceId: string; userId: string; rateLimitChargeId?: string | null; jobId?: string | null },
): Promise<Record<string, unknown>> {
  // The accept path charges the rate limit before this runs. A failure before
  // any model call (missing OAuth client, token refresh, Gmail list) must
  // give that charge back — otherwise one config error locks the button.
  let billed = false;
  try {
    return await scanGmailForBids(service, {
      workspaceId,
      userId,
      jobId,
      markBilled: () => { billed = true; },
    });
  } catch (error) {
    if (!billed) {
      await releaseRateLimit(service, rateLimitChargeId).catch((releaseError) => {
        console.error('[detect-bids] rate-limit release failed:', releaseError);
      });
    }
    throw error;
  }
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function touchRunningJob(service: ServiceClient, jobId: string | null, workspaceId: string) {
  if (!jobId) return;
  const { error } = await service
    .from('background_jobs')
    .update({ updated_at: new Date().toISOString() })
    .eq('id', jobId)
    .eq('workspace_id', workspaceId)
    .eq('status', 'running');
  if (error) console.error('[detect-bids] progress touch failed:', error.message);
}

async function listMessageIds(
  accessToken: string,
  {
    q,
    labelIds = [],
    limit,
    skip,
    lookahead,
  }: {
    q: string;
    labelIds?: string[];
    limit: number;
    skip?: Set<string>;
    lookahead: number;
  },
): Promise<string[]> {
  const ids: string[] = [];
  const seen = new Set<string>();
  let pageToken: string | undefined;
  let looked = 0;
  while (ids.length < limit && looked < lookahead) {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    params.set('maxResults', String(Math.min(100, Math.max(1, lookahead - looked))));
    if (pageToken) params.set('pageToken', pageToken);
    for (const labelId of labelIds) params.append('labelIds', labelId);
    const res = await gmailFetch(accessToken, `/messages?${params.toString()}`);
    if (!res.ok) {
      if (looked === 0) throw new JobFailure('Failed to list Gmail messages');
      console.error('[detect-bids] Gmail list page failed:', res.status);
      break;
    }
    const data = await res.json();
    const messages: { id?: string }[] = data.messages ?? [];
    if (!messages.length) break;
    for (const message of messages) {
      looked++;
      if (!message?.id || seen.has(message.id)) continue;
      seen.add(message.id);
      if (skip?.has(message.id)) continue;
      ids.push(message.id);
      if (ids.length >= limit || looked >= lookahead) break;
    }
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return ids;
}

async function findProjectsToBidLabelId(accessToken: string): Promise<string | null> {
  const res = await gmailFetch(accessToken, '/labels');
  if (!res.ok) {
    console.error('[detect-bids] could not list Gmail labels:', res.status);
    return null;
  }
  const data = await res.json();
  return findLabelId(data.labels, PROJECTS_TO_BID_LABEL);
}

async function scanGmailForBids(
  service: ServiceClient,
  {
    workspaceId,
    userId,
    jobId,
    markBilled,
  }: { workspaceId: string; userId: string; jobId: string | null; markBilled: () => void },
): Promise<Record<string, unknown>> {
  const accessToken = await getValidAccessToken(userId);
  // Resolved once per scan rather than per message: it cannot change mid-run,
  // and a long scan should not re-read the workspace row for every message.
  const extractionModel = await workspaceAiModel(service, workspaceId, 'extraction');
  const paceMs = extractionPaceMs(extractionModel);

  let listed = false;
  let labelId: string | null = null;
  let labeledIds: string[] = [];
  try {
    labelId = await findProjectsToBidLabelId(accessToken);
    if (labelId) {
      labeledIds = await listMessageIds(accessToken, {
        q: LABELED_WINDOW_QUERY,
        labelIds: [labelId],
        limit: LABELED_SCAN_LIMIT,
        lookahead: LABELED_SCAN_LIMIT,
      });
      listed = true;
    } else {
      console.log(`[detect-bids] Gmail label "${PROJECTS_TO_BID_LABEL}" was not found; scanning keywords only.`);
    }
  } catch (error) {
    console.error('[detect-bids] labeled scan failed:', error instanceof Error ? error.message : error);
  }

  let keywordIds: string[] = [];
  try {
    keywordIds = await listMessageIds(accessToken, {
      q: BID_KEYWORD_QUERY,
      limit: KEYWORD_SCAN_LIMIT,
      skip: new Set(labeledIds),
      lookahead: KEYWORD_LOOKAHEAD,
    });
    listed = true;
  } catch (error) {
    if (!listed) {
      throw error instanceof JobFailure ? error : new JobFailure('Failed to list Gmail messages');
    }
    console.error('[detect-bids] keyword scan failed:', error instanceof Error ? error.message : error);
  }
  if (!listed) throw new JobFailure('Failed to list Gmail messages');

  const targets = selectScanTargets(labeledIds, keywordIds);
  // Listing succeeded. From here the loop may call the extraction model, so
  // the rate-limit charge sticks even if a later message fails.
  markBilled();

  if (!targets.length) {
    const message = describeGmailScan({ scanned: 0 });
    return {
      detected: 0,
      updated: 0,
      not_a_bid: 0,
      failed: 0,
      already_imported: 0,
      documents_saved: 0,
      scanned: 0,
      listed: 0,
      stopped_reason: null,
      failures: [],
      message,
    };
  }

  const { data: existingRows, error: existingErr } = await service
    .from('bids')
    .select('id, thread_id, project_name, gc_name, bid_due_date, bid_due_time, address, city, state, gc_email, gc_contact_name, gc_contact_phone, submit_to, scope, trades, plans_link, notes, proposed_start_date, source, email_received, archived_at')
    .eq('workspace_id', workspaceId)
    .order('created_at', { ascending: false })
    .limit(500);
  if (existingErr) console.error('[detect-bids] could not load bids for dedupe:', existingErr.message);

  const { data: threadRows, error: threadErr } = await service
    .from('conversations')
    .select('gmail_thread_id')
    .eq('workspace_id', workspaceId)
    .not('gmail_thread_id', 'is', null)
    .limit(5000);
  if (threadErr) console.error('[detect-bids] could not load imported threads:', threadErr.message);

  const knownBids: KnownBid[] = (existingRows ?? []) as KnownBid[];
  const knownThreads = new Set<string>();
  for (const bid of knownBids) {
    if (bid.thread_id) knownThreads.add(bid.thread_id);
  }
  for (const row of threadRows ?? []) {
    if (row.gmail_thread_id) knownThreads.add(row.gmail_thread_id);
  }
  const docNames = new Map<string, Set<string>>();

  let detected = 0;
  let updated = 0;
  let notABid = 0;
  let failed = 0;
  let alreadyImported = 0;
  let documentsSaved = 0;
  let scanned = 0;
  let rateLimitStreak = 0;
  let stopped: 'payment_required' | 'rate_limited' | null = null;
  let lastExtractionAt = 0;
  const failures: FailureRecord[] = [];

  function recordFailure(messageId: string, subject: string, reason: string) {
    failed++;
    const entry = {
      message_id: messageId,
      subject: subject.replace(/\s+/g, ' ').trim().slice(0, 200),
      reason: reason.replace(/\s+/g, ' ').trim().slice(0, 300),
    };
    console.error(`[detect-bids] failed ${entry.message_id} (${entry.subject || 'no subject'}): ${entry.reason}`);
    if (failures.length < FAILURES_KEPT) failures.push(entry);
  }

  for (const target of targets) {
    scanned++;
    if (jobId && scanned % 5 === 0) await touchRunningJob(service, jobId, workspaceId);

    const msgRes = await gmailFetch(accessToken, `/messages/${target.id}?format=full`);
    if (!msgRes.ok) {
      recordFailure(target.id, '', `Gmail returned HTTP ${msgRes.status} for this message.`);
      continue;
    }
    const msgData = await msgRes.json();
    const headers: { name: string; value: string }[] = msgData.payload?.headers ?? [];
    const subject = headers.find(h => h.name === 'Subject')?.value ?? '';
    const fromHeader = headers.find(h => h.name === 'From')?.value ?? '';
    const threadId: string = msgData.threadId ?? target.id;
    const internalDate = msgData.internalDate
      ? new Date(parseInt(msgData.internalDate, 10)).toISOString()
      : new Date().toISOString();
    const emailDate = internalDate.split('T')[0];
    const labelled = target.labelled || (!!labelId && (msgData.labelIds ?? []).includes(labelId));

    if (threadId && knownThreads.has(threadId)) {
      alreadyImported++;
      continue;
    }

    const content = extractEmailContent(msgData.payload);
    const emailText = `From: ${fromHeader}\nSubject: ${subject}\n\n${content.text}`;

    if (paceMs > 0) {
      const wait = lastExtractionAt + paceMs - Date.now();
      if (wait > 0) await sleep(wait);
    }
    lastExtractionAt = Date.now();

    let extracted: Record<string, unknown> | null = null;
    let failure: 'truncated' | 'unparseable' | null = null;
    try {
      ({ extracted, failure } = await extractBidFromText({
        text: emailText,
        kind: 'email',
        today: emailDate,
        links: content.links,
        presumedBid: labelled,
        model: extractionModel,
      }));
    } catch (error) {
      const status = error instanceof AiError ? error.status : undefined;
      recordFailure(target.id, subject, describeExtractionThrow(error));
      const next = noteExtractionError(rateLimitStreak, status);
      rateLimitStreak = next.rateLimitStreak;
      if (next.stop === 'payment_required' || next.stop === 'rate_limited') {
        stopped = next.stop;
        console.error(`[detect-bids] stopped early: ${stopped}`);
        break;
      }
      continue;
    }

    if (failure || !extracted) {
      recordFailure(target.id, subject, extractionFailureReason(failure));
      rateLimitStreak = 0;
      continue;
    }
    rateLimitStreak = 0;

    const { draft, isBid } = normalizeBidDraft(extracted, {
      today: emailDate,
      defaultSource: 'Gmail',
    });
    if (!isBid) {
      notABid++;
      continue;
    }

    const same = findSameProjectBid(knownBids, draft);
    if (same) {
      const patch = mergeBidPatch(same, draft, { incomingOn: emailDate, subject });
      if (Object.keys(patch).length) {
        const { error: updErr } = await service
          .from('bids')
          .update(patch)
          .eq('id', same.id)
          .eq('workspace_id', workspaceId);
        if (updErr) {
          recordFailure(target.id, subject, `Could not update the existing bid: ${updErr.message}`);
          continue;
        }
        Object.assign(same, patch);
      }
      if (threadId) knownThreads.add(threadId);
      await recordConversation(service, {
        workspaceId, bidId: same.id, threadId, subject, snippet: msgData.snippet, internalDate,
      });
      documentsSaved += await storeAttachments(service, {
        accessToken, workspaceId, userId, bidId: same.id, messageId: target.id, payload: msgData.payload, docNames,
      });
      updated++;
      continue;
    }

    const { data: inserted, error: insErr } = await insertBidWithId(service, {
      workspaceId,
      fields: {
        ...draft,
        thread_id: threadId,
        email_received: emailDate,
        project_name: draft.project_name || 'Untitled Project',
      },
    });
    if (insErr || !inserted) {
      recordFailure(target.id, subject, `Could not save the bid: ${insErr || 'insert failed'}`);
      continue;
    }
    const bidId = inserted.id as string;
    const created: KnownBid = {
      ...draft,
      id: bidId,
      thread_id: threadId,
      email_received: emailDate,
      project_name: draft.project_name || 'Untitled Project',
      archived_at: null,
    };
    knownBids.unshift(created);
    if (threadId) knownThreads.add(threadId);

    await recordConversation(service, {
      workspaceId, bidId, threadId, subject, snippet: msgData.snippet, internalDate,
    });
    documentsSaved += await storeAttachments(service, {
      accessToken, workspaceId, userId, bidId, messageId: target.id, payload: msgData.payload, docNames,
    });
    detected++;
  }

  const message = describeGmailScan({
    scanned,
    detected,
    updated,
    notABid,
    failed,
    documentsSaved,
    alreadyImported,
    stopped,
  });
  if (failed > 0 || stopped) console.error(`[detect-bids] ${message}`);
  else console.log(`[detect-bids] ${message}`);

  return {
    detected,
    updated,
    not_a_bid: notABid,
    failed,
    already_imported: alreadyImported,
    documents_saved: documentsSaved,
    scanned,
    listed: targets.length,
    stopped_reason: stopped,
    failures,
    message,
  };
}

async function recordConversation(
  service: ServiceClient,
  {
    workspaceId, bidId, threadId, subject, snippet, internalDate,
  }: {
    workspaceId: string;
    bidId: string;
    threadId: string;
    subject: string;
    snippet?: string;
    internalDate: string;
  },
) {
  const { error } = await service.from('conversations').insert({
    workspace_id: workspaceId,
    bid_id: bidId,
    gmail_thread_id: threadId,
    subject,
    snippet: (snippet ?? '').slice(0, 500),
    direction: 'inbound',
    date: internalDate,
  });
  if (error) console.error('[detect-bids] conversation insert failed:', error.message);
}

async function storeAttachments(
  service: ServiceClient,
  {
    accessToken, workspaceId, userId, bidId, messageId, payload, docNames,
  }: {
    accessToken: string;
    workspaceId: string;
    userId: string;
    bidId: string;
    messageId: string;
    payload: unknown;
    docNames: Map<string, Set<string>>;
  },
): Promise<number> {
  const attachments = listDocumentAttachments(payload);
  if (!attachments.length) return 0;
  let names = docNames.get(bidId);
  if (!names) {
    const { data, error } = await service
      .from('documents')
      .select('name')
      .eq('workspace_id', workspaceId)
      .eq('bid_id', bidId);
    if (error) console.error('[detect-bids] document lookup failed:', error.message);
    names = new Set((data ?? []).map(row => (row.name ?? '').toLowerCase()));
    docNames.set(bidId, names);
  }
  let saved = 0;
  for (const att of attachments) {
    if (names.has(att.filename.toLowerCase())) continue;
    try {
      const attRes = await gmailFetch(
        accessToken,
        `/messages/${messageId}/attachments/${att.attachmentId}`,
      );
      if (!attRes.ok) continue;
      const attData = await attRes.json();
      if (!attData.data) continue;
      const bytes = Buffer.from(attData.data, 'base64url');
      const safeName = att.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
      const storagePath = `${workspaceId}/bids/${bidId}/${Date.now()}-${safeName}`;
      const { error: uploadError } = await service.storage
        .from('documents')
        .upload(storagePath, bytes, { contentType: att.mimeType });
      if (uploadError) continue;
      await service.from('documents').insert({
        workspace_id: workspaceId,
        bid_id: bidId,
        name: att.filename,
        type: classifyDocument(att.filename),
        storage_path: storagePath,
        file_size: bytes.length,
        mime_type: att.mimeType,
        uploaded_by: userId,
      });
      names.add(att.filename.toLowerCase());
      saved++;
    } catch (error) {
      console.error('[detect-bids] attachment failed:', att.filename, error instanceof Error ? error.message : error);
    }
  }
  return saved;
}
