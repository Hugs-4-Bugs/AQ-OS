// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/custom-objects/[id]/workflow-rules
// (NEW-11 S2) GET lists the object's workflow rules (workspace members
// — read-all). POST creates a rule — owner/admin only, enforced in the
// service (trigger/conditions/actions validated against the object's
// real field definitions).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { createRule, listRules } from '@/lib/custom-objects/workflow-rule-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await listRules({
      objectId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ rules: result.rules });
  });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const result = await createRule({
      objectId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      apiName: typeof body.apiName === 'string' ? body.apiName : '',
      label: typeof body.label === 'string' ? body.label : '',
      triggerType: typeof body.triggerType === 'string' ? body.triggerType : '',
      triggerConfig: 'triggerConfig' in body ? body.triggerConfig : undefined,
      conditionFilters: 'conditionFilters' in body ? body.conditionFilters : undefined,
      actions: 'actions' in body ? body.actions : undefined,
      isActive: typeof body.isActive === 'boolean' ? body.isActive : undefined,
      maxRunsPerDay: typeof body.maxRunsPerDay === 'number' ? body.maxRunsPerDay : undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ rule: result.rule }, { status: 201 });
  });
}
