// GET /api/admin/security/access-review — NEW-12 least-privilege access review
// RBAC: audit.read (super_admin, admin, support, analytics)
// Reads REAL signals (elevated roles, API keys, sessions, MFA coverage,
// sensitive-action confirmations, audit summary) and returns rule-based
// findings. With no data, the review is empty — never invented.
import { NextRequest, NextResponse } from 'next/server';
import { withPermissionAndMfa } from '@/lib/auth-middleware';
import { getAccessReview } from '@/lib/security/access-review-service';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  return withPermissionAndMfa(request, 'audit.read', async () => {
    try {
      const { searchParams } = new URL(request.url);
      const periodParam = parseInt(searchParams.get('period') || '90', 10);
      const periodDays = Number.isFinite(periodParam) && periodParam > 0 && periodDaysBounded(periodParam)
        ? Math.min(periodParam, 365)
        : 90;

      const review = await getAccessReview({ periodDays });
      return NextResponse.json({ success: true, data: review });
    } catch (error) {
      console.error('[SecurityAPI] access review error:', error);
      return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
    }
  });
}

function periodDaysBounded(days: number): boolean {
  return days >= 1 && days <= 365;
}
