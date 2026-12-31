// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/PATCH/DELETE
// /api/custom-objects/[id]/workflow-rules/[ruleId] (NEW-11 S2)
// GET returns one rule (workspace members). PATCH updates label /
// trigger / conditions / actions / isActive / maxRunsPerDay — owner/
// admin only, apiName IMMUTABLE (service-enforced), full revalidation
// against the object's current fields. DELETE removes the rule
// (run history is preserved as an audit trail).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import {
  deleteRule,
  getRule,
  updateRule,
} from '@/lib/custom-objects/workflow-rule-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; ruleId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, ruleId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await getRule({
      objectId: id,
      ruleId,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ rule: result.rule });
  });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; ruleId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, ruleId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const result = await updateRule({
      objectId: id,
      ruleId,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      label: typeof body.label === 'string' ? body.label : undefined,
      triggerType: typeof body.triggerType === 'string' ? body.triggerType : undefined,
      triggerConfig: 'triggerConfig' in body ? body.triggerConfig : undefined,
      conditionFilters: 'conditionFilters' in body ? body.conditionFilters : undefined,
      actions: 'actions' in body ? body.actions : undefined,
      isActive: typeof body.isActive === 'boolean' ? body.isActive : undefined,
      maxRunsPerDay: typeof body.maxRunsPerDay === 'number' ? body.maxRunsPerDay : undefined,
      // Passed through only so the service can reject it honestly.
      apiName: typeof body.apiName === 'string' ? body.apiName : undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ rule: result.rule });
  });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; ruleId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, ruleId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await deleteRule({
      objectId: id,
      ruleId,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ deleted: true });
  });
}
