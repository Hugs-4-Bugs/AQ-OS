// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/cron/social-publisher (W4-A)
//
// The scheduled-publishing heartbeat: executes APPROVED social
// external actions whose plan.scheduledFor is due (see
// external-action-service.runDueScheduledSocialActions). Protected
// by the shared CRON_SECRET, same pattern as the other cron routes.
//
// Recommended cadence: every 5 minutes (docs/operations/CRON-JOBS.md).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { runDueScheduledSocialActions } from '@/lib/social/external-action-service';

export async function POST(request: NextRequest) {
  const authHeader = request.headers.get('authorization');
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    console.error('[Cron SocialPublisher] CRON_SECRET not configured');
    return NextResponse.json({ error: 'Cron not configured' }, { status: 500 });
  }
  if (authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const url = new URL(request.url);
    const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined;
    const result = await runDueScheduledSocialActions(
      Number.isFinite(limit) ? { limit } : undefined
    );
    return NextResponse.json({
      success: true,
      data: result,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[Cron SocialPublisher] processing error:', error);
    return NextResponse.json({ error: 'Cron job failed' }, { status: 500 });
  }
}
