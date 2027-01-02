// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/onboarding/education (NEW-09, issue #215)
// ═══════════════════════════════════════════════════════════════════
//
// GET (no ?id=)  — list of article summaries (no bodies).
// GET ?id=<slug> — full article; records an `education_article_viewed`
//                  adoption event (idempotent) so we can measure which
//                  education content is actually read.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  getEducationArticle,
  getEducationArticleSummaries,
} from '@/lib/onboarding/education';
import { recordEducationArticleViewed } from '@/lib/onboarding/adoption-recorders';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const { searchParams } = new URL(request.url);
      const id = searchParams.get('id');

      if (!id) {
        return NextResponse.json({
          articles: getEducationArticleSummaries(),
        });
      }

      const article = getEducationArticle(id);
      if (!article) {
        return NextResponse.json(
          { error: 'Unknown education article id', code: 'UNKNOWN_ARTICLE' },
          { status: 404 }
        );
      }

      // Idempotent view telemetry — never blocks the response.
      const viewEvent = await recordEducationArticleViewed({
        userId: user.id,
        articleId: article.id,
      });

      return NextResponse.json({ article, viewRecorded: viewEvent.recorded });
    } catch (error) {
      console.error('[OnboardingEducation] GET failed:', error);
      return NextResponse.json(
        { error: 'Failed to load education content' },
        { status: 500 }
      );
    }
  });
}
