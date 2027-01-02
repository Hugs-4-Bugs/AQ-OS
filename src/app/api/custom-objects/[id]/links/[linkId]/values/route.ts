// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST/DELETE /api/custom-objects/[id]/links/
// [linkId]/values (NEW-11 #254).
// GET (?recordId=) lists the record's DIRECT (1-hop) related records —
// the traversal depth cap is surfaced in the response.
// POST attaches a related record ({ recordId, relatedRecordId });
// members may attach only on records they created (F1 rule), and
// one_to_many links enforce one parent per related record.
// DELETE detaches via the body { recordId, relatedRecordId }.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import {
  attachLinkValue,
  detachLinkValue,
  listRelatedRecords,
} from '@/lib/custom-objects/relationship-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; linkId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, linkId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const recordId = new URL(request.url).searchParams.get('recordId');
    if (!recordId) {
      return NextResponse.json(
        { error: 'The recordId query parameter is required.' },
        { status: 400 }
      );
    }

    const result = await listRelatedRecords(actor, { objectId: id, linkId, recordId });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      records: result.records,
      total: result.total,
      traversal: result.traversal,
    });
  });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; linkId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, linkId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const recordId = typeof body.recordId === 'string' ? body.recordId : '';
    const relatedRecordId = typeof body.relatedRecordId === 'string' ? body.relatedRecordId : '';
    if (!recordId || !relatedRecordId) {
      return NextResponse.json(
        { error: 'recordId and relatedRecordId are required.' },
        { status: 400 }
      );
    }

    const result = await attachLinkValue(actor, {
      objectId: id,
      linkId,
      recordId,
      relatedRecordId,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    // 201 for a new value; 200 for an idempotent re-attach.
    return NextResponse.json(
      { value: result.value, alreadyAttached: result.alreadyAttached },
      { status: result.alreadyAttached ? 200 : 201 }
    );
  });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; linkId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, linkId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const recordId = typeof body.recordId === 'string' ? body.recordId : '';
    const relatedRecordId = typeof body.relatedRecordId === 'string' ? body.relatedRecordId : '';
    if (!recordId || !relatedRecordId) {
      return NextResponse.json(
        { error: 'recordId and relatedRecordId are required.' },
        { status: 400 }
      );
    }

    const result = await detachLinkValue(actor, {
      objectId: id,
      linkId,
      recordId,
      relatedRecordId,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ detached: true });
  });
}
