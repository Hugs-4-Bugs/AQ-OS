// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Public API v1 — /api/v1/meetings/[id] (NEW-07)
// GET: single meeting (ownership enforced by the key's tenant scope)
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withApiKey } from '@/lib/api-v1/middleware';
import { v1GetMeeting, V1ApiError } from '@/lib/api-v1/lead-queries';
import { getRequiredScope } from '@/lib/api-v1/scope-map';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return withApiKey(
    request,
    async (_req, apiKeyContext) => {
      try {
        const { id } = await context.params;
        const meeting = await v1GetMeeting(id, apiKeyContext);
        if (!meeting) {
          return NextResponse.json(
            { error: { code: 'NOT_FOUND', message: 'Meeting not found.', requestId: apiKeyContext.requestId } },
            { status: 404 }
          );
        }
        return NextResponse.json({ data: meeting });
      } catch (error) {
        if (error instanceof V1ApiError) {
          return NextResponse.json(
            { error: { code: error.code, message: error.message, requestId: apiKeyContext.requestId, details: error.details } },
            { status: error.status }
          );
        }
        console.error('[api-v1] GET /meetings/[id] failed:', error);
        return NextResponse.json(
          { error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch meeting.', requestId: apiKeyContext.requestId } },
          { status: 500 }
        );
      }
    },
    { requiredScope: getRequiredScope('/api/v1/meetings/:id', 'GET') ?? 'leads.read' }
  );
}
