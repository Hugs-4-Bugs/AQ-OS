// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/analytics/metrics (NEW-06, issue #212)
//
// Computes catalog metrics for a bounded window. Session-authenticated
// (withAuth via withPermission) with the insights:read RBAC permission
// enforced on the report. team_activity_totals additionally requires
// team:read — without it the metric is withheld (honest unavailable
// entry), never silently scoped down.
//
// Query params:
//   from, to   — ISO timestamps (defaults: last 30 days; range capped
//                at 366 days — bounded windows only)
//   metrics    — comma-separated catalog ids (default: all available)
//   channel    — optional channel filter for outreach-channel metrics
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withPermission } from '@/lib/auth-middleware';
import { hasPermission, type UserRole } from '@/lib/rbac';
import { computeMetrics } from '@/lib/analytics/metrics/metrics-computation';

const MAX_WINDOW_DAYS = 366;
const DEFAULT_WINDOW_DAYS = 30;

function parseDate(value: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function GET(request: NextRequest) {
  return withPermission(request, 'insights:read', async (user) => {
    try {
      const { searchParams } = new URL(request.url);
      const now = new Date();
      const to = parseDate(searchParams.get('to')) ?? now;
      const from =
        parseDate(searchParams.get('from')) ??
        new Date(to.getTime() - DEFAULT_WINDOW_DAYS * 24 * 60 * 60 * 1000);

      if (searchParams.get('from') && !parseDate(searchParams.get('from'))) {
        return NextResponse.json({ error: 'Invalid "from" — must be an ISO timestamp.' }, { status: 400 });
      }
      if (searchParams.get('to') && !parseDate(searchParams.get('to'))) {
        return NextResponse.json({ error: 'Invalid "to" — must be an ISO timestamp.' }, { status: 400 });
      }
      if (from > to) {
        return NextResponse.json({ error: 'Invalid window — "from" must not be after "to".' }, { status: 400 });
      }
      const spanDays = (to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000);
      if (spanDays > MAX_WINDOW_DAYS) {
        return NextResponse.json(
          { error: `Window too large — the maximum supported range is ${MAX_WINDOW_DAYS} days.` },
          { status: 400 }
        );
      }

      let metricIds: string[] | undefined;
      const metricsParam = searchParams.get('metrics');
      if (metricsParam !== null && metricsParam.trim() !== '') {
        // Unknown ids flow through to computeMetrics, which reports them
        // honestly in `unavailable` — partial results stay useful.
        metricIds = metricsParam
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean);
      }

      const channel = searchParams.get('channel') ?? undefined;
      if (channel && !['email', 'whatsapp', 'linkedin', 'instagram'].includes(channel)) {
        return NextResponse.json(
          { error: 'Invalid "channel" — must be one of: email, whatsapp, linkedin, instagram.' },
          { status: 400 }
        );
      }

      const result = await computeMetrics({
        userId: user.id,
        orgId: user.orgId,
        from,
        to,
        metricIds,
        channel,
        permissions: { teamRead: hasPermission(user.role as UserRole, 'team:read') },
      });

      return NextResponse.json({
        metrics: result.metrics,
        unavailable: result.unavailable,
        window: result.window,
      });
    } catch (error) {
      console.error('[GET /api/analytics/metrics] Error:', error);
      return NextResponse.json({ error: 'Failed to compute metrics.' }, { status: 500 });
    }
  });
}
