'use client';

// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Analytics Metrics Tab (NEW-06, issue #212)
//
// Metric catalog browser + bounded-window computation + permissioned
// CSV/JSON export. Every value is labeled OBSERVED (directly observed
// count) or DERIVED (ratio/sum/aggregate); metrics that cannot be
// computed honestly are shown with their reason instead of a number.
// The catalog itself documents the exact formula, sources and dedup
// rule for each metric.
// ═══════════════════════════════════════════════════════════════════

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';

interface CatalogMetric {
  id: string;
  label: string;
  description: string;
  category: string;
  formula: string;
  sources: string[];
  dedupKey: string;
  observed: boolean;
  unit: string;
  available: boolean;
  unavailableReason?: string;
}

interface CatalogResponse {
  summary: {
    total: number;
    available: number;
    unavailable: number;
    categories: Array<{ category: string; total: number; metricIds: string[] }>;
  };
  metrics: CatalogMetric[];
}

interface ComputedMetric {
  id: string;
  label: string;
  value: number | Record<string, number> | null;
  observed: boolean;
  unit: string;
  computedAt: string;
  window: { from: string; to: string };
  note?: string;
}

interface ComputeResponse {
  metrics: ComputedMetric[];
  unavailable: Array<{ id: string; reason: string }>;
  window: { from: string; to: string };
}

const MAX_WINDOW_DAYS = 366;

function isoDateToLocalInput(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function defaultFrom(): string {
  return isoDateToLocalInput(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));
}

function defaultTo(): string {
  return isoDateToLocalInput(new Date());
}

function ObservedBadge({ observed }: { observed: boolean }) {
  return (
    <Badge
      variant="outline"
      className={
        observed
          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
          : 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
      }
    >
      {observed ? 'OBSERVED' : 'DERIVED'}
    </Badge>
  );
}

function MetricValue({ metric }: { metric: ComputedMetric }) {
  if (metric.value === null) {
    return (
      <div>
        <span className="text-2xl font-semibold text-muted-foreground">no data</span>
        {metric.note ? <p className="mt-1 text-xs text-muted-foreground">{metric.note}</p> : null}
      </div>
    );
  }
  if (typeof metric.value === 'number') {
    const formatted =
      metric.unit === 'rate'
        ? `${(metric.value * 100).toFixed(1)}%`
        : metric.unit === 'currency'
          ? metric.value.toFixed(2)
          : metric.value.toLocaleString('en-US');
    return (
      <div>
        <span className="text-2xl font-semibold">{formatted}</span>
        {metric.note ? <p className="mt-1 text-xs text-muted-foreground">{metric.note}</p> : null}
      </div>
    );
  }
  const entries = Object.entries(metric.value as Record<string, number>);
  if (entries.length === 0) {
    return <span className="text-sm text-muted-foreground">No records in this window.</span>;
  }
  return (
    <ul className="space-y-1 text-sm">
      {entries.map(([key, value]) => (
        <li key={key} className="flex items-center gap-2">
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{key}</span>
          <span className="font-medium">{value.toLocaleString('en-US')}</span>
        </li>
      ))}
    </ul>
  );
}

