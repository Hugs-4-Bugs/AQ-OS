import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import { canUserAccessLead } from '@/lib/lead-resolution';
import { executeAICompletion } from '@/lib/ai/ai-provider';
import { analyzeWebsite, type WebsiteScore } from '@/lib/lead-discovery/website-scorer';
import {
  AI_CONSENT_REQUIRED_CODE,
  isAiConsentErrorMessage,
} from '@/lib/ai/consent-gate';
import type { WebsiteAnalysisResult } from '@/lib/types';

// POST /api/leads/[id]/analyze-website — Website analysis
//
// NEW-01 §2.3 honesty fix: this route previously asked the LLM to
// "make educated assessments" about a site it never fetched — fabricated
// uiUx/seo/content scores presented as an analysis. The route now runs
// the SAME measured scorer the discovery/company-research/pipeline
// paths use (real fetch, SSRF-safe, robots-respecting), maps the
// measured signals onto the response shape, and only uses the LLM to
// WORD a summary that is grounded in — and limited to — the measured
// evidence. Every response carries an explicit `basis`:
//   'measured'    — a real fetch produced these numbers
//   'unreachable' — the site could not be fetched; the honest result
//                   says so and offers NO invented scores (no AI call).
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(_request, async (user) => {
  try {
    const { id } = await params;

    const lead = await db.lead.findUnique({
      where: { id },
      include: {
        communications: { orderBy: { createdAt: 'desc' }, take: 3 },
      },
    });

    if (!lead) {
      return NextResponse.json({ error: 'Lead not found' }, { status: 404 });
    }

    // ACCOUNT ISOLATION: analysis output embeds the lead's profile and
    // communication context — restrict to owner / same non-null org.
    if (!canUserAccessLead(lead, user)) {
      return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
    }

    if (!lead.website) {
      return NextResponse.json(
        { error: 'Lead does not have a website URL' },
        { status: 400 }
      );
    }

    const websiteUrl = lead.website.startsWith('http')
      ? lead.website
      : `https://${lead.website}`;

    // ── MEASURED analysis (real fetch — the established scorer) ─────
    const measured = await analyzeWebsite(websiteUrl, lead.businessName, lead.niche || 'business');

    // ── Unreachable site: the honest result — no fabricated scores ─
    if (!measured.hasWebsite) {
      const unreachable: WebsiteAnalysisResult & { basis: 'unreachable' } = {
        uiUxScore: measured.overallScore,
        mobileResponsiveness: 'poor',
        seoAssessment: 'poor',
        contentQuality: 'poor',
        ctaEffectiveness: 'poor',
        overallScore: measured.overallScore,
        recommendedImprovements: [
          {
            priority: 'high',
            area: 'Website availability',
            suggestion:
              'The website could not be fetched during the measured analysis. Fix hosting/DNS availability first — an unreachable site cannot convert visitors.',
          },
        ],
        analysisSummary:
          `Measured result: the website ${websiteUrl} could not be fetched, so every score below reflects ` +
          'that availability failure rather than guessed page quality. No AI-generated assessment is offered for a site that was never fetched — enrich or fix the site URL and re-run.',
        basis: 'unreachable',
      };
      return NextResponse.json({ analysis: unreachable, basis: 'unreachable' });
    }

    // ── Deterministic mapping of the MEASURED signals ──────────────
    const bucket = (score: number): WebsiteAnalysisResult['seoAssessment'] =>
      score >= 80 ? 'excellent' : score >= 60 ? 'good' : score >= 40 ? 'average' : 'poor';

    const measuredImprovements: WebsiteAnalysisResult['recommendedImprovements'] = [];
    if (!measured.isMobile) {
      measuredImprovements.push({ priority: 'high', area: 'Mobile experience', suggestion: 'No responsive viewport meta tag was detected on the measured homepage.' });
    }
    if (!measured.hasSSL) {
      measuredImprovements.push({ priority: 'high', area: 'Security', suggestion: 'The site is not served over HTTPS — browsers warn visitors and trust drops.' });
    }
    if (measured.loadSpeed === 'slow') {
      measuredImprovements.push({ priority: 'medium', area: 'Performance', suggestion: 'The measured load time was slow — reduce page weight and defer heavy scripts.' });
    }
    if (!measured.hasContactInfo) {
      measuredImprovements.push({ priority: 'medium', area: 'Contact visibility', suggestion: 'No contact details were detected on the measured pages — make it easy to reach you.' });
    }
    if (!measured.hasOnlineBooking) {
      measuredImprovements.push({ priority: 'medium', area: 'Online booking', suggestion: 'No online booking flow was detected on the measured pages.' });
    }
    for (const gap of measured.gaps.slice(0, 5)) {
      measuredImprovements.push({ priority: 'medium', area: 'Measured gap', suggestion: gap });
    }

    const deterministicSummary =
      `Measured analysis of ${websiteUrl}: overall ${measured.overallScore}/100, SEO score ` +
      `${measured.seoScore}/100, ${measured.isMobile ? 'mobile-friendly' : 'not mobile-friendly'}, ` +
      `${measured.hasSSL ? 'HTTPS secured' : 'no HTTPS'}, ${measured.loadSpeed} load speed` +
      (measured.gaps.length > 0 ? `. Detected gaps: ${measured.gaps.slice(0, 3).join('; ')}` : '.');

    // ── AI narrative — grounded in the measured JSON ONLY ──────────
    let analysisSummary = deterministicSummary;
    const completion = await executeAICompletion({
      messages: [
        {
          role: 'system',
          content:
            'You are a web analyst summarizing MEASURED website analysis results. ' +
            'You are given only measured facts from a real fetch (scores, signals, detected gaps). ' +
            'STRICT RULES: (1) Use ONLY the provided measured data — never invent scores, tools, ' +
            'or findings that are not in the data. (2) Write a 2-3 sentence summary that names the ' +
            'strongest measured issues and the highest-value fixes. (3) Plain text only, no JSON, no markdown.',
        },
        {
          role: 'user',
          content:
            `Measured analysis JSON: ${JSON.stringify(measured)}\n\n` +
            `Business context: ${lead.businessName} (${lead.niche || 'unknown niche'}, ${lead.country || 'unknown country'}).\n\n` +
            'Write the analysis summary strictly from the measured JSON.',
        },
      ],
    }, user.id, 'lead_website_analysis');

    if (completion.success && completion.content) {
      // Grounded AI wording of the measured story (data unchanged — the
      // numbers below are all measured; only this narrative is AI-worded).
      analysisSummary = completion.content.trim().slice(0, 900);
    } else if (completion.errorCode === AI_CONSENT_REQUIRED_CODE || isAiConsentErrorMessage(completion.error)) {
      // Consent-blocked analysis is a client-actionable permission state —
      // return 403 with a machine-readable code so the UI can offer a
      // one-click consent grant + retry (same contract as before).
      return NextResponse.json(
        { error: completion.error, code: AI_CONSENT_REQUIRED_CODE },
        { status: 403 }
      );
    }
    // Any other AI failure: keep the deterministic measured summary — the
    // measured numbers and improvements are returned either way.

    const analysis: WebsiteAnalysisResult & { basis: 'measured' } = {
      uiUxScore: measured.overallScore,
      mobileResponsiveness: measured.isMobile ? (measured.loadSpeed === 'fast' ? 'good' : 'average') : 'poor',
      seoAssessment: bucket(measured.seoScore),
      contentQuality: measured.hasContactInfo && measured.hasSocialLinks ? 'good' : measured.hasContactInfo ? 'average' : 'poor',
      ctaEffectiveness: measured.hasOnlineBooking ? 'good' : measured.hasContactInfo ? 'average' : 'poor',
      overallScore: measured.overallScore,
      recommendedImprovements: measuredImprovements.length > 0
        ? measuredImprovements.slice(0, 8)
        : [{ priority: 'low', area: 'Overall health', suggestion: 'No high-priority issues were detected in the measured analysis.' }],
      analysisSummary,
      basis: 'measured',
    };

    return NextResponse.json({ analysis, basis: 'measured' });
  } catch (error) {
    console.error('Error analyzing website:', error);
    return NextResponse.json(
      { error: 'Failed to analyze website' },
      { status: 500 }
    );
  }
  });
}

// Exposed for focused unit tests of the deterministic bucket mapping.
export function measuredBucket(score: number): 'excellent' | 'good' | 'average' | 'poor' {
  return score >= 80 ? 'excellent' : score >= 60 ? 'good' : score >= 40 ? 'average' : 'poor';
}
