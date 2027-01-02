// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/analytics/metrics/catalog (NEW-06, issue #212)
//
// Read-only catalog summary + full metric definitions (formulas,
// sources, dedup keys, observed/derived flags). Session-authenticated
// with the insights:read permission — the catalog describes report
// semantics, so it follows the same permission path as reports.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withPermission } from '@/lib/auth-middleware';
import { getMetricsCatalogSummary } from '@/lib/analytics/metrics/metrics-computation';
import { METRIC_CATALOG } from '@/lib/analytics/metrics/metric-catalog';

export async function GET(request: NextRequest) {
  return withPermission(request, 'insights:read', async () => {
    return NextResponse.json({
      summary: getMetricsCatalogSummary(),
      metrics: METRIC_CATALOG.map((m) => ({
        id: m.id,
        label: m.label,
        description: m.description,
        category: m.category,
        formula: m.formula,
        sources: m.sources,
        dedupKey: m.dedupKey,
        observed: m.observed,
        unit: m.unit,
        filters: m.filters,
        available: m.available,
        ...(m.unavailableReason ? { unavailableReason: m.unavailableReason } : {}),
      })),
    });
  });
}
