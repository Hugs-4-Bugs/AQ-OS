// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/PATCH/DELETE /api/crm/companies/[id] (NEW-05)
// GET fetches a company with its associated leads; PATCH updates it;
// DELETE is blocked while leads are still associated.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { getCompany, updateCompany, deleteCompany } from '@/lib/crm/company-service';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { id } = await context.params;
    const result = await getCompany(id, user.id);
    if (!result.ok) {
      return NextResponse.json({ error: result.error, code: result.code }, { status: 404 });
    }
    return NextResponse.json({ company: result.company });
  });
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
    const result = await updateCompany({
      companyId: id,
      userId: user.id,
      name: typeof body.name === 'string' ? body.name : undefined,
      domain: typeof body.domain === 'string' ? body.domain : undefined,
      industry: typeof body.industry === 'string' ? body.industry : undefined,
      size: typeof body.size === 'string' ? body.size : undefined,
      website: typeof body.website === 'string' ? body.website : undefined,
      phone: typeof body.phone === 'string' ? body.phone : undefined,
      address: typeof body.address === 'string' ? body.address : undefined,
      notes: typeof body.notes === 'string' ? body.notes : undefined,
    });
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : result.code === 'conflict' ? 409 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ company: result.company });
  });
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { id } = await context.params;
    const result = await deleteCompany(id, user.id);
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : result.code === 'conflict' ? 409 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ deleted: true });
  });
}
