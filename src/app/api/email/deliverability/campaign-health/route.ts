// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/email/deliverability/campaign-health (NEW-02, #208)
//
// Rules-based campaign sender health (documented rule:
// "hard_bounce_rate > 5% with >= 20 sends → needs_attention").
//
//   GET  ?sequenceId=<OutreachSequence id>  — full bounce-attributed computation
//   GET  ?campaignId=<AcquisitionCampaign id> — legacy counters (honest insufficient_data)
//   POST { sequenceId } | { campaignId }    — same computation via body
//
// Session-authenticated; every query inside the service is scoped to
// the calling user. Read-only: throttling/suppression behavior is
// owned by the pre-send gate.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { getCampaignHealth } from '@/lib/email/campaign-health-service';

async function handle(userId: string, sequenceId?: string | null, campaignId?: string | null) {
  const params: { userId: string; sequenceId?: string; campaignId?: string } = { userId };
  if (sequenceId) params.sequenceId = sequenceId;
  if (campaignId) params.campaignId = campaignId;

  if (!params.sequenceId && !params.campaignId) {
    return NextResponse.json(
      { error: 'Provide sequenceId or campaignId (query param or JSON body).' },
      { status: 400 }
    );
  }
  if (params.sequenceId && params.campaignId) {
    return NextResponse.json(
      { error: 'Provide either sequenceId or campaignId, not both.' },
      { status: 400 }
    );
  }

  try {
    const health = await getCampaignHealth(params);
    if (health.status === 'not_found') {
      return NextResponse.json(health, { status: 404 });
    }
    return NextResponse.json(health);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to compute campaign health.';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const { searchParams } = new URL(request.url);
    return handle(user.id, searchParams.get('sequenceId'), searchParams.get('campaignId'));
  });
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const sequenceId = typeof body.sequenceId === 'string' ? body.sequenceId : null;
    const campaignId = typeof body.campaignId === 'string' ? body.campaignId : null;
    return handle(user.id, sequenceId, campaignId);
  });
}
