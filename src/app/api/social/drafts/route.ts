// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/social/drafts (NEW-03)
//
// Central LinkedIn/Instagram DRAFT library. Draft-only by design:
// nothing here publishes anywhere. GET lists the user's drafts
// (filterable, paginated) and — when no platform/status filter is
// applied — also returns `queueStats` (total + counts by
// platform/status) for the searchable queue lifecycle view (#228). Every operation is user-scoped (tenant isolation).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  createSocialDraft,
  listSocialDrafts,
  getSocialDraftQueueStats,
  SOCIAL_PLATFORMS,
  SOCIAL_DRAFT_STATUSES,
} from '@/lib/social/social-draft-service';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const url = new URL(request.url);
    const platform = url.searchParams.get('platform') ?? undefined;
    const status = url.searchParams.get('status') ?? undefined;
    if (platform && !SOCIAL_PLATFORMS.includes(platform as never)) {
      return NextResponse.json({ error: `platform must be one of ${SOCIAL_PLATFORMS.join(', ')}` }, { status: 400 });
    }
    if (status && !SOCIAL_DRAFT_STATUSES.includes(status as never)) {
      return NextResponse.json({ error: `status must be one of ${SOCIAL_DRAFT_STATUSES.join(', ')}` }, { status: 400 });
    }
    const result = await listSocialDrafts({
      userId: user.id,
      platform,
      status,
      leadId: url.searchParams.get('leadId') ?? undefined,
      campaignId: url.searchParams.get('campaignId') ?? undefined,
      limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
      offset: url.searchParams.get('offset') ? Number(url.searchParams.get('offset')) : undefined,
    });
    // Queue stats for the unfiltered queue view (#228): total +
    // counts by platform/status, best-effort (the list already
    // succeeded; these counts never gate anything).
    let queueStats: Awaited<ReturnType<typeof getSocialDraftQueueStats>> | undefined;
    if (!platform && !status) {
      try {
        queueStats = await getSocialDraftQueueStats(user.id);
      } catch {
        queueStats = undefined;
      }
    }
    return NextResponse.json({ ...result, ...(queueStats ? { queueStats } : {}) });
  });
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    const platform = typeof body.platform === 'string' ? body.platform : '';
    const contentType = typeof body.contentType === 'string' ? body.contentType : '';
    const content = typeof body.content === 'string' ? body.content : '';
    if (!platform || !contentType) {
      return NextResponse.json({ error: 'platform and contentType are required.' }, { status: 400 });
    }
    const result = await createSocialDraft({
      userId: user.id,
      orgId: (user as { orgId?: string | null }).orgId ?? null,
      leadId: typeof body.leadId === 'string' && body.leadId ? body.leadId : null,
      campaignId: typeof body.campaignId === 'string' && body.campaignId ? body.campaignId : null,
      platform,
      contentType,
      content,
    });
    if (!result.ok) {
      const status = result.code === 'validation' ? 400 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({ draft: result.draft }, { status: 201 });
  });
}
