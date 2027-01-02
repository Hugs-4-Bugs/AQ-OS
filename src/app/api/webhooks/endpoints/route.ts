// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Webhook Endpoint Management (NEW-07)
// /api/webhooks/endpoints — session-authenticated (the OWNER manages
// endpoints here; this is NOT an API-key route).
//
// GET  : list the user's endpoints (never includes secrets)
// POST : register an endpoint; the signing secret is returned in
//        plaintext EXACTLY ONCE in the 201 response.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  registerWebhookEndpoint,
  listWebhookEndpoints,
  WebhookServiceError,
} from '@/lib/webhooks/outbound-webhook-service';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const endpoints = await listWebhookEndpoints(user.id);
      return NextResponse.json({ endpoints });
    } catch (error) {
      console.error('[webhooks] list endpoints failed:', error);
      return NextResponse.json({ error: 'Failed to list webhook endpoints.' }, { status: 500 });
    }
  });
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const body = (await request.json()) as Record<string, unknown>;
      const result = await registerWebhookEndpoint({
        userId: user.id,
        orgId: user.orgId ?? null,
        url: body.url as string,
        events: Array.isArray(body.events) ? (body.events as string[]) : [],
        description: typeof body.description === 'string' ? body.description : undefined,
      });
      // The secret is shown exactly once, in this response only.
      return NextResponse.json(
        { endpoint: result.endpoint, secret: result.secret },
        { status: 201 }
      );
    } catch (error) {
      if (error instanceof WebhookServiceError) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
      }
      console.error('[webhooks] register endpoint failed:', error);
      return NextResponse.json({ error: 'Failed to register webhook endpoint.' }, { status: 500 });
    }
  });
}
