// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — PATCH/DELETE /api/crm/custom-fields/[id] (NEW-05)
// PATCH updates label/description/options (apiName is immutable).
// DELETE soft-deactivates the definition (values are preserved).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  updateCustomFieldDefinition,
  deactivateCustomFieldDefinition,
} from '@/lib/crm/custom-field-service';

type RouteContext = { params: Promise<{ id: string }> };

export async function PATCH(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { id } = await context.params;
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    if (body.apiName !== undefined) {
      return NextResponse.json(
        { error: 'apiName cannot be changed after creation.' },
        { status: 400 }
      );
    }
    const result = await updateCustomFieldDefinition({
      definitionId: id,
      userId: user.id,
      label: typeof body.label === 'string' ? body.label : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      options: body.options,
    });
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ definition: result.definition });
  });
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { id } = await context.params;
    const result = await deactivateCustomFieldDefinition(id, user.id);
    if (!result.ok) {
      return NextResponse.json({ error: result.error, code: result.code }, { status: 404 });
    }
    return NextResponse.json({ deactivated: true, definition: result.definition });
  });
}
