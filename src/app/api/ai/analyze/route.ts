// ═══════════════════════════════════════════════════════════════════
// POST /api/ai/analyze — Trigger AI lead analysis
// Phase 8: Lead Analysis Engine API
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { analyzeLead } from '@/lib/ai/lead-analysis-engine';
import {
  AI_CONSENT_REQUIRED_CODE,
  isAiConsentErrorMessage,
} from '@/lib/ai/consent-gate';

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const body = await request.json();
      const { leadId, force } = body;

      if (!leadId || typeof leadId !== 'string') {
        return NextResponse.json(
          { error: 'leadId is required' },
          { status: 400 }
        );
      }

      const result = await analyzeLead({
        leadId,
        userId: user.id,
        force: force === true,
      });

      if (!result.success) {
        // Consent-blocked analysis is a client-actionable permission
        // state — return 403 with a machine-readable code so the UI can
        // offer a one-click consent grant + retry.
        if (isAiConsentErrorMessage(result.error)) {
          return NextResponse.json(
            { error: result.error, code: AI_CONSENT_REQUIRED_CODE },
            { status: 403 }
          );
        }
        const statusCode = result.error?.includes('Insufficient credits') ? 402 : 500;
        return NextResponse.json(
          { error: result.error },
          { status: statusCode }
        );
      }

      return NextResponse.json({
        success: true,
        analysis: result.analysis,
        creditsDeducted: result.creditsDeducted,
        newBalance: result.newBalance,
      });
    } catch (error) {
      console.error('[API /ai/analyze] Error:', error);
      return NextResponse.json(
        { error: 'Failed to analyze lead' },
        { status: 500 }
      );
    }
  });
}
