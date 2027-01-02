// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/crm/stages/assign (NEW-05)
// Assigns a lead to a custom stage: {leadId, customStageId}. The
// lead must belong to the user and the stage's orgId must match the
// lead's orgId; the assignment lands in the lead's activity timeline.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { setLeadCustomStage } from '@/lib/crm/custom-stages-service';

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    if (typeof body.leadId !== 'string' || !body.leadId) {
      return NextResponse.json({ error: 'leadId is required.' }, { status: 400 });
    }
    if (typeof body.customStageId !== 'string' || !body.customStageId) {
      return NextResponse.json({ error: 'customStageId is required.' }, { status: 400 });
    }
    const result = await setLeadCustomStage({
      leadId: body.leadId,
      customStageId: body.customStageId,
      userId: user.id,
    });
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json(result);
  });
}
