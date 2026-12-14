import { NextRequest, NextResponse } from 'next/server';
import { forbidNonWriter, requireUser } from '@/lib/auth';
import { insertBidWithId } from '@/lib/bid-id';
import { pickBidFields } from '@/lib/bids';
import { acceptExternalDraft, externalImportHash } from '@/lib/external-estimate.mjs';
import { createServiceClient } from '@/lib/supabase/server';

export const maxDuration = 30;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Upload body must be an object' }, { status: 400 });
  }
  const raw = body as Record<string, unknown>;
  const idempotencyKey = raw.idempotency_key;
  if (typeof idempotencyKey !== 'string' || !UUID.test(idempotencyKey)) {
    return NextResponse.json({ error: 'A valid idempotency_key UUID is required' }, { status: 400 });
  }

  const workspaceId = auth.workspaceId!;
  const service = createServiceClient();
  const { data: workspace } = await service
    .from('workspaces')
    .select('default_markup_pct, default_margin_pct')
    .eq('id', workspaceId)
    .maybeSingle();

  const accepted = acceptExternalDraft(raw.draft, {
    markup_pct: Number(workspace?.default_markup_pct ?? 10),
    margin_pct: Number(workspace?.default_margin_pct ?? 8),
  });
  if (!accepted.ok || !accepted.draft) {
    return NextResponse.json(
      { error: 'Estimate is not ready to save', errors: accepted.errors, warnings: accepted.warnings },
      { status: 400 },
    );
  }

  const draft = accepted.draft;
  const requestedBid = typeof raw.bid_id === 'string' && raw.bid_id.trim() ? raw.bid_id.trim() : null;
  const createProject = raw.create_project === true;
  const projectInput = raw.project && typeof raw.project === 'object' && !Array.isArray(raw.project)
    ? raw.project as Record<string, unknown>
    : {};
  const projectName = (typeof projectInput.project_name === 'string' && projectInput.project_name.trim())
    ? projectInput.project_name.trim()
    : draft.project_name;
  if (!requestedBid && !createProject) {
    return NextResponse.json({ error: 'Choose an existing bid or create a new project' }, { status: 400 });
  }
  if (createProject && !projectName) {
    return NextResponse.json({ error: 'A project name is required to create a project from this upload' }, { status: 400 });
  }
  if (requestedBid && createProject) {
    return NextResponse.json({ error: 'Attach the estimate to an existing bid or create a new project, not both' }, { status: 400 });
  }

  const hash = externalImportHash(draft, {
    bid_id: requestedBid,
    create_project: createProject,
    project_name: projectName,
  });

  const { data: existing, error: existingError } = await service
    .from('estimates')
    .select('id, bid_id, takeoff')
    .eq('workspace_id', workspaceId)
    .eq('external_import_key', idempotencyKey)
    .maybeSingle();
  if (existingError) {
    if (/external_import_key/i.test(existingError.message)) {
      return NextResponse.json(
        { error: 'Apply migration 20261025120000_external_estimate_import before uploading estimates.' },
        { status: 500 },
      );
    }
    return NextResponse.json({ error: existingError.message }, { status: 500 });
  }
  if (existing) {
    const previous = existing.takeoff && typeof existing.takeoff === 'object'
      ? (existing.takeoff as { import_hash?: string }).import_hash
      : null;
    if (previous === hash) {
      return NextResponse.json({
        estimate_id: existing.id,
        bid_id: existing.bid_id,
        reused: true,
        status: 'Draft',
      });
    }
    return NextResponse.json(
      { error: 'This upload was already saved with different details. Start again to save a separate estimate.' },
      { status: 409 },
    );
  }

  if (requestedBid) {
    const { data: bid, error: bidError } = await service
      .from('bids')
      .select('id')
      .eq('id', requestedBid)
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    if (bidError || !bid) return NextResponse.json({ error: 'Bid not found in this workspace' }, { status: 400 });
  }

  let bidId = requestedBid;
  let createdBidId: string | null = null;
  if (createProject) {
    const fields = pickBidFields({
      project_name: projectName,
      gc_name: projectInput.gc_name ?? draft.project.gc_name,
      city: projectInput.city ?? draft.project.city,
      state: projectInput.state ?? draft.project.state,
      address: projectInput.address ?? draft.project.address,
      bid_due_date: projectInput.bid_due_date ?? draft.project.bid_due_date,
      scope: projectInput.scope ?? draft.project.scope,
      trades: draft.trades,
      source: 'Upload',
      notes: 'Created from an uploaded estimate.',
    });
    const inserted = await insertBidWithId(service, { workspaceId, fields });
    if (inserted.error || !inserted.data?.id) {
      return NextResponse.json({ error: inserted.error ?? 'Could not create the project' }, { status: inserted.status || 400 });
    }
    bidId = String(inserted.data.id);
    createdBidId = bidId;
  }

  const takeoff = { ...draft.takeoff, import_hash: hash };
  const { data: estimate, error: insertError } = await service
    .from('estimates')
    .insert({
      workspace_id: workspaceId,
      bid_id: bidId,
      name: draft.name,
      status: 'Draft',
      total_amount: draft.totals.grandTotal,
      markup_pct: draft.markup_pct,
      margin_pct: draft.margin_pct,
      trades: draft.trades,
      notes: draft.notes,
      ai_summary: draft.ai_summary,
      line_items: draft.line_items,
      takeoff,
      created_by: auth.user!.id,
      external_import_key: idempotencyKey,
    })
    .select('id, bid_id')
    .single();

  if (insertError || !estimate) {
    if (createdBidId) {
      await service.from('bids').delete().eq('id', createdBidId).eq('workspace_id', workspaceId);
    }
    if (insertError?.code === '23505') {
      const { data: raced } = await service
        .from('estimates')
        .select('id, bid_id, takeoff')
        .eq('workspace_id', workspaceId)
        .eq('external_import_key', idempotencyKey)
        .maybeSingle();
      const previous = raced?.takeoff && typeof raced.takeoff === 'object'
        ? (raced.takeoff as { import_hash?: string }).import_hash
        : null;
      if (raced && previous === hash) {
        return NextResponse.json({ estimate_id: raced.id, bid_id: raced.bid_id, reused: true, status: 'Draft' });
      }
      return NextResponse.json(
        { error: 'This upload was already saved with different details. Start again to save a separate estimate.' },
        { status: 409 },
      );
    }
    const message = insertError?.message ?? 'Could not save the estimate';
    if (/external_import_key/i.test(message)) {
      return NextResponse.json(
        { error: 'Apply migration 20261025120000_external_estimate_import before uploading estimates.' },
        { status: 500 },
      );
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }

  return NextResponse.json({
    estimate_id: estimate.id,
    bid_id: estimate.bid_id,
    reused: false,
    status: 'Draft',
    warnings: accepted.warnings,
  }, { status: 201 });
}
