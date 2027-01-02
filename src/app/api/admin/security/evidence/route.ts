// GET /api/admin/security/evidence — NEW-12 assembled enterprise evidence pack
// RBAC: audit.read (super_admin, admin, support, analytics)
//
// READINESS, NOT CERTIFICATION: the exact disclaimer text is included in
// the response (disclosures.readinessNotCertification and certifications).
// Every evidence file is verified to exist at pack build time; missing
// files are omitted with an explicit reason.
import { NextRequest, NextResponse } from 'next/server';
import { withPermissionAndMfa } from '@/lib/auth-middleware';
import {
  getEnterpriseEvidencePack,
  ENTERPRISE_READINESS_DISCLOSURES,
} from '@/lib/security/enterprise-evidence';
import { getAccessReview } from '@/lib/security/access-review-service';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  return withPermissionAndMfa(request, 'audit.read', async () => {
    try {
      const { searchParams } = new URL(request.url);
      const includeAccessReview = searchParams.get('includeAccessReview') === 'true';

      const accessReview = includeAccessReview
        ? await getAccessReview({ periodDays: 90 })
        : undefined;

      const pack = getEnterpriseEvidencePack({ accessReview });

      return NextResponse.json({
        success: true,
        // The disclaimer is ALSO top-level in the response body so it cannot
        // be missed by consumers that only read parts of the payload.
        disclaimer: ENTERPRISE_READINESS_DISCLOSURES.readinessNotCertification,
        certifications: pack.certifications,
        data: pack,
      });
    } catch (error) {
      console.error('[SecurityAPI] evidence pack error:', error);
      return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
    }
  });
}
