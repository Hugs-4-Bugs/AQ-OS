// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — PATCH/DELETE /api/crm/stages/[id] (NEW-05)
// PATCH updates name/order/color; DELETE is blocked while leads still
// reference the stage (honest error, no orphaned customStageId).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { updateCustomStage, deleteCustomStage } from '@/lib/crm/custom-stages-service';

type RouteContext = { params: Promise<{ id: string }> };

function requireOrgId(userOrgId: string | null, bodyOrgId: unknown): string | null {
  if (typeof bodyOrgId === 'string' && bodyOrgId && bodyOrgId === userOrgId) {
    return bodyOrgId;
  }
  return userOrgId;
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
    const orgId = requireOrgId(user.orgId, body.orgId);
    if (!orgId) {
      return NextResponse.json(
        { error: 'Custom stages require an active workspace.' },
        { status: 400 }
      );
    }
    const result = await updateCustomStage({
      stageId: id,
      orgId,
      name: typeof body.name === 'string' ? body.name : undefined,
      order: typeof body.order === 'number' ? body.order : undefined,
      color: typeof body.color === 'string' ? body.color : undefined,
    });
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : result.code === 'conflict' ? 409 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ stage: result.stage });
  });
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { id } = await context.params;
    const url = new URL(request.url);
    const orgId = requireOrgId(user.orgId, url.searchParams.get('orgId'));
    if (!orgId) {
      return NextResponse.json(
        { error: 'Custom stages require an active workspace.' },
        { status: 400 }
      );
    }
    const result = await deleteCustomStage(id, orgId);
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : result.code === 'conflict' ? 409 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ deleted: true });
  });
}
