// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Integration Connection Conflicts API (NEW-08)
//
// GET /api/integrations/connections/[id]/conflicts — paginated conflict
// list for a connection (pending by default; ?status=all to include
// resolved/skipped).
//
// Security: withAuth; tenant-scoped via the connection's userId.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { listConflicts } from '@/lib/integrations/conflict-service';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  return withAuth(request, async (user) => {
    try {
      const { id } = await params;
      const searchParams = new URL(request.url).searchParams;
      const statusParam = searchParams.get('status');
      const status =
        statusParam === 'pending' || statusParam === 'resolved' || statusParam === 'skipped' || statusParam === 'all'
          ? statusParam
          : 'pending';
      const page = Number.parseInt(searchParams.get('page') ?? '1', 10);
      const pageSize = Number.parseInt(searchParams.get('pageSize') ?? '20', 10);
      const result = await listConflicts({
        connectionId: id,
        userId: user.id,
        status,
        page: Number.isFinite(page) ? page : undefined,
        pageSize: Number.isFinite(pageSize) ? pageSize : undefined,
      });
      return NextResponse.json(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load sync conflicts';
      const notFound = message.includes('not found');
      return NextResponse.json({ error: message }, { status: notFound ? 404 : 500 });
    }
  });
}
