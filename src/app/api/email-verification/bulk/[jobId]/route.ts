// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/email-verification/bulk/[jobId] (#191/#223)
//
// Poll a bulk verification job. When the provider reports the file is
// finished, the reconciliation (download + idempotent verdict upsert)
// runs automatically and the per-status counts are returned.
// Tenant isolation: a job is only visible to its owner — foreign job
// ids return 404 with no existence leak.
// ═══════════════════════════════════════════════════════════════════

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { pollBulkVerificationJob, getBulkVerificationJob } from '@/lib/email/millionverifier-bulk';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ jobId: string }> }
) {
  return withAuth(request, async (user) => {
    try {
      const { jobId } = await params;
      if (!jobId) {
        return NextResponse.json({ error: 'jobId is required' }, { status: 400 });
      }

      // `poll` query flag: when false, only read the stored state (no
      // provider call). Default true — the UI polls to advance the job.
      const shouldPoll = request.nextUrl.searchParams.get('poll') !== 'false';

      if (!shouldPoll) {
        const job = await getBulkVerificationJob(jobId, user.id);
        if (!job) {
          return NextResponse.json({ error: 'Bulk verification job not found' }, { status: 404 });
        }
        return NextResponse.json({ job });
      }

      try {
        const job = await pollBulkVerificationJob(jobId, user.id);
        return NextResponse.json({ job });
      } catch (err) {
        if (err instanceof Error && err.message.includes('not found')) {
          return NextResponse.json({ error: 'Bulk verification job not found' }, { status: 404 });
        }
        throw err;
      }
    } catch (error) {
      console.error('[API /email-verification/bulk/[jobId]] Error:', error);
      return NextResponse.json({ error: 'Failed to poll bulk verification job' }, { status: 500 });
    }
  });
}
