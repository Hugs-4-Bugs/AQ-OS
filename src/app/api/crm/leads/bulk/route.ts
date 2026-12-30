// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/crm/leads/bulk (NEW-05)
// Permissioned bulk operations on the user's OWN leads only:
//   {action: 'update', ids, payload} — customFields/tags/ownerUserId/
//                                     followUpAt (whitelist enforced)
//   {action: 'tag',     ids, tags, mode} — replace|add|remove
//   {action: 'delete',  ids} — hard delete with per-lead ownership
// All actions are bounded (≤200 ids) and return an honest
// partial-failure report {succeeded[], failed[{id, reason}]}.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  bulkUpdateLeads,
  bulkTagLeads,
  bulkDeleteLeads,
} from '@/lib/crm/bulk-operations-service';

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    const action = typeof body.action === 'string' ? body.action : '';
    if (!Array.isArray(body.ids)) {
      return NextResponse.json({ error: 'ids must be an array of lead ids.' }, { status: 400 });
    }

    if (action === 'update') {
      if (!body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) {
        return NextResponse.json({ error: 'payload object is required for update.' }, { status: 400 });
      }
      const result = await bulkUpdateLeads({
        userId: user.id,
        ids: body.ids,
        payload: body.payload as Record<string, unknown>,
      });
      if (!result.ok) {
        return NextResponse.json({ error: result.error }, { status: 400 });
      }
      return NextResponse.json(result);
    }

    if (action === 'tag') {
      const result = await bulkTagLeads({
        userId: user.id,
        ids: body.ids,
        tags: body.tags,
        mode: typeof body.mode === 'string' ? body.mode : 'replace',
      });
      if (!result.ok) {
        return NextResponse.json({ error: result.error }, { status: 400 });
      }
      return NextResponse.json(result);
    }

    if (action === 'delete') {
      const result = await bulkDeleteLeads({ userId: user.id, ids: body.ids });
      if (!result.ok) {
        return NextResponse.json({ error: result.error }, { status: 400 });
      }
      return NextResponse.json(result);
    }

    return NextResponse.json(
      { error: "action must be one of 'update', 'tag', 'delete'." },
      { status: 400 }
    );
  });
}
