// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Webhook Replay / Recovery (NEW-07)
// POST /api/webhooks/endpoints/[id]/replay
// Body: { deliveryId?: string } OR { allDead: true }
//
// Resets deliveries to pending (attempts 0) and then immediately runs
// a bounded processDueDeliveries pass. The fetch implementation is
// passed EXPLICITLY (the service never performs implicit network I/O);
// tests inject fakes.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  replayDelivery,
  replayAllDead,
  processDueDeliveries,
  WebhookServiceError,
} from '@/lib/webhooks/outbound-webhook-service';

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    try {
      const { id } = await context.params;
      let body: Record<string, unknown> = {};
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }

      let replayed: number;
      if (body.allDead === true) {
        replayed = await replayAllDead(id, user.id);
      } else if (typeof body.deliveryId === 'string' && body.deliveryId) {
        await replayDelivery(body.deliveryId, user.id);
        replayed = 1;
      } else {
        return NextResponse.json(
          { error: 'Provide { deliveryId } to replay one delivery, or { allDead: true } to replay every dead delivery.' },
          { status: 400 }
        );
      }

      // Run one bounded delivery pass so the replay takes effect now.
      // The fetch implementation is injected EXPLICITLY here (the
      // service refuses implicit network I/O).
      const deliveryResult = await processDueDeliveries({
        fetchImpl: fetch,
        limit: 25,
      });

      return NextResponse.json({ replayed, deliveryResult });
    } catch (error) {
      if (error instanceof WebhookServiceError) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
      }
      console.error('[webhooks] replay failed:', error);
      return NextResponse.json({ error: 'Failed to replay webhook deliveries.' }, { status: 500 });
    }
  });
}
