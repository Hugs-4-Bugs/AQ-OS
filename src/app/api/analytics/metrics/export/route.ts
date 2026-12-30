// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/analytics/metrics/export (NEW-06, issue #212)
//
// Permissioned export of computed metrics (same permission path as
// the report itself: session auth + insights:read; team:read still
// gates team_activity_totals via computeMetrics). Every export embeds
// a watermark { exportedBy, exportedAt, window, note } — in the CSV
// header-adjacent watermark row and in the JSON payload.
//
// Query params:
//   format — csv | json (required)
//   from, to — ISO timestamps (defaults: last 30 days; capped 366 days)
//   metrics   — optional comma-separated catalog ids
//   channel   — optional channel filter for outreach-channel metrics
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withPermission } from '@/lib/auth-middleware';
import { hasPermission, type UserRole } from '@/lib/rbac';
import { computeMetrics } from '@/lib/analytics/metrics/metrics-computation';
import {
  exportMetricsCsv,
  exportMetricsJson,
  metricsExportFilename,
} from '@/lib/analytics/metrics/metrics-export';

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
      const format = (searchParams.get('format') ?? 'csv').toLowerCase();
      if (format !== 'csv' && format !== 'json') {
        return NextResponse.json({ error: 'Invalid "format" — must be csv or json.' }, { status: 400 });
      }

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

      const metricsParam = searchParams.get('metrics');
      const metricIds =
        metricsParam !== null && metricsParam.trim() !== ''
          ? metricsParam
              .split(',')
              .map((id) => id.trim())
              .filter(Boolean)
          : undefined;

      const channelParam = searchParams.get('channel') ?? undefined;
      if (channelParam && !['email', 'whatsapp', 'linkedin', 'instagram'].includes(channelParam)) {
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
        channel: channelParam,
        permissions: { teamRead: hasPermission(user.role as UserRole, 'team:read') },
      });

      const filename = metricsExportFilename(format, from, to);

      if (format === 'json') {
        const { content } = exportMetricsJson({
          metrics: result.metrics,
          unavailable: result.unavailable,
          exportedBy: user.id,
          window: { from, to },
        });
        return new NextResponse(content, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="${filename}"`,
          },
        });
      }

      const { content } = exportMetricsCsv({
        metrics: result.metrics,
        unavailable: result.unavailable,
        exportedBy: user.id,
        window: { from, to },
      });
      return new NextResponse(content, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
        },
      });
    } catch (error) {
      console.error('[GET /api/analytics/metrics/export] Error:', error);
      return NextResponse.json({ error: 'Failed to export metrics.' }, { status: 500 });
    }
  });
}
