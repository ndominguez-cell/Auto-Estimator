import { NextRequest, NextResponse } from 'next/server';
import { AI_NOT_CONFIGURED, isAiConfigured } from '@/lib/ai/openrouter';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';
import { enforceRateLimit, RATE_PRESETS } from '@/lib/ratelimit';
import {
  ImportError,
  MAX_PASTE_CHARS,
  extractBidFromText,
  fetchPageText,
} from '@/lib/bid-extract';
import {
  classifyPastedContent,
  coerceUrl,
  findDuplicateBids,
  normalizeBidDraft,
} from '@/lib/bid-import.mjs';
import { workspaceAiModel } from '@/lib/ai-model-settings';

export const runtime = 'nodejs'; // fetchPageText resolves DNS before every hop
export const maxDuration = 60;

/**
 * Drop-in import: paste an email, a chunk of a web page, or a URL, and get back
 * a reviewable bid draft.
 *
 * This route NEVER writes a bid. It returns a draft the estimator confirms on
 * screen, and the confirmed draft is created through POST /api/bids like any
 * other bid — so there is exactly one write path, with one set of validators.
 */
export async function POST(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;
  const workspaceId = auth.workspaceId!;

  if (!isAiConfigured()) {
    return NextResponse.json({ error: AI_NOT_CONFIGURED }, { status: 500 });
  }

  const supabase = createServiceClient();
  const limited = await enforceRateLimit(supabase, {
    userId: auth.user!.id,
    workspaceId,
    route: 'bid-import',
    rules: RATE_PRESETS.lightAI,
  });
  if (limited) return limited;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const content = typeof body.content === 'string' ? body.content.trim() : '';
  const explicitUrl = typeof body.url === 'string' ? body.url.trim() : '';

  if (!content && !explicitUrl) {
    return NextResponse.json({ error: 'Paste an email, some page text, or a link to import.' }, { status: 400 });
  }
  if (content.length > MAX_PASTE_CHARS) {
    return NextResponse.json(
      { error: `That is a lot of text (${content.length.toLocaleString()} characters). Paste just the invitation, up to ${MAX_PASTE_CHARS.toLocaleString()} characters.` },
      { status: 413 },
    );
  }

  // A pasted blob that is nothing but a link is a link, not text to read.
  const url = coerceUrl(explicitUrl) ?? (content ? coerceUrl(content) : null);
  if (explicitUrl && !url) {
    return NextResponse.json({ error: 'That does not look like a valid http(s) link.' }, { status: 400 });
  }

  const today = new Date().toISOString().slice(0, 10);

  try {
    let text = content;
    let kind: 'email' | 'paste' | 'webpage' = classifyPastedContent(content) === 'email' ? 'email' : 'paste';
    let fetched: { url: string; title: string | null; chars: number } | null = null;
    let links: string[] = [];

    if (url) {
      const page = await fetchPageText(url);
      text = page.title ? `${page.title}\n\n${page.text}` : page.text;
      kind = 'webpage';
      links = page.links;
      fetched = { url: page.url, title: page.title, chars: page.text.length };
    }

    if (text.replace(/\s/g, '').length < 30) {
      return NextResponse.json(
        { error: 'There was not enough text to read. Paste the full invitation.' },
        { status: 400 },
      );
    }

    const { extracted, model, failure } = await extractBidFromText({
      text,
      kind,
      today,
      sourceUrl: fetched?.url ?? null,
      links,
      model: await workspaceAiModel(supabase, workspaceId, 'extraction'),
    });

    if (!extracted) {
      const error = failure === 'truncated'
        ? 'The model ran out of room before it finished reading that. Try again.'
        : 'Could not read a bid out of that. Try pasting more of the email, or enter it manually.';
      return NextResponse.json({ error }, { status: 422 });
    }

    const { draft, warnings, missing, isBid, confidence } = normalizeBidDraft(extracted, {
      today,
      defaultSource: url ? 'Web' : 'Paste',
      fallbackLink: fetched?.url ?? null,
    });

    // Warn before a second copy of a job gets created, not after.
    const { data: existing } = await supabase
      .from('bids')
      .select('id, project_name, gc_name, bid_due_date, status')
      .eq('workspace_id', workspaceId)
      .order('created_at', { ascending: false })
      .limit(400);
    const duplicates = findDuplicateBids(existing ?? [], draft);

    return NextResponse.json({
      draft,
      is_bid: isBid,
      confidence,
      warnings,
      missing,
      duplicates,
      fetched,
      model,
    });
  } catch (err: unknown) {
    if (err instanceof ImportError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    const message = err instanceof Error ? err.message : 'Import failed';
    console.error('[bid-import] failed:', message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
