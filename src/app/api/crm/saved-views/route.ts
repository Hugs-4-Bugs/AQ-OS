// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/crm/saved-views (NEW-05)
// GET lists own views (+ views shared into the user's workspace).
// POST creates a view with whitelist-validated filters/sort/columns.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { createSavedView, listSavedViews } from '@/lib/crm/saved-view-service';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const url = new URL(request.url);
    const views = await listSavedViews({
      userId: user.id,
      orgId: user.orgId,
      entityType: url.searchParams.get('entityType') ?? undefined,
    });
    return NextResponse.json({ views });
  });
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return NextResponse.json({ error: 'name is required.' }, { status: 400 });
    }
    if (typeof body.entityType !== 'string') {
      return NextResponse.json({ error: 'entityType is required.' }, { status: 400 });
    }
    const result = await createSavedView({
      userId: user.id,
      orgId: user.orgId,
      name: body.name,
      entityType: body.entityType,
      filters: body.filters,
      sortBy: typeof body.sortBy === 'string' ? body.sortBy : undefined,
      sortDir: typeof body.sortDir === 'string' ? body.sortDir : undefined,
      columns: body.columns,
      isShared: typeof body.isShared === 'boolean' ? body.isShared : false,
    });
    if (!result.ok) {
      const status = result.code === 'conflict' ? 409 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ view: result.view }, { status: 201 });
  });
}
