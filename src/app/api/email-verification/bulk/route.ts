// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST/GET /api/email-verification/bulk (#191/#223)
//
// POST: start a MillionVerifier bulk verification job for a list of
//       emails (upload → provider verifies asynchronously).
// GET : list the caller's bulk verification jobs (tenant-scoped).
//
// The upload itself is billed by MillionVerifier in bulk credits —
// the job state, partial failures and honest error reasons (including
// insufficient credits) are visible on every job row. NO live provider
// call happens in tests (fetch is mocked there).
// ═══════════════════════════════════════════════════════════════════

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { startBulkVerificationJob, listBulkVerificationJobs, MAX_BULK_EMAILS_PER_JOB } from '@/lib/email/millionverifier-bulk';
import {
  resolveProviderCredential,
  assertProviderCallAllowed,
} from '@/lib/integrations/provider-credentials';

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const body = (await request.json().catch(() => ({}))) as { emails?: unknown };
      const emails = Array.isArray(body.emails) ? body.emails : null;
      if (!emails || emails.length === 0) {
        return NextResponse.json({ error: 'emails[] is required (a non-empty array).' }, { status: 400 });
      }
      if (emails.length > MAX_BULK_EMAILS_PER_JOB) {
        return NextResponse.json(
          { error: `A bulk job is limited to ${MAX_BULK_EMAILS_PER_JOB} emails. Split the list and submit multiple jobs.` },
          { status: 400 }
        );
      }
      // Phase 2 (#151): resolve the credential centrally (workspace BYOK
      // first, then platform env) and enforce the workspace budget guard
      // BEFORE the paid bulk upload.
      const resolved = await resolveProviderCredential({
        provider: 'millionverifier',
        orgId: user.orgId,
      });
      if (!resolved.apiKey) {
        return NextResponse.json(
          { error: 'MillionVerifier is not connected. Save a workspace MillionVerifier credential (or configure the platform key) first.' },
          { status: 400 }
        );
      }
      const decision = await assertProviderCallAllowed({
        provider: 'millionverifier',
        orgId: user.orgId,
      });
      if (!decision.allowed) {
        return NextResponse.json({ error: decision.message, code: decision.reason }, { status: 409 });
      }
      const result = await startBulkVerificationJob({
        emails: emails.map((e) => String(e)),
        userId: user.id,
        orgId: user.orgId,
        apiKeyOverride: resolved.apiKey,
      });
      if (!result.ok) {
        return NextResponse.json(
          { error: result.error, jobId: result.jobId ?? undefined, rejectedEmails: result.rejectedEmails ?? [] },
          { status: 400 }
        );
      }
      return NextResponse.json({
        jobId: result.jobId,
        status: result.status,
        rejectedEmails: result.rejectedEmails ?? [],
      });
    } catch (error) {
      console.error('[API /email-verification/bulk] Error:', error);
      return NextResponse.json({ error: 'Failed to start bulk verification' }, { status: 500 });
    }
  });
}

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const jobs = await listBulkVerificationJobs(user.id);
      return NextResponse.json({ jobs });
    } catch (error) {
      console.error('[API /email-verification/bulk] Error:', error);
      return NextResponse.json({ error: 'Failed to list bulk verification jobs' }, { status: 500 });
    }
  });
}
