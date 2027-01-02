// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/social/external-actions (NEW-03, #230)
//
// GET: list external action records (workspace members; filterable).
// POST: REQUEST an external action for an APPROVED draft
//   { draftId, actionType: publish|message|follow, connectionId?,
//     notes?, scheduledFor? (ISO future timestamp), mediaUrl? (http(s),
//     Instagram publishing) }
// The request records 'pending_approval' only — approval (owner/admin)
// and execution are separate, governed steps. Execution publishes only
// through a real, connected provider account with explicit approvals;
// otherwise it refuses honestly (see SOCIAL_PUBLISHING_BLOCKER).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  listExternalActions,
  requestExternalAction,
} from '@/lib/social/external-action-service';

const httpStatusFor = (code: string): number => {
  switch (code) {
    case 'not_found':
      return 404;
    case 'forbidden':
      return 403;
    case 'conflict':
      return 409;
    case 'rate_limited':
      return 429;
    default:
      return 400;
  }
};

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const { searchParams } = new URL(request.url);
    const result = await listExternalActions({
      user: { id: user.id, orgId: user.orgId },
      status: searchParams.get('status') ?? undefined,
      actionType: searchParams.get('actionType') ?? undefined,
      limit: searchParams.get('limit') ? Number(searchParams.get('limit')) : undefined,
      offset: searchParams.get('offset') ? Number(searchParams.get('offset')) : undefined,
    });
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: httpStatusFor(result.code) }
      );
    }
    return NextResponse.json(result);
  });
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    if (typeof body.draftId !== 'string' || !body.draftId) {
      return NextResponse.json(
        { error: 'draftId is required — external actions are recorded against an approved draft.' },
        { status: 400 }
      );
    }
    if (typeof body.actionType !== 'string' || !body.actionType) {
      return NextResponse.json({ error: 'actionType is required.' }, { status: 400 });
    }
    if (body.connectionId !== undefined && typeof body.connectionId !== 'string') {
      return NextResponse.json({ error: 'connectionId must be a string.' }, { status: 400 });
    }
    if (body.scheduledFor !== undefined && body.scheduledFor !== null && typeof body.scheduledFor !== 'string') {
      return NextResponse.json({ error: 'scheduledFor must be an ISO timestamp string.' }, { status: 400 });
    }
    if (body.mediaUrl !== undefined && body.mediaUrl !== null && typeof body.mediaUrl !== 'string') {
      return NextResponse.json({ error: 'mediaUrl must be a string.' }, { status: 400 });
    }
    const result = await requestExternalAction({
      user: { id: user.id, orgId: user.orgId },
      draftId: body.draftId,
      actionType: body.actionType,
      connectionId: typeof body.connectionId === 'string' && body.connectionId ? body.connectionId : undefined,
      notes: typeof body.notes === 'string' ? body.notes : undefined,
      scheduledFor: typeof body.scheduledFor === 'string' && body.scheduledFor ? body.scheduledFor : undefined,
      mediaUrl: typeof body.mediaUrl === 'string' && body.mediaUrl ? body.mediaUrl : undefined,
    });
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: httpStatusFor(result.code) }
      );
    }
    return NextResponse.json(result, { status: 201 });
  });
}
