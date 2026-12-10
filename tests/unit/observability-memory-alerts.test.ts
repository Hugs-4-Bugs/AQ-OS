import { getHeapStatistics } from 'node:v8';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/observability/api-monitor', () => ({
  apiMonitor: {
    getSummary: () => ({
      errorRate: 0,
      totalRequests: 0,
      totalErrors: 0,
      avgResponseTimeMs: 0,
      slowEndpoints: [],
      statusCodeDistribution: { '5xx': 0 },
      requestsPerMinute: 0,
    }),
    getAllEndpointStats: () => [],
  },
}));

vi.mock('@/lib/observability/metrics-collector', () => ({
  metricsCollector: {
    getMetrics: () => ({ counters: [] }),
    incrementCounter: vi.fn(),
  },
}));

vi.mock('@/lib/observability/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { AlertEngine, _resetAlertStateForTests } from '@/lib/observability/alerts';

describe('memory alert thresholds', () => {
  beforeEach(() => {
    _resetAlertStateForTests();
  });

  it('uses the V8 heap limit and hysteresis instead of allocated heapTotal', () => {
    const v8HeapLimit = getHeapStatistics().heap_size_limit;
    // 81% of the V8 limit must fire even though it is only ~82% of the
    // allocated heap. This distinguishes the V8-limit calculation from the
    // former heapTotal-based threshold (>85%).
    let heapUsed = v8HeapLimit * 0.81;
    const memorySpy = vi.spyOn(process, 'memoryUsage').mockImplementation(() => ({
      rss: 100,
      heapTotal: v8HeapLimit * 0.99,
      heapUsed,
      external: 0,
      arrayBuffers: 0,
    }));

    const engine = new AlertEngine();
    const first = engine.evaluateAll();
    expect(
      first.some(alert => alert.name === 'High Memory Usage') ||
      engine.getActiveAlerts().some(alert => alert.name === 'High Memory Usage')
    ).toBe(true);
    expect(first.some(alert => alert.name === 'Critical Memory Usage')).toBe(false);

    // Drop below the firing threshold but remain above the lower resolve
    // threshold. The alert must stay active rather than flap every tick.
    heapUsed = v8HeapLimit * 0.75;
    expect(engine.evaluateAll()).toHaveLength(0);
    expect(engine.getActiveAlerts().some(alert => alert.name === 'High Memory Usage')).toBe(true);

    heapUsed = v8HeapLimit * 0.65;
    expect(engine.evaluateAll()).toHaveLength(0);
    expect(engine.getActiveAlerts().some(alert => alert.name === 'High Memory Usage')).toBe(false);

    memorySpy.mockRestore();
  });
});
