// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Webhook Endpoint Detail (NEW-07)
// /api/webhooks/endpoints/[id] — session-authenticated owner routes.
//
// GET    : endpoint detail + delivery log (paginated)
// PATCH  : update url/events/description, or pause/resume via status
// DELETE : remove the endpoint and its delivery log
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  getWebhookEndpoint,
  getWebhookDeliveryLog,
  updateWebhookEndpoint,
  pauseWebhookEndpoint,
  resumeWebhookEndpoint,
  deleteWebhookEndpoint,
  WebhookServiceError,
} from '@/lib/webhooks/outbound-webhook-service';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    try {
      const { id } = await context.params;
      const { searchParams } = new URL(request.url);
      const limit = Math.min(Math.max(1, Number.parseInt(searchParams.get('limit') ?? '20', 10) || 20), 100);
      const offset = Math.max(0, Number.parseInt(searchParams.get('offset') ?? '0', 10) || 0);

      const endpoint = await getWebhookEndpoint(id, user.id);
      const log = await getWebhookDeliveryLog(id, user.id, { limit, offset });
      return NextResponse.json({
        endpoint,
        deliveries: log.deliveries,
        pagination: { limit: log.limit, offset: log.offset, total: log.total },
      });
    } catch (error) {
      if (error instanceof WebhookServiceError) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
      }
      console.error('[webhooks] get endpoint failed:', error);
      return NextResponse.json({ error: 'Failed to fetch webhook endpoint.' }, { status: 500 });
    }
  });
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    try {
      const { id } = await context.params;
      const body = (await request.json()) as Record<string, unknown>;

      // Pause/resume via { status: 'paused' | 'active' }; url/events/
      // description via their fields. Both can be combined safely.
      if (body.status !== undefined) {
        if (body.status === 'paused') {
          await pauseWebhookEndpoint(id, user.id, typeof body.pausedReason === 'string' ? body.pausedReason : undefined);
        } else if (body.status === 'active') {
          await resumeWebhookEndpoint(id, user.id);
        } else {
          return NextResponse.json(
            { error: 'status must be "active" or "paused".', code: 'INVALID_STATUS' },
            { status: 400 }
          );
        }
      }

      const updated = await updateWebhookEndpoint({
        endpointId: id,
        userId: user.id,
        url: body.url as string | undefined,
        events: Array.isArray(body.events) ? (body.events as string[]) : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
      });

      return NextResponse.json({ endpoint: updated });
    } catch (error) {
      if (error instanceof WebhookServiceError) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
      }
      console.error('[webhooks] update endpoint failed:', error);
      return NextResponse.json({ error: 'Failed to update webhook endpoint.' }, { status: 500 });
    }
  });
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    try {
      const { id } = await context.params;
      await deleteWebhookEndpoint(id, user.id);
      return NextResponse.json({ deleted: true });
    } catch (error) {
      if (error instanceof WebhookServiceError) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
      }
      console.error('[webhooks] delete endpoint failed:', error);
      return NextResponse.json({ error: 'Failed to delete webhook endpoint.' }, { status: 500 });
    }
  });
}
