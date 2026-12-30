// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST/DELETE /api/crm/companies/[id]/leads (NEW-05)
// POST associates a lead with the company ({leadId, relationship,
// title, isPrimary}); DELETE disassociates it ({leadId}).
// Both sides are tenant-checked before anything is written.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  associateLeadToCompany,
  disassociateLeadFromCompany,
} from '@/lib/crm/company-service';

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { id } = await context.params;
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    if (typeof body.leadId !== 'string' || !body.leadId) {
      return NextResponse.json({ error: 'leadId is required.' }, { status: 400 });
    }
    const result = await associateLeadToCompany({
      userId: user.id,
      leadId: body.leadId,
      companyId: id,
      relationship: typeof body.relationship === 'string' ? body.relationship : 'contact',
      title: typeof body.title === 'string' ? body.title : null,
      isPrimary: typeof body.isPrimary === 'boolean' ? body.isPrimary : false,
    });
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : result.code === 'conflict' ? 409 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ association: result.association }, { status: 201 });
  });
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { id } = await context.params;
    const url = new URL(request.url);
    const leadId = url.searchParams.get('leadId');
    if (!leadId) {
      return NextResponse.json({ error: 'leadId query parameter is required.' }, { status: 400 });
    }
    const result = await disassociateLeadFromCompany({
      userId: user.id,
      leadId,
      companyId: id,
    });
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ removed: true });
  });
}
