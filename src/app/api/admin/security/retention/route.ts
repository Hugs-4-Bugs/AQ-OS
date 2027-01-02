// GET  /api/admin/security/retention — NEW-12 retention policy catalog
//      RBAC: audit.read (super_admin, admin, support, analytics)
// POST /api/admin/security/retention — apply a retention category
//      RBAC: rbac.assign (super_admin ONLY, MFA enforced).
//
// Retention execution is a destructive, platform-wide operation. The
// auth-middleware guidance for platform-wide destructive endpoints
// (backup/restore, retention deletion, source download) requires
// super-admin; `rbac.assign` is the only super_admin-only permission in
// the RBAC catalog (src/lib/rbac.ts), so it is used here as the
// "admin write" gate. dryRun defaults to TRUE and never deletes.
// Protected categories (audit_logs, billing_records) are refused with
// an honest validation error — they are never purged.
import { NextRequest, NextResponse } from 'next/server';
import { withPermissionAndMfa } from '@/lib/auth-middleware';
import {
  RETENTION_POLICIES,
  getRetentionPolicyList,
  applyRetention,
  MAX_DELETE_PER_CALL,
  PROTECTED_MODELS,
} from '@/lib/security/retention-policy-service';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  return withPermissionAndMfa(request, 'audit.read', async () => {
    try {
      return NextResponse.json({
        success: true,
        data: {
          policies: getRetentionPolicyList(),
          categories: Object.keys(RETENTION_POLICIES),
          protectedModels: PROTECTED_MODELS,
          maxDeletePerCall: MAX_DELETE_PER_CALL,
          dryRunDefault: true,
          usage:
            'POST { category, dryRun } — dryRun defaults to true (never deletes). ' +
            'Protected categories (audit_logs, billing_records) are refused by design.',
        },
      });
    } catch (error) {
      console.error('[SecurityAPI] retention catalog error:', error);
      return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
    }
  });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  return withPermissionAndMfa(request, 'rbac.assign', async (admin) => {
    try {
      const body = await request.json().catch(() => ({}));
      const category = typeof body?.category === 'string' ? body.category : '';
      // dryRun default TRUE — must be explicitly set to false to delete.
      const dryRun = body?.dryRun !== false;

      if (!category) {
        return NextResponse.json(
          { success: false, error: 'category is required', available: Object.keys(RETENTION_POLICIES) },
          { status: 400 },
        );
      }

      const result = await applyRetention({
        category,
        dryRun,
        actorId: admin.id,
      });

      if (!result.ok) {
        // Validation errors (unknown category, protected category, schema
        // mismatch) are honest 400s — nothing was deleted.
        return NextResponse.json({ success: false, error: result.error, data: result }, { status: 400 });
      }

      return NextResponse.json({
        success: true,
        data: result,
        notice: dryRun
          ? 'DRY RUN — no rows were deleted. Pass dryRun:false to execute a bounded purge.'
          : `EXECUTED — at most ${MAX_DELETE_PER_CALL} rows per model per call were deleted; the purge action itself is recorded in the audit chain.`,
      });
    } catch (error) {
      console.error('[SecurityAPI] retention apply error:', error);
      return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
    }
  });
}
