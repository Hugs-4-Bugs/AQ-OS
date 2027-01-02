// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Metrics Export (NEW-06)
// Covers: RFC-4180 CSV (watermark row, escaping verified by
// round-tripping through the CRM parser), JSON shape + watermark, and
// permission data (exportedBy) present in both formats.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect } from 'vitest';
import { parseCsv } from '@/lib/crm/import-export-service';
import {
  exportMetricsCsv,
  exportMetricsJson,
  buildExportWatermark,
  metricsExportFilename,
  METRICS_EXPORT_NOTE,
  type MetricsExportInput,
} from '@/lib/analytics/metrics/metrics-export';
import type { ComputedMetric, UnavailableMetric } from '@/lib/analytics/metrics/metrics-computation';
import { getMetricDefinition } from '@/lib/analytics/metrics/metric-catalog';

const from = new Date('2026-01-01T00:00:00.000Z');
const to = new Date('2026-02-01T00:00:00.000Z');

function computed(overrides: Partial<ComputedMetric> = {}): ComputedMetric {
  const id = overrides.id ?? 'discovery_leads_created';
  const def = getMetricDefinition(id)!;
  return {
    id,
    label: def.label,
    value: 12,
    observed: def.observed,
    unit: def.unit,
    computedAt: '2026-02-02T10:00:00.000Z',
    window: { from: from.toISOString(), to: to.toISOString() },
    ...overrides,
  };
}

const unavailable: UnavailableMetric[] = [
  { id: 'sender_reputation', reason: 'No sender-reputation feed exists.' },
];

const input: MetricsExportInput = {
  metrics: [
    computed(),
    computed({ id: 'research_completion_rate', value: 0.75, observed: false }),
    computed({ id: 'score_distribution_buckets', value: { '0_20': 3, '81_100': 1 } }),
    computed({ id: 'email_bounce_rate', value: null, note: 'No emails sent in the window.' }),
    // Label with CSV-hostile characters (comma, quotes, newline) to
    // prove RFC-4180 escaping.
    computed({ id: 'deal_values_won', label: 'Deal values, "won" total\n(all currencies)' }),
  ],
  unavailable,
  exportedBy: 'user-42',
  window: { from, to },
};

describe('exportMetricsCsv', () => {
  const { content, watermark } = exportMetricsCsv(input);

  it('starts with the documented header row', () => {
    const rows = parseCsv(content);
    expect(rows.rows[0]).toEqual([
      'metric_id', 'label', 'value', 'unit', 'observed', 'category', 'formula',
    ]);
  });

  it('emits the watermark row right after the header with exporter identity and note', () => {
    const rows = parseCsv(content);
    expect(rows.rows[1][0]).toBe('#watermark');
    const parsedWatermark = JSON.parse(rows.rows[1][2]) as Record<string, unknown>;
    expect(parsedWatermark.exportedBy).toBe('user-42');
    expect(typeof parsedWatermark.exportedAt).toBe('string');
    expect(parsedWatermark.window).toEqual({ from: from.toISOString(), to: to.toISOString() });
    expect(parsedWatermark.note).toBe(METRICS_EXPORT_NOTE);
    expect(watermark.exportedBy).toBe('user-42');
  });

  it('the watermark note distinguishes observed values from derived ratios', () => {
    expect(METRICS_EXPORT_NOTE).toBe(
      'Values computed from AcquisitionOS records; ratios are derived values, not observations'
    );
    expect(content).toContain('ratios are derived values, not observations');
  });

  it('writes one row per metric with catalog category + formula', () => {
    const rows = parseCsv(content);
    expect(rows.rows).toHaveLength(2 + input.metrics.length); // header + watermark + metrics
    const leadRow = rows.rows.find((row) => row[0] === 'discovery_leads_created')!;
    expect(leadRow[1]).toBe('Leads created');
    expect(leadRow[2]).toBe('12');
    expect(leadRow[3]).toBe('count');
    expect(leadRow[4]).toBe('true');
    expect(leadRow[5]).toBe('discovery');
    expect(leadRow[6]).toContain('COUNT(Lead)');
  });

  it('marks derived metrics observed=false and rates keep full precision', () => {
    const rows = parseCsv(content);
    const rateRow = rows.rows.find((row) => row[0] === 'research_completion_rate')!;
    expect(rateRow[2]).toBe('0.75');
    expect(rateRow[4]).toBe('false');
  });

  it('serializes distribution values as JSON and null values as empty cells', () => {
    const rows = parseCsv(content);
    const distRow = rows.rows.find((row) => row[0] === 'score_distribution_buckets')!;
    expect(JSON.parse(distRow[2])).toEqual({ '0_20': 3, '81_100': 1 });
    const nullRow = rows.rows.find((row) => row[0] === 'email_bounce_rate')!;
    expect(nullRow[2]).toBe('');
  });

  it('escapes commas, quotes and newlines per RFC-4180 (round-trips through the parser)', () => {
    const rows = parseCsv(content);
    const hostileRow = rows.rows.find((row) => row[0] === 'deal_values_won')!;
    expect(hostileRow[1]).toBe('Deal values, "won" total\n(all currencies)');
    // The raw CSV must quote + double the embedded quotes.
    expect(content).toContain('"Deal values, ""won"" total\n(all currencies)"');
    // CRLF line endings per RFC-4180.
    expect(content).toContain('\r\n');
  });

  it('uses CRLF record separators', () => {
    expect(content.endsWith('\r\n')).toBe(true);
    // 7 records (header + watermark + 5 metrics) → 8 CRLF-separated
    // chunks; the embedded newline inside the quoted label does NOT
    // split a record.
    expect(content.split('\r\n')).toHaveLength(8);
    expect(content.split('\r\n').slice(0, -1).every((chunk) => chunk.includes(',') || chunk === '')).toBe(true);
  });
});

