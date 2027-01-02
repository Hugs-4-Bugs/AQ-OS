// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/crm/companies (NEW-05)
// GET  lists the user's companies (search + pagination).
// POST creates a company (domain-normalized, dedupe-checked).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { createCompany, listCompanies } from '@/lib/crm/company-service';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const url = new URL(request.url);
    const result = await listCompanies({
      userId: user.id,
      search: url.searchParams.get('search') ?? undefined,
      limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
      offset: url.searchParams.get('offset') ? Number(url.searchParams.get('offset')) : undefined,
    });
    return NextResponse.json(result);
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
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return NextResponse.json({ error: 'name is required.' }, { status: 400 });
    }
    const result = await createCompany({
      userId: user.id,
      orgId: user.orgId,
      name: body.name,
      domain: typeof body.domain === 'string' ? body.domain : null,
      industry: typeof body.industry === 'string' ? body.industry : null,
      size: typeof body.size === 'string' ? body.size : null,
      website: typeof body.website === 'string' ? body.website : null,
      phone: typeof body.phone === 'string' ? body.phone : null,
      address: typeof body.address === 'string' ? body.address : null,
      notes: typeof body.notes === 'string' ? body.notes : null,
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.error, code: result.code }, { status: result.code === 'not_found' ? 404 : result.code === 'conflict' ? 409 : 400 });
    }
    return NextResponse.json({ company: result.company }, { status: 201 });
  });
}
