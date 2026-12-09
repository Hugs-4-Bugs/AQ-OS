import { beforeEach, describe, expect, it, vi } from 'vitest';

const heapLimit = vi.hoisted(() => ({ value: 1000 }));

vi.mock('node:v8', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:v8')>();
  return {
    ...actual,
    getHeapStatistics: () => ({ ...actual.getHeapStatistics(), heap_size_limit: heapLimit.value }),
  };
});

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
    heapLimit.value = 1000;
  });

  it('uses the V8 heap limit and hysteresis instead of allocated heapTotal', () => {
    let heapUsed = 850;
    const memorySpy = vi.spyOn(process, 'memoryUsage').mockImplementation(() => ({
      rss: 100,
      heapTotal: 950,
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
    heapUsed = 750;
    expect(engine.evaluateAll()).toHaveLength(0);
    expect(engine.getActiveAlerts().some(alert => alert.name === 'High Memory Usage')).toBe(true);

    heapUsed = 650;
    expect(engine.evaluateAll()).toHaveLength(0);
    expect(engine.getActiveAlerts().some(alert => alert.name === 'High Memory Usage')).toBe(false);

    memorySpy.mockRestore();
  });
});
