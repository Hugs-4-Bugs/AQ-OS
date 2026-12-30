// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Public API v1 — /api/v1/leads (NEW-07)
// GET  : paginated, filtered lead list (scope: leads.read)
// POST : create a lead from the minimal safe field set (leads.write)
// Responses: { data, pagination } | { error: { code, message, requestId } }
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withApiKey } from '@/lib/api-v1/middleware';
import {
  v1ListLeads,
  v1CreateLead,
  V1ApiError,
  type V1LeadOrderByField,
} from '@/lib/api-v1/lead-queries';
import { getRequiredScope } from '@/lib/api-v1/scope-map';

function parsePositiveInt(value: string | null, fallback: number): number {
  if (value === null) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : NaN;
}

export async function GET(request: NextRequest) {
  return withApiKey(
    request,
    async (req, context) => {
      try {
        const { searchParams } = new URL(req.url);

        const limit = parsePositiveInt(searchParams.get('limit'), 20);
        const offset = parsePositiveInt(searchParams.get('offset'), 0);
        if (!Number.isFinite(limit) || limit < 1) {
          throw new V1ApiError(400, 'VALIDATION_ERROR', 'limit must be a positive integer (1-100).', { field: 'limit' });
        }
        if (!Number.isFinite(offset) || offset < 0) {
          throw new V1ApiError(400, 'VALIDATION_ERROR', 'offset must be a non-negative integer.', { field: 'offset' });
        }
        const orderByParam = searchParams.get('orderBy');
        const orderDirection = searchParams.get('orderDirection');
        if (orderDirection !== null && orderDirection !== 'asc' && orderDirection !== 'desc') {
          throw new V1ApiError(400, 'VALIDATION_ERROR', 'orderDirection must be "asc" or "desc".', {
            field: 'orderDirection',
          });
        }

        const result = await v1ListLeads({
          apiKeyContext: context,
          filters: {
            stage: searchParams.get('stage') ?? undefined,
            search: searchParams.get('search') ?? undefined,
            city: searchParams.get('city') ?? undefined,
            country: searchParams.get('country') ?? undefined,
            email: searchParams.get('email') ?? undefined,
            tags: searchParams.get('tags') ?? undefined,
          },
          pagination: { limit, offset },
          orderBy: (orderByParam ?? undefined) as V1LeadOrderByField | undefined,
          orderDirection: orderDirection ?? undefined,
        });

        return NextResponse.json({
          data: result.leads,
          pagination: { limit: result.limit, offset: result.offset, total: result.total },
        });
      } catch (error) {
        if (error instanceof V1ApiError) {
          return NextResponse.json(
            { error: { code: error.code, message: error.message, requestId: context.requestId, details: error.details } },
            { status: error.status }
          );
        }
        console.error('[api-v1] GET /leads failed:', error);
        return NextResponse.json(
          { error: { code: 'INTERNAL_ERROR', message: 'Failed to list leads.', requestId: context.requestId } },
          { status: 500 }
        );
      }
    },
    // Scope comes from the central map so route and docs can never drift.
    { requiredScope: getRequiredScope('/api/v1/leads', 'GET') ?? 'leads.read' }
  );
}

export async function POST(request: NextRequest) {
  return withApiKey(
    request,
    async (req, context) => {
      try {
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          throw new V1ApiError(400, 'VALIDATION_ERROR', 'Request body must be valid JSON.');
        }
        if (typeof body !== 'object' || body === null) {
          throw new V1ApiError(400, 'VALIDATION_ERROR', 'Request body must be a JSON object.');
        }
        const input = body as Record<string, unknown>;

        const { lead } = await v1CreateLead(
          {
            businessName: input.businessName,
            website: input.website,
            email: input.email,
            phone: input.phone,
            city: input.city,
            country: input.country,
            niche: input.niche,
            ownerName: input.ownerName,
          },
          context
        );

        return NextResponse.json({ data: lead }, { status: 201 });
      } catch (error) {
        if (error instanceof V1ApiError) {
          return NextResponse.json(
            { error: { code: error.code, message: error.message, requestId: context.requestId, details: error.details } },
            { status: error.status }
          );
        }
        console.error('[api-v1] POST /leads failed:', error);
        return NextResponse.json(
          { error: { code: 'INTERNAL_ERROR', message: 'Failed to create lead.', requestId: context.requestId } },
          { status: 500 }
        );
      }
    },
    { requiredScope: getRequiredScope('/api/v1/leads', 'POST') ?? 'leads.write' }
  );
}
