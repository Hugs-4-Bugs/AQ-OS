// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Webhook Secret Rotation (NEW-07)
// POST /api/webhooks/endpoints/[id]/rotate-secret
//
// Generates a new signing secret. The plaintext is returned EXACTLY
// ONCE in this response; the old secret stops working immediately.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { rotateWebhookSecret, WebhookServiceError } from '@/lib/webhooks/outbound-webhook-service';

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    try {
      const { id } = await context.params;
      const result = await rotateWebhookSecret(id, user.id);
      return NextResponse.json(result);
    } catch (error) {
      if (error instanceof WebhookServiceError) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
      }
      console.error('[webhooks] rotate secret failed:', error);
      return NextResponse.json({ error: 'Failed to rotate webhook secret.' }, { status: 500 });
    }
  });
}
