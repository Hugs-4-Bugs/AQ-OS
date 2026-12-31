// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/support/diagnostics (NEW-09, #250)
// ═══════════════════════════════════════════════════════════════════
//
// GET  — the caller's own redacted diagnostics bundle + the redaction
//        policy. ACCESS DECISION: following the support routes'
//        convention (user-scoped tickets), every authenticated user
//        reads their OWN workspace bundle — workspace members see
//        their workspace's counts, never another tenant's. There is
//        no staff cross-tenant read here: the bundle is about the
//        caller's own workspace.
// POST — {ticketId}: attach the bundle to one of the caller's tickets
//        (staff may attach to any) as a message with a fenced JSON
//        block, plus a best-effort `support_escalation_created`
//        adoption event (issue #250 recorder wiring).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  DIAGNOSTICS_REDACTION_POLICY,
  attachDiagnosticsToTicket,
  buildRedactedDiagnosticsBundle,
} from '@/lib/support/diagnostics-service';
import { SupportNotFoundError } from '@/lib/support-service';
import { recordSupportEscalationCreated } from '@/lib/onboarding/adoption-recorders';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const bundle = await buildRedactedDiagnosticsBundle({
        actor: {
          id: user.id,
          role: user.role,
          orgId: user.orgId ?? null,
          plan: user.plan,
        },
      });
      return NextResponse.json({ bundle, redactionPolicy: DIAGNOSTICS_REDACTION_POLICY });
    } catch (error) {
      console.error('[SupportDiagnostics] GET failed:', error);
      return NextResponse.json(
        { error: 'Failed to build diagnostics bundle' },
        { status: 500 }
      );
    }
  });
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const body = await request.json().catch(() => null);
      const ticketId =
        body && typeof body === 'object' && typeof (body as { ticketId?: unknown }).ticketId === 'string'
          ? (body as { ticketId: string }).ticketId
          : '';
      if (!ticketId) {
        return NextResponse.json({ error: 'ticketId is required' }, { status: 400 });
      }

      const { messageId, ticketNumber, bundle } = await attachDiagnosticsToTicket({
        actor: {
          id: user.id,
          role: user.role,
          orgId: user.orgId ?? null,
          plan: user.plan,
        },
        ticketId,
      });

      // Best-effort adoption telemetry (idempotent, never-throw):
      // attaching diagnostics marks the moment this ticket became an
      // escalation with real context attached. It must never block or
      // fail the response.
      try {
        await recordSupportEscalationCreated({
          userId: user.id,
          ticketNumber,
        });
      } catch {
        // Swallowed by design — telemetry is never allowed to break
        // the attach (the recorder itself is never-throw too).
      }

      return NextResponse.json({
        attached: true,
        messageId,
        ticketNumber,
        bundle,
        redactionPolicy: DIAGNOSTICS_REDACTION_POLICY,
      });
    } catch (error) {
      if (error instanceof SupportNotFoundError) {
        // 404 for both "missing" and "not yours" — support convention:
        // never leak another tenant's ticket existence.
        return NextResponse.json({ error: 'Ticket not found' }, { status: 404 });
      }
      console.error('[SupportDiagnostics] POST failed:', error);
      return NextResponse.json(
        { error: 'Failed to attach diagnostics to ticket' },
        { status: 500 }
      );
    }
  });
}
