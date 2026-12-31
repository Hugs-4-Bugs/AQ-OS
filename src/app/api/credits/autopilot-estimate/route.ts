// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/credits/autopilot-estimate (NEW-10, #253)
// ═══════════════════════════════════════════════════════════════════
//
// Pre-approval consumption estimate for ONE Autopilot run — visible
// BEFORE the user approves/starts the run (issue #253: no surprises).
//
//   GET  ?autopilotId=<id>   — estimate for a SAVED configuration
//                              (the exact config the manual start
//                              endpoint, POST /api/autopilot/[id]/run,
//                              executes — it receives no body and uses
//                              the saved config).
//   POST { autopilotId }      — same saved-config estimate, for clients
//                              that prefer a body.
//   POST { niches, geography }— PRE-CONFIG PREVIEW: an explicit,
//                              not-yet-saved configuration, validated
//                              by the same parseAutopilotConfig the
//                              create endpoint (POST /api/autopilot)
//                              uses.
//
// The estimate object carries estimateNote + noAutoChargeStatement
// verbatim. Gating matches the credit-transparency routes
// (/api/credits/explain, /api/credits/consumption, /api/credits/
// provider-spend): withAuth — workspace members can view their OWN
// consumption preview; the service scopes every query to the caller's
// userId regardless. This endpoint only ESTIMATES — the runner's own
// pre-flight remains authoritative at run time.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  getAutopilotConsumptionEstimate,
  type AutopilotEstimateConfig,
} from '@/lib/billing/autopilot-estimate';
import { parseAutopilotConfig } from '@/lib/autopilot/service';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const { searchParams } = new URL(request.url);
      const autopilotId = (searchParams.get('autopilotId') || '').trim();

      if (!autopilotId) {
        return NextResponse.json(
          {
            error: 'autopilotId is required — add ?autopilotId=<id> to estimate a saved configuration, or POST { niches, geography } for a pre-config preview.',
          },
          { status: 400 }
        );
      }

      const estimate = await getAutopilotConsumptionEstimate({
        actor: { userId: user.id, orgId: user.orgId ?? null },
        autopilotConfig: { source: 'saved', autopilotId } satisfies AutopilotEstimateConfig,
      });

      if (!estimate.ok) {
        const status = estimate.code === 'NOT_FOUND' ? 404 : 400;
        return NextResponse.json({ error: estimate.error, code: estimate.code }, { status });
      }
      return NextResponse.json(estimate);
    } catch (error) {
      console.error('[AutopilotEstimate] GET failed:', error);
      return NextResponse.json(
        { error: 'Failed to estimate Autopilot consumption' },
        { status: 500 }
      );
    }
  });
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }

      // Saved-config case: { autopilotId }.
      if (typeof body.autopilotId === 'string' && body.autopilotId.trim()) {
        const estimate = await getAutopilotConsumptionEstimate({
          actor: { userId: user.id, orgId: user.orgId ?? null },
          autopilotConfig: {
            source: 'saved',
            autopilotId: body.autopilotId.trim(),
          } satisfies AutopilotEstimateConfig,
        });
        if (!estimate.ok) {
          const status = estimate.code === 'NOT_FOUND' ? 404 : 400;
          return NextResponse.json({ error: estimate.error, code: estimate.code }, { status });
        }
        return NextResponse.json(estimate);
      }

      // Pre-config preview case: { niches, geography } — validated by
      // the SAME parser the create endpoint uses (POST /api/autopilot),
      // so a preview never accepts a config creation would reject.
      const parsed = parseAutopilotConfig(body.niches, body.geography);
      if (!parsed.ok) {
        return NextResponse.json({ error: parsed.error, code: 'VALIDATION' }, { status: 400 });
      }

      const estimate = await getAutopilotConsumptionEstimate({
        actor: { userId: user.id, orgId: user.orgId ?? null },
        autopilotConfig: {
          source: 'explicit',
          niches: parsed.value.niches,
          geography: parsed.value.geography,
        } satisfies AutopilotEstimateConfig,
      });
      if (!estimate.ok) {
        const status = estimate.code === 'NOT_FOUND' ? 404 : 400;
        return NextResponse.json({ error: estimate.error, code: estimate.code }, { status });
      }
      return NextResponse.json(estimate);
    } catch (error) {
      console.error('[AutopilotEstimate] POST failed:', error);
      return NextResponse.json(
        { error: 'Failed to estimate Autopilot consumption' },
        { status: 500 }
      );
    }
  });
}
