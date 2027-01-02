// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GDPR Deletion Processing Cron Route
// POST /api/cron/gdpr-deletion-processing
//
// Scheduled worker that fulfils the product's erasure promise
// ("permanently deleted within 30 days") by running the complete
// deletion-propagation pass over due erasure requests:
//
//   - requests older than the 30-day grace window are propagated
//     (leads, RAG documents + embeddings, memories, files, provider
//     tokens, integrations, background-job payloads, exports, caches)
//   - legal-retention categories (audit chain, financial records) are
//     retained and reported, never silently deleted
//   - fully idempotent: overlapping ticks, restarts and retries never
//     duplicate work (every operation is a scoped deleteMany; a request
//     carrying a `propagation` report is skipped)
//   - heals partially-failed runs and gaps left by the inline
//     /api/gdpr/delete flow
//
// Protected by CRON_SECRET (same pattern as /api/cron/workflow-scheduler).
// Scheduling note: intended to run daily (e.g. 04:00) — add an entry to
// the cron gateway alongside workflow-scheduler.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { processDeletionQueue } from '@/lib/privacy/account-deletion';

export async function POST(request: NextRequest) {
  // ── Auth: shared cron secret (Bearer) ──────────────────────────
  const authHeader = request.headers.get('authorization');
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return NextResponse.json({ error: 'Cron not configured' }, { status: 500 });
  }
  if (authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const startedAt = Date.now();

  try {
    const result = await processDeletionQueue();

    if (result.failed.length > 0) {
      const { recordSystemEvent } = await import('@/lib/system-event-service');
      void recordSystemEvent({
        type: 'error',
        source: 'cron.gdpr_deletion_processing',
        message: `GDPR deletion processing completed with ${result.failed.length} failed request(s) — the queue is idempotent and will retry them on the next tick.`,
        details: {
          cronRoute: '/api/cron/gdpr-deletion-processing',
          failedRequestIds: result.failed.map((f) => f.requestId),
        },
      }).catch(() => {});
    }

    return NextResponse.json({
      success: true,
      processedCount: result.processed.length,
      processed: result.processed,
      failed: result.failed,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    console.error('[GdprDeletionCron] Failed:', error);
    const { recordSystemEvent } = await import('@/lib/system-event-service');
    void recordSystemEvent({
      type: 'error',
      source: 'cron.gdpr_deletion_processing',
      message: `GDPR deletion processing cron failed: ${
        error instanceof Error ? error.message.slice(0, 100) : 'unknown error'
      }`,
      details: {
        cronRoute: '/api/cron/gdpr-deletion-processing',
        errorPreview: String(error instanceof Error ? error.message : String(error)).slice(0, 200),
      },
    }).catch(() => {});
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : 'Deletion processing failed',
      },
      { status: 500 }
    );
  }
}
