// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/custom-objects/[id]/links (NEW-11 #254)
// GET lists the object's links in BOTH directions (parent + related)
// for every workspace role. POST creates a link — owner/admin DDL only
// (service-enforced); v1 links are custom_object → custom_object.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { createLink, listLinks } from '@/lib/custom-objects/relationship-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await listLinks(actor, id);
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ links: result.links });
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

    const result = await createLink(actor, {
      objectId: id,
      apiName: typeof body.apiName === 'string' ? body.apiName : '',
      label: typeof body.label === 'string' ? body.label : '',
      relatedObjectId: typeof body.relatedObjectId === 'string' ? body.relatedObjectId : '',
      // Any other value (lead/company/deal/…) is rejected honestly by
      // the service as a pending product-owner decision (v1:
      // custom_object only).
      relatedObjectType:
        body.relatedObjectType === undefined || body.relatedObjectType === null
          ? undefined
          : String(body.relatedObjectType),
      cardinality: typeof body.cardinality === 'string' ? body.cardinality : '',
      onDeletePolicy: typeof body.onDeletePolicy === 'string' ? body.onDeletePolicy : undefined,
      description: typeof body.description === 'string' ? body.description : null,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ link: result.link }, { status: 201 });
  });
}
