// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — PUT /api/crm/custom-fields/values (NEW-05)
// Upserts one custom field value: {entityType, entityId, apiName,
// value}. The value is validated against the definition's fieldType
// and the target entity is tenant-checked first.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { setCustomFieldValue, getEntityFields } from '@/lib/crm/custom-field-service';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const url = new URL(request.url);
    const entityType = url.searchParams.get('entityType');
    const entityId = url.searchParams.get('entityId');
    if (!entityType || !entityId) {
      return NextResponse.json(
        { error: 'entityType and entityId query parameters are required.' },
        { status: 400 }
      );
    }
    const result = await getEntityFields({
      userId: user.id,
      orgId: user.orgId,
      entityType,
      entityId,
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.error, code: result.code }, { status: result.code === 'not_found' ? 404 : 400 });
    }
    return NextResponse.json({ fields: result.fields });
  });
}

export async function PUT(request: NextRequest) {
  return withAuth(request, async (user) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    if (typeof body.entityType !== 'string' || typeof body.entityId !== 'string' || typeof body.apiName !== 'string') {
      return NextResponse.json(
        { error: 'entityType, entityId and apiName are required.' },
        { status: 400 }
      );
    }
    const result = await setCustomFieldValue({
      userId: user.id,
      entityType: body.entityType,
      entityId: body.entityId,
      apiName: body.apiName,
      value: body.value ?? null,
    });
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ value: result.value });
  });
}
