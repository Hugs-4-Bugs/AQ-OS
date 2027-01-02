// GET /api/integrations/ai-providers/executions
// Authenticated, user-scoped model execution history. Deliberately excludes
// prompts, generated content, credentials, and raw provider error bodies.

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const url = new URL(request.url);
    const requestedLimit = Number.parseInt(url.searchParams.get('limit') || '20', 10);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(50, requestedLimit))
      : 20;

    const beforeParam = url.searchParams.get('before');
    let before: Date | undefined;
    if (beforeParam) {
      before = new Date(beforeParam);
      if (Number.isNaN(before.getTime())) {
        return NextResponse.json({ error: 'Invalid before timestamp' }, { status: 400 });
      }
    }

    try {
      const rows = await db.modelInvocation.findMany({
        where: {
          userId: user.id,
          ...(before ? { createdAt: { lt: before } } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
          id: true,
          provider: true,
          model: true,
          role: true,
          status: true,
          actionType: true,
          attempt: true,
          durationMs: true,
          tokensUsed: true,
          createdAt: true,
          finishedAt: true,
        },
      });

      const executions = rows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        finishedAt: row.finishedAt?.toISOString() ?? null,
      }));

      return NextResponse.json({
        executions,
        nextCursor: executions.length === limit
          ? executions[executions.length - 1].createdAt
          : null,
      });
    } catch {
      return NextResponse.json({ error: 'Failed to load model execution history' }, { status: 500 });
    }
  });
}
