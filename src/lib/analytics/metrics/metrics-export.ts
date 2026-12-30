// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Metrics Export (NEW-06, issue #212)
//
// Permissioned exports of computed metrics. Both formats embed a
// watermark object identifying WHO exported WHAT window — exports
// inherit the same permission path as the computation itself (the
// routes call computeMetrics under withAuth first, then export here).
//
//   - CSV: RFC-4180 via the hand-written serializer from
//     src/lib/crm/import-export-service.ts (quoted fields, doubled
//     quotes, CRLF). A watermark row is emitted right after the
//     header. Columns: metric_id,label,value,unit,observed,category,formula.
//   - JSON: the watermark object plus the metric rows and the honest
//     unavailable list.
//
// The fixed watermark note keeps observed vs derived honest in every
// exported artifact: "Values computed from AcquisitionOS records;
// ratios are derived values, not observations".
// ═══════════════════════════════════════════════════════════════════

import { serializeCsv } from '@/lib/crm/import-export-service';
import { getMetricDefinition, type MetricUnit } from './metric-catalog';
import type { ComputedMetric, UnavailableMetric } from './metrics-computation';

export const METRICS_EXPORT_NOTE =
  'Values computed from AcquisitionOS records; ratios are derived values, not observations';

export interface MetricsExportWindow {
  from: string | Date;
  to: string | Date;
}

export interface MetricsExportInput {
  metrics: ComputedMetric[];
  unavailable?: UnavailableMetric[];
  exportedBy: string;
  window: MetricsExportWindow;
}

export interface MetricsExportWatermark {
  exportedBy: string;
  exportedAt: string;
  window: { from: string; to: string };
  note: string;
}

export interface MetricsExportResult {
  content: string;
  watermark: MetricsExportWatermark;
}

const CSV_HEADER = ['metric_id', 'label', 'value', 'unit', 'observed', 'category', 'formula'];

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

export function buildExportWatermark(exportedBy: string, window: MetricsExportWindow): MetricsExportWatermark {
  return {
    exportedBy,
    exportedAt: new Date().toISOString(),
    window: { from: toIso(window.from), to: toIso(window.to) },
    note: METRICS_EXPORT_NOTE,
  };
}

/** Serialize a metric value for a CSV cell (null → empty, maps → JSON). */
function serializeValue(value: ComputedMetric['value']): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  // Distribution / grouped values keep their key order as serialized.
  return JSON.stringify(value);
}

/** CSV export: header row, watermark row, then one row per metric. */
export function exportMetricsCsv(input: MetricsExportInput): MetricsExportResult {
  const watermark = buildExportWatermark(input.exportedBy, input.window);

  const rows: (string | null | undefined)[][] = [CSV_HEADER];

  // Watermark provenance row (immediately after the header).
  rows.push([
    '#watermark',
    'Export watermark (not a metric)',
    JSON.stringify(watermark),
    '-',
    'false',
    'meta',
    `Provenance row — ${METRICS_EXPORT_NOTE}`,
  ]);

  for (const metric of input.metrics) {
    const def = getMetricDefinition(metric.id);
    rows.push([
      metric.id,
      metric.label,
      serializeValue(metric.value),
      metric.unit,
      metric.observed ? 'true' : 'false',
      def?.category ?? 'unknown',
      def?.formula ?? 'Formula not found in catalog',
    ]);
  }

  return { content: serializeCsv(rows), watermark };
}

/** JSON export: { watermark, metrics, unavailable }. */
export function exportMetricsJson(input: MetricsExportInput): MetricsExportResult {
  const watermark = buildExportWatermark(input.exportedBy, input.window);
  const payload = {
    watermark,
    metrics: input.metrics.map((metric) => ({
      id: metric.id,
      label: metric.label,
      value: metric.value,
      observed: metric.observed,
      unit: metric.unit satisfies MetricUnit,
      computedAt: metric.computedAt,
      window: metric.window,
      ...(metric.note ? { note: metric.note } : {}),
    })),
    unavailable: input.unavailable ?? [],
  };
  return { content: JSON.stringify(payload, null, 2), watermark };
}

/** Suggested filename for Content-Disposition (no user input inside). */
export function metricsExportFilename(format: 'csv' | 'json', from: string | Date, to: string | Date): string {
  const fromKey = toIso(from).slice(0, 10);
  const toKey = toIso(to).slice(0, 10);
  return `acquisitionos-metrics-${fromKey}-to-${toKey}.${format}`;
}
