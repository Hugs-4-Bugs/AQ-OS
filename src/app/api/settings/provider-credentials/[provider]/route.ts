// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Provider Credential Delete API
// DELETE /api/settings/provider-credentials/[provider]
//
// Removes the WORKSPACE credential (the platform env credential, if
// configured, becomes operative again for the workspace). Owner/admin
// only; audited. The masked hint is preserved in the audit record.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import { deleteWorkspaceCredential } from '@/lib/integrations/provider-credentials';
import { getClientIp, getUserAgent } from '@/lib/auth';

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> }
) {
  return withAuth(request, async (user) => {
    try {
      if (!user.orgId) {
        return NextResponse.json(
          { error: 'You are not part of a workspace' },
          { status: 400 },
        );
      }
      const membership = await db.orgMember.findFirst({
        where: { orgId: user.orgId, userId: user.id, status: 'active' },
        select: { role: true },
      });
      if (!membership || !['owner', 'admin'].includes(membership.role)) {
        return NextResponse.json(
          { error: 'Only workspace owners and admins can manage provider credentials' },
          { status: 403 },
        );
      }

      const { provider } = await params;
      await deleteWorkspaceCredential({
        orgId: user.orgId,
        actorUserId: user.id,
        provider,
        ipAddress: getClientIp(request),
        userAgent: getUserAgent(request),
      });
      return NextResponse.json({ message: 'Provider credential removed' });
    } catch (error) {
      if (error instanceof Error && error.message === 'CREDENTIAL_NOT_FOUND') {
        return NextResponse.json({ error: 'No workspace credential configured for this provider' }, { status: 404 });
      }
      console.error('Error deleting provider credential:', error);
      return NextResponse.json({ error: 'Failed to delete provider credential' }, { status: 500 });
    }
  });
}
