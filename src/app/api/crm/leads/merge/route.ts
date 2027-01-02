// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/crm/leads/merge (NEW-05)
// Merges {primaryId, duplicateId}: moves associations, custom field
// values, activities, tasks and communications onto the primary and
// NON-destructively deactivates the duplicate (isActive=false,
// deletedAt set, merge marker in notes). Every merge is audited.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { mergeLeads } from '@/lib/crm/dedupe-merge-service';

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    if (typeof body.primaryId !== 'string' || typeof body.duplicateId !== 'string') {
      return NextResponse.json(
        { error: 'primaryId and duplicateId are required.' },
        { status: 400 }
      );
    }
    const result = await mergeLeads({
      primaryId: body.primaryId,
      duplicateId: body.duplicateId,
      userId: user.id,
    });
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : result.code === 'conflict' ? 409 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json(result);
  });
}
