// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Public API v1 — /api/v1/meetings (NEW-07)
// GET: paginated meeting list scoped to the key's tenant
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withApiKey } from '@/lib/api-v1/middleware';
import { v1ListMeetings, V1ApiError } from '@/lib/api-v1/lead-queries';
import { getRequiredScope } from '@/lib/api-v1/scope-map';

export async function GET(request: NextRequest) {
  return withApiKey(
    request,
    async (req, context) => {
      try {
        const { searchParams } = new URL(req.url);
        const limitParam = searchParams.get('limit');
        const offsetParam = searchParams.get('offset');
        const limit = limitParam === null ? 20 : Number.parseInt(limitParam, 10);
        const offset = offsetParam === null ? 0 : Number.parseInt(offsetParam, 10);
        if (!Number.isFinite(limit) || limit < 1) {
          throw new V1ApiError(400, 'VALIDATION_ERROR', 'limit must be a positive integer (1-100).', { field: 'limit' });
        }
        if (!Number.isFinite(offset) || offset < 0) {
          throw new V1ApiError(400, 'VALIDATION_ERROR', 'offset must be a non-negative integer.', { field: 'offset' });
        }

        const result = await v1ListMeetings(context, { limit, offset });
        return NextResponse.json({
          data: result.meetings,
          pagination: { limit: result.limit, offset: result.offset, total: result.total },
        });
      } catch (error) {
        if (error instanceof V1ApiError) {
          return NextResponse.json(
            { error: { code: error.code, message: error.message, requestId: context.requestId, details: error.details } },
            { status: error.status }
          );
        }
        console.error('[api-v1] GET /meetings failed:', error);
        return NextResponse.json(
          { error: { code: 'INTERNAL_ERROR', message: 'Failed to list meetings.', requestId: context.requestId } },
          { status: 500 }
        );
      }
    },
    { requiredScope: getRequiredScope('/api/v1/meetings', 'GET') ?? 'leads.read' }
  );
}
