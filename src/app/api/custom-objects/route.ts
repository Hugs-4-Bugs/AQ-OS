// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/custom-objects (NEW-11)
// GET lists the workspace's custom objects (label, apiName, active,
// field count, record count). POST creates an object with its initial
// field definitions — owner/admin DDL only (enforced in the service).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  createCustomObject,
  listCustomObjects,
  resolveWorkspaceActor,
  type CustomFieldInput,
} from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const includeInactive =
      new URL(request.url).searchParams.get('includeInactive') === 'true' &&
      (actor.actorRole === 'owner' || actor.actorRole === 'admin');

    const result = await listCustomObjects({
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      includeInactive,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      objects: result.objects,
      actorRole: actor.actorRole,
      scope: actor.scope.orgId ? 'workspace' : 'personal',
    });
  });
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const result = await createCustomObject({
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      label: typeof body.label === 'string' ? body.label : '',
      labelPlural: typeof body.labelPlural === 'string' ? body.labelPlural : '',
      apiName: typeof body.apiName === 'string' ? body.apiName : '',
      description: typeof body.description === 'string' ? body.description : null,
      // Every entry is re-validated honestly inside the service.
      fields: (Array.isArray(body.fields) ? body.fields : []) as CustomFieldInput[],
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ object: result.object }, { status: 201 });
  });
}
