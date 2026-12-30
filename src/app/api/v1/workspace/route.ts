// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Public API v1 — /api/v1/workspace (NEW-07)
// GET: honest minimal workspace descriptor for the key's tenant
// (owner id, workspace name if the key is workspace-bound, plan).
// No seat/billing internals are exposed.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withApiKey } from '@/lib/api-v1/middleware';
import { v1GetWorkspace, V1ApiError } from '@/lib/api-v1/lead-queries';
import { getRequiredScope } from '@/lib/api-v1/scope-map';

export async function GET(request: NextRequest) {
  return withApiKey(
    request,
    async (_req, context) => {
      try {
        const workspace = await v1GetWorkspace(context);
        return NextResponse.json({ data: workspace });
      } catch (error) {
        if (error instanceof V1ApiError) {
          return NextResponse.json(
            { error: { code: error.code, message: error.message, requestId: context.requestId, details: error.details } },
            { status: error.status }
          );
        }
        console.error('[api-v1] GET /workspace failed:', error);
        return NextResponse.json(
          { error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch workspace.', requestId: context.requestId } },
          { status: 500 }
        );
      }
    },
    { requiredScope: getRequiredScope('/api/v1/workspace', 'GET') ?? 'leads.read' }
  );
}
