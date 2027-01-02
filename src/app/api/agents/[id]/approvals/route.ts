// GET /api/agents/[id]/approvals — list pending approvals for an agent
import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    // Agent approvals are user-owned records. Resolve the parent agent first
    // so a caller cannot enumerate another user's approvals by guessing its ID.
    const agent = await db.agent.findFirst({
      where: { id, userId: user.id },
      select: { id: true },
    });
    if (!agent) return NextResponse.json({ error: 'Agent not found' }, { status: 404 });

    const approvals = await db.agentApproval.findMany({
      where: { agentId: id, userId: user.id, status: 'requested' },
      orderBy: { requestedAt: 'desc' },
      take: 50,
    });
    return NextResponse.json({ approvals, total: approvals.length });
  });
}
