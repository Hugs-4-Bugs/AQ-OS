// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/PATCH/DELETE /api/crm/saved-views/[id] (NEW-05)
// GET applies the view: it returns the structured query description
// (filters/sort/columns) the lead list can consume — never raw SQL.
// PATCH/DELETE are owner-only.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { updateSavedView, deleteSavedView, applySavedView } from '@/lib/crm/saved-view-service';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { id } = await context.params;
    const result = await applySavedView(id, user.id);
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ query: result.query });
  });
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { id } = await context.params;
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    const result = await updateSavedView({
      viewId: id,
      userId: user.id,
      name: typeof body.name === 'string' ? body.name : undefined,
      filters: body.filters,
      sortBy: typeof body.sortBy === 'string' ? body.sortBy : undefined,
      sortDir: typeof body.sortDir === 'string' ? body.sortDir : undefined,
      columns: body.columns,
      isShared: typeof body.isShared === 'boolean' ? body.isShared : undefined,
    });
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ view: result.view });
  });
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { id } = await context.params;
    const result = await deleteSavedView(id, user.id);
    if (!result.ok) {
      return NextResponse.json({ error: result.error, code: result.code }, { status: 404 });
    }
    return NextResponse.json({ deleted: true });
  });
}
