// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/crm/custom-fields (NEW-05)
// GET lists definitions for ?entityType=lead|company|deal.
// POST creates a definition (apiName-validated, options-validated).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import { createCustomFieldDefinition, CUSTOM_FIELD_ENTITY_TYPES } from '@/lib/crm/custom-field-service';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const url = new URL(request.url);
    const entityType = url.searchParams.get('entityType');
    if (!entityType || !CUSTOM_FIELD_ENTITY_TYPES.includes(entityType as never)) {
      return NextResponse.json(
        { error: `entityType is required and must be one of ${CUSTOM_FIELD_ENTITY_TYPES.join(', ')}.` },
        { status: 400 }
      );
    }
    const includeInactive = url.searchParams.get('includeInactive') === 'true';
    const where: Record<string, unknown> = {
      userId: user.id,
      orgId: user.orgId,
      entityType,
    };
    if (!includeInactive) where.isActive = true;
    const definitions = await db.customFieldDefinition.findMany({
      where,
      orderBy: { createdAt: 'asc' },
    });
    return NextResponse.json({ definitions });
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
    const result = await createCustomFieldDefinition({
      userId: user.id,
      orgId: user.orgId,
      entityType: typeof body.entityType === 'string' ? body.entityType : '',
      apiName: typeof body.apiName === 'string' ? body.apiName : '',
      label: typeof body.label === 'string' ? body.label : '',
      fieldType: typeof body.fieldType === 'string' ? body.fieldType : '',
      options: body.options,
      description: typeof body.description === 'string' ? body.description : null,
    });
    if (!result.ok) {
      const status = result.code === 'conflict' ? 409 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ definition: result.definition }, { status: 201 });
  });
}
