// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/crm/stages (NEW-05)
// Custom pipeline stages (EXISTING PipelineCustomStage model — this
// is the guarded CRM wrapper). Stages are workspace (org)-scoped:
// the user's active org is used; orgless users get an honest 400.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { listCustomStages, createCustomStage } from '@/lib/crm/custom-stages-service';

function resolveOrgId(userOrgId: string | null, bodyOrgId: unknown): string | null {
  // The stage's org must be the authenticated user's active workspace —
  // a body-provided orgId is only accepted when it matches.
  if (typeof bodyOrgId === 'string' && bodyOrgId && bodyOrgId === userOrgId) {
    return bodyOrgId;
  }
  return userOrgId;
}

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const url = new URL(request.url);
    const orgId = resolveOrgId(user.orgId, url.searchParams.get('orgId'));
    if (!orgId) {
      return NextResponse.json(
        { error: 'Custom stages require an active workspace. Join or create a workspace first.' },
        { status: 400 }
      );
    }
    const result = await listCustomStages(orgId);
    if (!result.ok) {
      return NextResponse.json({ error: result.error, code: result.code }, { status: 400 });
    }
    return NextResponse.json({ stages: result.stages });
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
    const orgId = resolveOrgId(user.orgId, body.orgId);
    if (!orgId) {
      return NextResponse.json(
        { error: 'Custom stages require an active workspace. Join or create a workspace first.' },
        { status: 400 }
      );
    }
    const order = typeof body.order === 'number' ? body.order : Number.NaN;
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return NextResponse.json({ error: 'name is required.' }, { status: 400 });
    }
    if (!Number.isInteger(order)) {
      return NextResponse.json({ error: 'order must be an integer.' }, { status: 400 });
    }
    const result = await createCustomStage({
      orgId,
      name: body.name,
      order,
      color: typeof body.color === 'string' ? body.color : null,
    });
    if (!result.ok) {
      const status = result.code === 'conflict' ? 409 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ stage: result.stage }, { status: 201 });
  });
}