describe('exportMetricsJson', () => {
  const { content, watermark } = exportMetricsJson(input);

  it('embeds the watermark object with exporter identity and window', () => {
    const payload = JSON.parse(content);
    expect(payload.watermark).toEqual(watermark);
    expect(payload.watermark.exportedBy).toBe('user-42');
    expect(payload.watermark.window).toEqual({ from: from.toISOString(), to: to.toISOString() });
    expect(payload.watermark.note).toBe(METRICS_EXPORT_NOTE);
  });

  it('has the documented shape: watermark + metrics + unavailable', () => {
    const payload = JSON.parse(content);
    expect(Object.keys(payload).sort()).toEqual(['metrics', 'unavailable', 'watermark']);
    expect(payload.metrics).toHaveLength(5);
    expect(payload.unavailable).toEqual(unavailable);
  });

  it('keeps per-metric observed flags, units, windows and honest notes', () => {
    const payload = JSON.parse(content);
    const lead = payload.metrics.find((m: ComputedMetric) => m.id === 'discovery_leads_created');
    expect(lead.observed).toBe(true);
    expect(lead.unit).toBe('count');
    expect(lead.window.from).toBe(from.toISOString());
    const bounce = payload.metrics.find((m: ComputedMetric) => m.id === 'email_bounce_rate');
    expect(bounce.value).toBeNull();
    expect(bounce.note).toMatch(/No emails sent/i);
  });

  it('exports the raw values (no rounding or invented data)', () => {
    const payload = JSON.parse(content);
    const rate = payload.metrics.find((m: ComputedMetric) => m.id === 'research_completion_rate');
    expect(rate.value).toBe(0.75);
    expect(rate.observed).toBe(false);
  });
});

describe('buildExportWatermark and filename', () => {
  it('builds a watermark from strings or Dates', () => {
    const wm = buildExportWatermark('u9', { from: '2026-01-01T00:00:00Z', to });
    expect(wm.exportedBy).toBe('u9');
    expect(wm.window.from).toBe('2026-01-01T00:00:00Z');
    expect(wm.window.to).toBe(to.toISOString());
    expect(wm.note).toBe(METRICS_EXPORT_NOTE);
  });

  it('exports nothing user-controlled into the filename', () => {
    expect(metricsExportFilename('csv', from, to)).toBe('acquisitionos-metrics-2026-01-01-to-2026-02-01.csv');
    expect(metricsExportFilename('json', from, to)).toBe('acquisitionos-metrics-2026-01-01-to-2026-02-01.json');
  });
});
