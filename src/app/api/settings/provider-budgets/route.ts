// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Workspace Provider Budget API
// GET /api/settings/provider-budgets  — limits + current-month usage
// PUT /api/settings/provider-budgets  — set enablement + monthly limit
//
// RBAC: workspace owner/admin only. Enforced by the central pre-call
// guard (assertProviderCallAllowed) before every governed provider call.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import {
  listProviderBudgets,
  upsertProviderBudget,
  assertProviderCallAllowed,
} from '@/lib/integrations/provider-credentials';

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
      const budgets = await listProviderBudgets(user.orgId);
      return NextResponse.json({
        budgets,
        canManage: await requireWorkspaceAdmin(user.orgId, user.id),
      });
    } catch (error) {
      console.error('Error listing provider budgets:', error);
      return NextResponse.json({ error: 'Failed to list provider budgets' }, { status: 500 });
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
          { error: 'Only workspace owners and admins can manage provider budgets' },
          { status: 403 },
        );
      }

      const body = await request.json().catch(() => ({}));
      const provider = typeof body.provider === 'string' ? body.provider : undefined;
      if (!provider) {
        return NextResponse.json({ error: 'provider is required' }, { status: 400 });
      }
      const enabled = body.enabled !== false; // default true
      const monthlyLimit =
        body.monthlyLimit === null || body.monthlyLimit === undefined
          ? null
          : Number(body.monthlyLimit);

      const budget = await upsertProviderBudget({
        orgId: user.orgId,
        actorUserId: user.id,
        provider,
        enabled,
        monthlyLimit,
      });

      // Verify the guard actually enforces what was just saved.
      const decision = await assertProviderCallAllowed({ provider, orgId: user.orgId });

      return NextResponse.json({
        message: enabled
          ? `Provider budget saved (${budget.usageThisMonth} used this month${monthlyLimit != null ? ` of ${monthlyLimit}` : ', unlimited'}).`
          : `Provider disabled for this workspace.`,
        budget,
        enforcement: decision.allowed
          ? { active: true, remaining: decision.remaining }
          : { active: false, reason: decision.reason, message: decision.message },
      });
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === 'UNSUPPORTED_PROVIDER') {
          return NextResponse.json({ error: 'Unsupported provider' }, { status: 400 });
        }
        if (error.message === 'INVALID_BUDGET') {
          return NextResponse.json(
            { error: 'monthlyLimit must be a non-negative integer or null' },
            { status: 400 },
          );
        }
      }
      console.error('Error saving provider budget:', error);
      return NextResponse.json({ error: 'Failed to save provider budget' }, { status: 500 });
    }
  });
}