export default function AnalyticsMetricsTab() {
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);

  const [from, setFrom] = useState(defaultFrom());
  const [to, setTo] = useState(defaultTo());

  const [computed, setComputed] = useState<ComputeResponse | null>(null);
  const [computing, setComputing] = useState(false);
  const [computeError, setComputeError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/analytics/metrics/catalog');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to load the metric catalog.');
        if (!cancelled) {
          setCatalog(data as CatalogResponse);
          setCatalogError(null);
        }
      } catch (e) {
        if (!cancelled) {
          setCatalogError(e instanceof Error ? e.message : 'Failed to load the metric catalog.');
        }
      } finally {
        if (!cancelled) setCatalogLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const windowDays = useMemo(() => {
    const fromDate = new Date(from);
    const toDate = new Date(to);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) return null;
    return (toDate.getTime() - fromDate.getTime()) / (24 * 60 * 60 * 1000);
  }, [from, to]);

  const windowValid =
    windowDays !== null && windowDays >= 0 && windowDays <= MAX_WINDOW_DAYS;

  const compute = useCallback(async () => {
    setComputing(true);
    setComputeError(null);
    try {
      const params = new URLSearchParams({ from, to });
      const res = await fetch(`/api/analytics/metrics?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to compute metrics.');
      setComputed(data as ComputeResponse);
    } catch (e) {
      setComputeError(e instanceof Error ? e.message : 'Failed to compute metrics.');
    } finally {
      setComputing(false);
    }
  }, [from, to]);

  const exportUrl = useCallback(
    (format: 'csv' | 'json') => `/api/analytics/metrics/export?${new URLSearchParams({ format, from, to }).toString()}`,
    [from, to]
  );

  const metricsByCategory = useMemo(() => {
    if (!catalog || !computed) return null;
    const byId = new Map(computed.metrics.map((m) => [m.id, m]));
    const unavailableById = new Map(computed.unavailable.map((u) => [u.id, u.reason]));
    return catalog.summary.categories
      .map((category) => ({
        category: category.category,
        entries: category.metricIds
          .map((id) => {
            const definition = catalog.metrics.find((m) => m.id === id);
            if (!definition) return null;
            const value = byId.get(id);
            const unavailableReason = unavailableById.get(id);
            return { definition, value, unavailableReason };
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
      }))
      .filter((group) => group.entries.length > 0);
  }, [catalog, computed]);

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Metrics (NEW-06)</CardTitle>
          <p className="text-sm text-muted-foreground">
            Traceable operational and commercial reporting. Every metric documents its exact
            formula, data sources and dedup rule. Values are labeled{' '}
            <span className="font-medium text-emerald-700 dark:text-emerald-400">OBSERVED</span>{' '}
            (directly observed counts) or{' '}
            <span className="font-medium text-amber-700 dark:text-amber-400">DERIVED</span>{' '}
            (ratios, sums and other aggregates). No customer counts, revenue or rates are ever
            estimated.
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-sm">
              <span className="mb-1 block text-muted-foreground">From</span>
              <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="w-44" />
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-muted-foreground">To</span>
              <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="w-44" />
            </label>
            <Button onClick={compute} disabled={computing || !windowValid}>
              {computing ? 'Computing…' : 'Compute metrics'}
            </Button>
            <Button asChild variant="outline" disabled={!windowValid}>
              <a href={exportUrl('csv')}>Export CSV</a>
            </Button>
            <Button asChild variant="outline" disabled={!windowValid}>
              <a href={exportUrl('json')}>Export JSON</a>
            </Button>
          </div>
          {windowDays !== null && !windowValid ? (
            <p className="text-sm text-red-600 dark:text-red-400">
              Invalid window — the range must be between 0 and {MAX_WINDOW_DAYS} days.
            </p>
          ) : null}
          {computeError ? (
            <p className="text-sm text-red-600 dark:text-red-400">{computeError}</p>
          ) : null}
          {computed ? (
            <p className="text-xs text-muted-foreground">
              Window: {new Date(computed.window.from).toLocaleString('en-US')} –{' '}
              {new Date(computed.window.to).toLocaleString('en-US')} · {computed.metrics.length}{' '}
              computed · {computed.unavailable.length} unavailable
            </p>
          ) : null}
        </CardContent>
      </Card>

      {catalogLoading ? (
        <p className="text-sm text-muted-foreground">Loading the metric catalog…</p>
      ) : catalogError ? (
        <p className="text-sm text-red-600 dark:text-red-400">{catalogError}</p>
      ) : null}

      {metricsByCategory && metricsByCategory.length > 0
        ? metricsByCategory.map((group) => (
            <Card key={group.category}>
              <CardHeader>
                <CardTitle className="text-lg capitalize">{group.category.replace(/_/g, ' ')}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                {group.entries.map(({ definition, value, unavailableReason }) => (
                  <div key={definition.id} className="rounded-lg border p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{definition.label}</span>
                      <ObservedBadge observed={definition.observed} />
                      {!definition.available ? (
                        <Badge variant="outline" className="bg-red-500/15 text-red-700 dark:text-red-400">
                          NOT AVAILABLE
                        </Badge>
                      ) : null}
                      <span className="font-mono text-xs text-muted-foreground">{definition.id}</span>
                    </div>
                    <p className="mt-1 text-sm text-muted-foreground">{definition.description}</p>
                    <details className="mt-2">
                      <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                        Formula, sources and dedup rule
                      </summary>
                      <dl className="mt-2 space-y-1 text-xs">
                        <div>
                          <dt className="inline font-medium">Formula: </dt>
                          <dd className="inline font-mono">{definition.formula}</dd>
                        </div>
                        <div>
                          <dt className="inline font-medium">Sources: </dt>
                          <dd className="inline font-mono">{definition.sources.join(', ') || 'none'}</dd>
                        </div>
                        <div>
                          <dt className="inline font-medium">Dedup: </dt>
                          <dd className="inline font-mono">{definition.dedupKey}</dd>
                        </div>
                      </dl>
                    </details>
                    {value ? (
                      <div className="mt-3">
                        <MetricValue metric={value} />
                      </div>
                    ) : unavailableReason ? (
                      <p className="mt-3 rounded bg-muted p-2 text-xs text-muted-foreground">
                        Unavailable: {unavailableReason}
                      </p>
                    ) : (
                      <p className="mt-3 text-xs text-muted-foreground">
                        Not computed yet — press Compute metrics.
                      </p>
                    )}
                  </div>
                ))}
              </CardContent>
            </Card>
          ))
        : null}

      {!metricsByCategory && !catalogLoading && !catalogError ? (
        <p className="text-sm text-muted-foreground">
          The catalog is loaded. Choose a date range and press Compute metrics to see values.
        </p>
      ) : null}
    </div>
  );
}
