// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Provider & Integration Configuration Center API
// GET  /api/settings/provider-credentials  — list (masked) + budgets + usage
// PUT  /api/settings/provider-credentials  — save/rotate a workspace key
//
// RBAC: workspace owner/admin only. Credential VALUES are never returned;
// only masked hints + validation status. Every change is audited.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import {
  GOVERNED_NON_AI_PROVIDERS,
  listWorkspaceCredentials,
  setWorkspaceCredential,
  listProviderBudgets,
} from '@/lib/integrations/provider-credentials';
import { getClientIp, getUserAgent } from '@/lib/auth';

async function requireWorkspaceAdmin(orgId: string, userId: string): Promise<boolean> {
  const membership = await db.orgMember.findFirst({
    where: { orgId, userId, status: 'active' },
    select: { role: true },
  });
  return Boolean(membership && ['owner', 'admin'].includes(membership.role));
}

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      if (!user.orgId) {
        return NextResponse.json(
          { error: 'You are not part of a workspace' },
          { status: 400 },
        );
      }
      const isAdmin = await requireWorkspaceAdmin(user.orgId, user.id);
      const [credentials, budgets] = await Promise.all([
        listWorkspaceCredentials(user.orgId),
        listProviderBudgets(user.orgId),
      ]);
      return NextResponse.json({
        credentials,
        budgets,
        supportedProviders: GOVERNED_NON_AI_PROVIDERS,
        canManage: isAdmin,
      });
    } catch (error) {
      console.error('Error listing provider credentials:', error);
      return NextResponse.json({ error: 'Failed to list provider credentials' }, { status: 500 });
    }
  });
}

export async function PUT(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      if (!user.orgId) {
        return NextResponse.json(
          { error: 'You are not part of a workspace' },
          { status: 400 },
        );
      }
      if (!(await requireWorkspaceAdmin(user.orgId, user.id))) {
        return NextResponse.json(
          { error: 'Only workspace owners and admins can manage provider credentials' },
          { status: 403 },
        );
      }

      const body = await request.json().catch(() => ({}));
      const provider = typeof body.provider === 'string' ? body.provider : undefined;
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : undefined;
      if (!provider || !apiKey) {
        return NextResponse.json(
          { error: 'provider and apiKey are required' },
          { status: 400 },
        );
      }

      const saved = await setWorkspaceCredential({
        orgId: user.orgId,
        actorUserId: user.id,
        provider,
        apiKey,
        ipAddress: getClientIp(request),
        userAgent: getUserAgent(request),
      });
      return NextResponse.json({
        message: 'Provider credential saved (masked). Use Test connection to verify it.',
        credential: saved,
      });
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === 'UNSUPPORTED_PROVIDER') {
          return NextResponse.json({ error: 'Unsupported provider' }, { status: 400 });
        }
        if (error.message === 'INVALID_CREDENTIAL') {
          return NextResponse.json({ error: 'Invalid credential value' }, { status: 400 });
        }
      }
      console.error('Error saving provider credential:', error);
      return NextResponse.json({ error: 'Failed to save provider credential' }, { status: 500 });
    }
  });
}
