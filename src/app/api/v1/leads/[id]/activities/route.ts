// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Public API v1 — /api/v1/leads/[id]/activities (NEW-07)
// GET: activity history for a lead owned by the key's tenant
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withApiKey } from '@/lib/api-v1/middleware';
import { v1ListLeadActivities, v1GetLead, V1ApiError } from '@/lib/api-v1/lead-queries';
import { getRequiredScope } from '@/lib/api-v1/scope-map';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return withApiKey(
    request,
    async (req, apiKeyContext) => {
      try {
        const { id } = await context.params;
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

        const result = await v1ListLeadActivities(id, apiKeyContext, { limit, offset });
        if (result.total === 0) {
          // Distinguish "lead exists but no activity" from "lead not visible
          // to this key": the query helper returns empty for BOTH, so we
          // check lead visibility explicitly.
          const lead = await v1GetLead(id, apiKeyContext);
          if (!lead) {
            return NextResponse.json(
              { error: { code: 'NOT_FOUND', message: 'Lead not found.', requestId: apiKeyContext.requestId } },
              { status: 404 }
            );
          }
        }

        return NextResponse.json({
          data: result.activities,
          pagination: { limit: result.limit, offset: result.offset, total: result.total },
        });
      } catch (error) {
        if (error instanceof V1ApiError) {
          return NextResponse.json(
            { error: { code: error.code, message: error.message, requestId: apiKeyContext.requestId, details: error.details } },
            { status: error.status }
          );
        }
        console.error('[api-v1] GET /leads/[id]/activities failed:', error);
        return NextResponse.json(
          { error: { code: 'INTERNAL_ERROR', message: 'Failed to list lead activities.', requestId: apiKeyContext.requestId } },
          { status: 500 }
        );
      }
    },
    { requiredScope: getRequiredScope('/api/v1/leads/:id/activities', 'GET') ?? 'leads.read' }
  );
}
