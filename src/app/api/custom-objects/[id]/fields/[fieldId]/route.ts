// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — PATCH/DELETE /api/custom-objects/[id]/fields/[fieldId]
// (NEW-11) PATCH updates label/options/validation (apiName + fieldType
// immutable once records exist). DELETE removes the field, guarded: it
// is rejected while any record holds a value for the field.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  removeCustomObjectField,
  updateCustomObjectField,
  resolveWorkspaceActor,
} from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; fieldId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, fieldId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const result = await updateCustomObjectField({
      objectId: id,
      fieldId,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      label: typeof body.label === 'string' ? body.label : undefined,
      options: 'options' in body ? body.options : undefined,
      validation: 'validation' in body ? body.validation : undefined,
      apiName: typeof body.apiName === 'string' ? body.apiName : undefined,
      fieldType: typeof body.fieldType === 'string' ? body.fieldType : undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ field: result.field });
  });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; fieldId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, fieldId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await removeCustomObjectField({
      objectId: id,
      fieldId,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ removed: true, primaryFieldCleared: result.primaryFieldCleared === true });
  });
}
