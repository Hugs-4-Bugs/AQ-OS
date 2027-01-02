// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/PATCH /api/social/drafts/[id] (NEW-03)
//
// GET: fetch one draft (tenant-scoped).
// PATCH: action-based transitions, every one human-controlled:
//   { action: 'update', content }   — edit content (revision history kept)
//   { action: 'submit' }             — request human approval
//   { action: 'review', approved, note } — approve/reject (the human gate)
//   { action: 'handoff', note }     — mark the approved draft handed off
//
// There is NO publish action — AcquisitionOS does not publish to
// LinkedIn/Instagram; handoff means the user acts manually.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  getSocialDraft,
  updateSocialDraftContent,
  submitSocialDraftForApproval,
  reviewSocialDraft,
  markSocialDraftHandedOff,
} from '@/lib/social/social-draft-service';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { id } = await context.params;
    const draft = await getSocialDraft(id, user.id);
    if (!draft) {
      return NextResponse.json({ error: 'Draft not found.' }, { status: 404 });
    }
    return NextResponse.json({ draft });
  });
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { id } = await context.params;
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    const action = typeof body.action === 'string' ? body.action : '';

    if (action === 'update') {
      if (typeof body.content !== 'string') {
        return NextResponse.json({ error: 'content is required for update.' }, { status: 400 });
      }
      const result = await updateSocialDraftContent({ draftId: id, userId: user.id, content: body.content });
      if (!result.ok) {
        return NextResponse.json({ error: result.error, code: result.code }, { status: result.code === 'not_found' ? 404 : 400 });
      }
      return NextResponse.json({ draft: result.draft });
    }

    if (action === 'submit') {
      const result = await submitSocialDraftForApproval(id, user.id);
      if (!result.ok) {
        return NextResponse.json({ error: result.error, code: result.code }, { status: result.code === 'not_found' ? 404 : 409 });
      }
      return NextResponse.json({ draft: result.draft });
    }

    if (action === 'review') {
      if (typeof body.approved !== 'boolean') {
        return NextResponse.json({ error: 'approved (boolean) is required for review.' }, { status: 400 });
      }
      const result = await reviewSocialDraft({
        draftId: id,
        reviewerId: user.id,
        approved: body.approved,
        note: typeof body.note === 'string' ? body.note : undefined,
      });
      if (!result.ok) {
        return NextResponse.json({ error: result.error, code: result.code }, { status: result.code === 'not_found' ? 404 : 409 });
      }
      return NextResponse.json({ draft: result.draft });
    }

    if (action === 'handoff') {
      const result = await markSocialDraftHandedOff(
        id,
        user.id,
        typeof body.note === 'string' ? body.note : undefined
      );
      if (!result.ok) {
        return NextResponse.json({ error: result.error, code: result.code }, { status: result.code === 'not_found' ? 404 : 409 });
      }
      return NextResponse.json({ draft: result.draft });
    }

    return NextResponse.json(
      { error: 'action must be one of: update, submit, review, handoff.' },
      { status: 400 }
    );
  });
}
