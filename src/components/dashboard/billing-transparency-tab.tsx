'use client';

// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Billing Transparency Tab (NEW-10, issue #216)
// ═══════════════════════════════════════════════════════════════════
//
// One place to understand: what each plan includes, what every action
// costs, remaining balance, consumption history, WHY an action is
// restricted, what a plan change would gain/lose, and how product
// credits differ from AI provider spend. Every displayed number comes
// from the backend's approved plan configuration; gaps are shown as
// "not configured" instead of guesses.
//
// This component is NOT registered in dashboard-layout — the
// orchestrator wires it into the dashboard.
// ═══════════════════════════════════════════════════════════════════

import React, { useCallback, useEffect, useState } from 'react';
import {
  CreditCard,
  History,
  Info,
  RefreshCw,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  XCircle,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

// ── API payload types (mirror the server responses) ─────────────────

type FeatureClass = 'core' | 'premium' | 'add-on';

interface PlanFeatureCell {
  key: string;
  label: string;
  included: boolean;
  coreOrPremium: FeatureClass;
  limit: number | null;
  source: string;
}

interface PlanCatalogEntry {
  planId: string;
  name: string;
  price: { monthlyInr: number; monthlyUsd: number; yearlyInr: number; yearlyUsd: number } | null;
  monthlyLeadLimit: number | null;
  monthlyCredits: number;
  rateLimitPerHour: number | null;
  apiLeadLimitPerMonth: number | null;
  features: PlanFeatureCell[];
  apiAccess: { included: boolean; source: string };
  teamSeats: { value: number | null; source: string };
  integrations: { gmail: boolean; whatsapp: boolean; telegram: boolean; custom: boolean; source: string };
}

interface PlanComparisonResponse {
  plans: PlanCatalogEntry[];
  sources: Array<{ module: string; valuesUsed: string[] }>;
  notConfigured: string[];
}

interface ActionCostEntry {
  action: string;
  label: string;
  credits: number;
  description: string;
  source: string;
  displayCost: number;
  displayCostDiverges: boolean;
}

interface ConsumptionResponse {
  balance: { total: number; monthly: number; rollover: number; addons: number; plan: string };
  history: {
    entries: Array<{
      id: string;
      action: string;
      credits: number;
      balance: number;
      description: string | null;
      referenceId: string | null;
      createdAt: string;
    }>;
    total: number;
    hasMore: boolean;
    limit: number;
    offset: number;
    scopeNote: string;
  };
}

interface ExplanationResponse {
  action: string;
  allowed: boolean;
  reason: string;
  code: string;
  plan?: string;
  requiredPlan?: string;
  requiredCredits?: number;
  currentBalance?: number;
  shortfall?: number;
  whatWouldFix: string[];
  checksReused: string[];
}

interface TransitionChange {
  feature: string;
  label: string;
  fromValue: { included?: boolean; limit?: number | null; value?: number | string };
  toValue: { included?: boolean; limit?: number | null; value?: number | string };
  deltaDirection: 'gain' | 'loss' | 'same';
  detail: string;
}

interface TransitionResponse {
  ok: boolean;
  fromPlan?: string;
  toPlan?: string;
  direction?: 'upgrade' | 'downgrade' | 'same';
  changes?: TransitionChange[];
  summary?: string;
  creditsImpact?: {
    statement: string;
    upgradeSemantics: string;
    downgradeSemantics: string;
    dataPreservation: string[];
    sources: string[];
  };
  sources?: Array<{ module: string; valuesUsed: string[] }>;
  error?: string;
  knownPlans?: string[];
}

interface ProviderSpendResponse {
  window: { from: string; to: string };
  productActionCredits: { totalCreditsConsumed: number; entryCount: number; source: string; derived: boolean };
  aiProviderUsage: { events: number; totalTokens: number; source: string; derived: boolean };
  aiProviderCost:
    | { notAvailable: true; reason: string; source: string }
    | { totalCostUsd: number; recordCount: number; source: string; derived: boolean };
  explanation: string;
}

// ── Small helpers ──────────────────────────────────────────────────

function formatLimit(limit: number | null | undefined): string {
  if (limit === null) return 'Unlimited';
  if (limit === 0) return 'Not included';
  return String(limit);
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString();
}

function SectionNote({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-muted bg-muted/40 p-3 text-xs text-muted-foreground">
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <div>{children}</div>
    </div>
  );
}

function ClassBadge({ value }: { value: FeatureClass }) {
  const variantClass =
    value === 'core'
      ? 'bg-primary/10 text-primary border-primary/20'
      : value === 'premium'
        ? 'bg-amber-500/10 text-amber-600 border-amber-500/20'
        : 'bg-purple-500/10 text-purple-600 border-purple-500/20';
  return (
    <Badge variant="outline" className={cn('text-[10px] px-1.5 h-5 border', variantClass)}>
      {value}
    </Badge>
  );
}

// ── Main component ─────────────────────────────────────────────────

export default function BillingTransparencyTab() {
  // Plan comparison
  const [comparison, setComparison] = useState<PlanComparisonResponse | null>(null);
  const [comparisonError, setComparisonError] = useState<string | null>(null);
  const [comparisonLoading, setComparisonLoading] = useState(true);

  // Action costs (canonical table from /api/credits/explain)
  const [actionCosts, setActionCosts] = useState<ActionCostEntry[]>([]);
  const [actionCostsSource, setActionCostsSource] = useState<string[]>([]);

  // Consumption history
  const [consumption, setConsumption] = useState<ConsumptionResponse | null>(null);
  const [consumptionError, setConsumptionError] = useState<string | null>(null);
  const [consumptionLoading, setConsumptionLoading] = useState(true);
  const [historyOffset, setHistoryOffset] = useState(0);
  const historyPageSize = 10;

  // Rejection explainer
  const [explainAction, setExplainAction] = useState('');
  const [explanation, setExplanation] = useState<ExplanationResponse | null>(null);
  const [explainLoading, setExplainLoading] = useState(false);
  const [explainError, setExplainError] = useState<string | null>(null);

  // Plan transition preview
  const [fromPlan, setFromPlan] = useState('free');
  const [toPlan, setToPlan] = useState('pro');
  const [transition, setTransition] = useState<TransitionResponse | null>(null);
  const [transitionLoading, setTransitionLoading] = useState(false);
  const [transitionError, setTransitionError] = useState<string | null>(null);

  // Provider spend separation
  const [providerSpend, setProviderSpend] = useState<ProviderSpendResponse | null>(null);
  const [providerSpendError, setProviderSpendError] = useState<string | null>(null);
  const [providerSpendLoading, setProviderSpendLoading] = useState(true);

  const loadComparison = useCallback(async () => {
    setComparisonLoading(true);
    setComparisonError(null);
    try {
      const res = await fetch('/api/billing/plan-comparison');
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      const data: PlanComparisonResponse = await res.json();
      setComparison(data);
    } catch {
      setComparisonError('Plan comparison could not be loaded. Please retry.');
    } finally {
      setComparisonLoading(false);
    }
  }, []);

  // Canonical action-cost table: GET /api/credits/explain with no
  // action returns every priced action with its description and
  // sources — a single server-side source for every number shown.
  const [actionCostsError, setActionCostsError] = useState<string | null>(null);

  const loadActionCosts = useCallback(async () => {
    try {
      const res = await fetch('/api/credits/explain');
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      const data: { actions: ActionCostEntry[]; sources: string[] } = await res.json();
      setActionCosts(data.actions);
      setActionCostsSource(data.sources);
    } catch {
      setActionCostsError('Action costs could not be loaded. Please retry.');
    }
  }, []);

  useEffect(() => {
    loadComparison();
    loadActionCosts();
  }, [loadComparison, loadActionCosts]);

  const loadConsumption = useCallback(
    async (offset: number) => {
      setConsumptionLoading(true);
      setConsumptionError(null);
      try {
        const res = await fetch(
          `/api/credits/consumption?limit=${historyPageSize}&offset=${offset}`
        );
        if (!res.ok) throw new Error(`Request failed (${res.status})`);
        const data: ConsumptionResponse = await res.json();
        setConsumption(data);
      } catch {
        setConsumptionError('Consumption history could not be loaded. Please retry.');
      } finally {
        setConsumptionLoading(false);
      }
    },
    [historyPageSize]
  );

  useEffect(() => {
    loadConsumption(0);
  }, [loadConsumption]);

  const loadExplanation = useCallback(async (action: string) => {
    if (!action) {
      setExplanation(null);
      return;
    }
    setExplainLoading(true);
    setExplainError(null);
    try {
      const res = await fetch(`/api/credits/explain?action=${encodeURIComponent(action)}`);
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      const data: ExplanationResponse = await res.json();
      setExplanation(data);
    } catch {
      setExplainError('The explanation could not be loaded. Please retry.');
      setExplanation(null);
    } finally {
      setExplainLoading(false);
    }
  }, []);

  const loadTransition = useCallback(async (from: string, to: string) => {
    setTransitionLoading(true);
    setTransitionError(null);
    try {
      const res = await fetch(
        `/api/billing/plan-transitions?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`
      );
      const data: TransitionResponse = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      setTransition(data);
    } catch (e) {
      setTransitionError(
        e instanceof Error ? e.message : 'The plan transition preview could not be loaded.'
      );
      setTransition(null);
    } finally {
      setTransitionLoading(false);
    }
  }, []);

  useEffect(() => {
    if (fromPlan && toPlan) loadTransition(fromPlan, toPlan);
  }, [fromPlan, toPlan, loadTransition]);

  const loadProviderSpend = useCallback(async () => {
    setProviderSpendLoading(true);
    setProviderSpendError(null);
    try {
      const res = await fetch('/api/credits/provider-spend');
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      const data: ProviderSpendResponse = await res.json();
      setProviderSpend(data);
    } catch {
      setProviderSpendError('Provider spend data could not be loaded. Please retry.');
    } finally {
      setProviderSpendLoading(false);
    }
  }, []);

  useEffect(() => {
    loadProviderSpend();
  }, [loadProviderSpend]);

  // ── Section: plan comparison ─────────────────────────────────────

  const planIds = comparison?.plans.map((p) => p.planId) ?? [];
  const featureRows = comparison
    ? (comparison.plans[0]?.features ?? []).map((f) => ({
        key: f.key,
        label: f.label,
        coreOrPremium: f.coreOrPremium,
        cells: comparison.plans.map(
          (p) => p.features.find((x) => x.key === f.key) ?? null
        ),
      }))
    : [];

  return (
    <div className="space-y-6">
      {/* ── Plan Comparison ─────────────────────────────────────── */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <CreditCard className="h-4 w-4" /> Plan Comparison
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {comparisonLoading && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <RefreshCw className="h-4 w-4 animate-spin" /> Loading plan configuration...
            </div>
          )}
          {comparisonError && (
            <div className="flex items-center justify-between gap-3 rounded-md border border-red-500/30 bg-red-500/5 p-3">
              <div className="flex items-center gap-2 text-sm text-red-500">
                <AlertTriangle className="h-4 w-4" /> {comparisonError}
              </div>
              <Button size="sm" variant="outline" onClick={() => loadComparison()}>
                <RefreshCw className="mr-1 h-3 w-3" /> Retry
              </Button>
            </div>
          )}
          {comparison && !comparisonLoading && (
            <>
              {comparison.notConfigured.length > 0 && (
                <div className="space-y-1">
                  {comparison.notConfigured.map((note) => (
                    <div
                      key={note}
                      className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-xs text-amber-600"
                    >
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>Not configured: {note}</span>
                    </div>
                  ))}
                </div>
              )}
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs text-muted-foreground">
                      <th className="py-2 pr-4 font-medium">Capability</th>
                      {comparison.plans.map((p) => (
                        <th key={p.planId} className="py-2 px-3 font-medium">
                          {p.name}
                          <div className="mt-0.5 text-[11px] font-normal text-muted-foreground">
                            {p.price
                              ? `${p.price.monthlyUsd} USD / month (${p.price.monthlyInr} INR)`
                              : 'Price not configured'}
                          </div>
                          <div className="text-[11px] font-normal text-muted-foreground">
                            {p.monthlyCredits} credits / month
                          </div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-b">
                      <td className="py-2 pr-4 text-muted-foreground">Monthly lead allowance</td>
                      {comparison.plans.map((p) => (
                        <td key={p.planId} className="py-2 px-3">
                          {formatLimit(p.monthlyLeadLimit)}
                        </td>
                      ))}
                    </tr>
                    <tr className="border-b">
                      <td className="py-2 pr-4 text-muted-foreground">Team seats</td>
                      {comparison.plans.map((p) => (
                        <td key={p.planId} className="py-2 px-3">
                          {formatLimit(p.teamSeats.value)}
                        </td>
                      ))}
                    </tr>
                    <tr className="border-b">
                      <td className="py-2 pr-4 text-muted-foreground">API access</td>
                      {comparison.plans.map((p) => (
                        <td key={p.planId} className="py-2 px-3">
                          {p.apiAccess.included ? (
                            <span className="inline-flex items-center gap-1 text-primary">
                              <CheckCircle2 className="h-3.5 w-3.5" /> Included
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-muted-foreground">
                              <XCircle className="h-3.5 w-3.5" /> Not included
                            </span>
                          )}
                        </td>
                      ))}
                    </tr>
                    {featureRows.map((row) => (
                      <tr key={row.key} className="border-b last:border-0">
                        <td className="py-2 pr-4">
                          <div className="flex items-center gap-2">
                            {row.label}
                            <ClassBadge value={row.coreOrPremium} />
                          </div>
                        </td>
                        {row.cells.map((cell, idx) => (
                          <td key={`${row.key}-${planIds[idx]}`} className="py-2 px-3">
                            {cell?.included ? (
                              formatLimit(cell.limit)
                            ) : (
                              <span className="text-muted-foreground">Not included</span>
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <SectionNote>
                <div className="space-y-1">
                  <div className="font-medium text-foreground">Where these numbers come from</div>
                  {comparison.sources.map((s) => (
                    <div key={s.module}>
                      <span className="font-mono text-[11px]">{s.module}</span>:{' '}
                      {s.valuesUsed.join(', ')}
                    </div>
                  ))}
                </div>
              </SectionNote>
            </>
          )}
        </CardContent>
      </Card>

      {/* ── Action Costs ────────────────────────────────────────── */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Action Costs</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Every product action and its credit price, straight from the enforced cost
            configuration. Reading data (leads, research, history) is free — only actions
            cost credits.
          </p>
          {actionCostsError && (
            <div className="flex items-center justify-between gap-3 rounded-md border border-red-500/30 bg-red-500/5 p-3">
              <div className="flex items-center gap-2 text-sm text-red-500">
                <AlertTriangle className="h-4 w-4" /> {actionCostsError}
              </div>
              <Button size="sm" variant="outline" onClick={() => loadActionCosts()}>
                <RefreshCw className="mr-1 h-3 w-3" /> Retry
              </Button>
            </div>
          )}
          {actionCosts.length === 0 && !actionCostsError ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <RefreshCw className="h-4 w-4 animate-spin" /> Loading action costs...
            </div>
          ) : (
            <>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">Action</th>
                    <th className="py-2 px-3 font-medium">Credits</th>
                    <th className="py-2 px-3 font-medium">What it does</th>
                  </tr>
                </thead>
                <tbody>
                  {actionCosts.map((a) => (
                    <tr key={a.action} className="border-b last:border-0">
                      <td className="py-2 pr-4">{a.label}</td>
                      <td className="py-2 px-3 font-medium">{a.credits}</td>
                      <td className="py-2 px-3 text-muted-foreground">{a.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <SectionNote>
                <div className="space-y-1">
                  <div className="font-medium text-foreground">Cost sources</div>
                  {actionCostsSource.map((s) => (
                    <div key={s}>{s}</div>
                  ))}
                </div>
              </SectionNote>
            </>
          )}
        </CardContent>
      </Card>

      {/* ── Balance + Consumption History ───────────────────────── */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <History className="h-4 w-4" /> Balance and Consumption History
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {consumptionLoading && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <RefreshCw className="h-4 w-4 animate-spin" /> Loading your credits...
            </div>
          )}
          {consumptionError && (
            <div className="flex items-center justify-between gap-3 rounded-md border border-red-500/30 bg-red-500/5 p-3">
              <div className="flex items-center gap-2 text-sm text-red-500">
                <AlertTriangle className="h-4 w-4" /> {consumptionError}
              </div>
              <Button size="sm" variant="outline" onClick={() => loadConsumption(historyOffset)}>
                <RefreshCw className="mr-1 h-3 w-3" /> Retry
              </Button>
            </div>
          )}
          {consumption && !consumptionLoading && (
            <>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[
                  { label: 'Total balance', value: consumption.balance.total },
                  { label: 'Monthly', value: consumption.balance.monthly },
                  { label: 'Rollover', value: consumption.balance.rollover },
                  { label: 'Add-ons', value: consumption.balance.addons },
                ].map((cell) => (
                  <div key={cell.label} className="rounded-md border p-3">
                    <div className="text-xs text-muted-foreground">{cell.label}</div>
                    <div className="text-lg font-semibold">{cell.value}</div>
                  </div>
                ))}
              </div>
              {consumption.history.entries.length === 0 ? (
                <SectionNote>
                  No consumption yet. Your ledger will list every credit movement here —
                  deductions, resets, refunds and add-on purchases — with a running balance.
                </SectionNote>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b text-left text-xs text-muted-foreground">
                        <th className="py-2 pr-4 font-medium">When</th>
                        <th className="py-2 px-3 font-medium">Action</th>
                        <th className="py-2 px-3 font-medium">Credits</th>
                        <th className="py-2 px-3 font-medium">Balance after</th>
                        <th className="py-2 px-3 font-medium">Description</th>
                      </tr>
                    </thead>
                    <tbody>
                      {consumption.history.entries.map((entry) => (
                        <tr key={entry.id} className="border-b last:border-0">
                          <td className="py-2 pr-4 text-xs text-muted-foreground">
                            {formatDate(entry.createdAt)}
                          </td>
                          <td className="py-2 px-3 font-mono text-xs">{entry.action}</td>
                          <td
                            className={cn(
                              'py-2 px-3 font-medium',
                              entry.credits < 0 ? 'text-red-500' : 'text-primary'
                            )}
                          >
                            {entry.credits > 0 ? '+' : ''}
                            {entry.credits}
                          </td>
                          <td className="py-2 px-3">{entry.balance}</td>
                          <td className="py-2 px-3 text-xs text-muted-foreground">
                            {entry.description || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  {consumption.history.total} total entries · {consumption.history.scopeNote}
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={historyOffset === 0 || consumptionLoading}
                    onClick={() => {
                      const next = Math.max(0, historyOffset - historyPageSize);
                      setHistoryOffset(next);
                      loadConsumption(next);
                    }}
                  >
                    Previous
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!consumption.history.hasMore || consumptionLoading}
                    onClick={() => {
                      const next = historyOffset + historyPageSize;
                      setHistoryOffset(next);
                      loadConsumption(next);
                    }}
                  >
                    Next
                  </Button>
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* ── Rejection Explainer ─────────────────────────────────── */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Why is an action restricted?</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Pick an action to see whether it would run right now, what it costs, and exactly
            which check (plan feature or credit balance) applies. This explains the existing
            gates — it does not change them.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <select
              className="h-9 rounded-md border bg-background px-3 text-sm"
              value={explainAction}
              onChange={(e) => {
                setExplainAction(e.target.value);
                loadExplanation(e.target.value);
              }}
            >
              <option value="">Select an action...</option>
              {[
                'lead_discovery',
                'deep_analysis',
                'outreach_message',
                'outreach_sequence',
                'sales_coaching',
                'proposal_generation',
                'competitor_analysis',
                'data_export',
              ].map((action) => (
                <option key={action} value={action}>
                  {action}
                </option>
              ))}
            </select>
            {explainLoading && (
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                <RefreshCw className="h-3 w-3 animate-spin" /> Checking...
              </span>
            )}
          </div>
          {explainError && (
            <div className="rounded-md border border-red-500/30 bg-red-500/5 p-3 text-sm text-red-500">
              {explainError}
            </div>
          )}
          {explanation && !explainLoading && (
            <div
              className={cn(
                'rounded-md border p-4',
                explanation.allowed
                  ? 'border-primary/30 bg-primary/5'
                  : 'border-amber-500/30 bg-amber-500/5'
              )}
            >
              <div className="flex items-center gap-2">
                {explanation.allowed ? (
                  <CheckCircle2 className="h-4 w-4 text-primary" />
                ) : (
                  <XCircle className="h-4 w-4 text-amber-600" />
                )}
                <span className="text-sm font-medium">
                  {explanation.allowed ? 'Allowed' : 'Currently restricted'} —{' '}
                  {explanation.reason}
                </span>
              </div>
              {explanation.whatWouldFix.length > 0 && (
                <div className="mt-2 space-y-1 text-sm">
                  <div className="text-xs font-medium text-muted-foreground">
                    What would fix it
                  </div>
                  {explanation.whatWouldFix.map((fix) => (
                    <div key={fix} className="flex items-start gap-2">
                      <ArrowRight className="mt-1 h-3 w-3 shrink-0 text-muted-foreground" />
                      <span>{fix}</span>
                    </div>
                  ))}
                </div>
              )}
              <div className="mt-2 text-[11px] text-muted-foreground">
                Checks reused: {explanation.checksReused.join(' · ')}
              </div>
            </div>
          )}
          {explanation?.allowed === false && explanation.code === 'UNKNOWN_ACTION' && (
            <SectionNote>That action is not one of the known credit actions.</SectionNote>
          )}
        </CardContent>
      </Card>

      {/* ── Plan Transition Preview ─────────────────────────────── */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Plan Change Preview</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <select
              className="h-9 rounded-md border bg-background px-3"
              value={fromPlan}
              onChange={(e) => setFromPlan(e.target.value)}
            >
              {planIds.length > 0 ? (
                planIds.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))
              ) : (
                <option value="free">free</option>
              )}
            </select>
            <ArrowRight className="h-4 w-4 text-muted-foreground" />
            <select
              className="h-9 rounded-md border bg-background px-3"
              value={toPlan}
              onChange={(e) => setToPlan(e.target.value)}
            >
              {planIds.length > 0 ? (
                planIds.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))
              ) : (
                <option value="pro">pro</option>
              )}
            </select>
          </div>
          {transitionLoading && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <RefreshCw className="h-4 w-4 animate-spin" /> Building the diff...
            </div>
          )}
          {transitionError && (
            <div className="rounded-md border border-red-500/30 bg-red-500/5 p-3 text-sm text-red-500">
              {transitionError}
            </div>
          )}
          {transition?.ok && !transitionLoading && (
            <>
              <div className="text-sm font-medium">{transition.summary}</div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs text-muted-foreground">
                      <th className="py-2 pr-4 font-medium">Capability</th>
                      <th className="py-2 px-3 font-medium">From</th>
                      <th className="py-2 px-3 font-medium">To</th>
                      <th className="py-2 px-3 font-medium">Change</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(transition.changes ?? [])
                      .filter((c) => c.deltaDirection !== 'same')
                      .map((c) => (
                        <tr key={c.feature} className="border-b last:border-0">
                          <td className="py-2 pr-4">{c.label}</td>
                          <td className="py-2 px-3 text-muted-foreground">
                            {typeof c.fromValue.value === 'number'
                              ? formatLimit(c.fromValue.value)
                              : c.fromValue.value}
                          </td>
                          <td className="py-2 px-3">
                            {typeof c.toValue.value === 'number'
                              ? formatLimit(c.toValue.value)
                              : c.toValue.value}
                          </td>
                          <td className="py-2 px-3">
                            <Badge
                              variant="outline"
                              className={cn(
                                'text-[10px]',
                                c.deltaDirection === 'gain'
                                  ? 'border-primary/20 bg-primary/10 text-primary'
                                  : 'border-red-500/20 bg-red-500/10 text-red-500'
                              )}
                            >
                              {c.deltaDirection}
                            </Badge>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
              {(transition.changes ?? []).every((c) => c.deltaDirection === 'same') && (
                <SectionNote>No differences between the selected plans.</SectionNote>
              )}
              <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-600">
                {transition.creditsImpact?.statement} {transition.creditsImpact?.upgradeSemantics}{' '}
                {transition.creditsImpact?.downgradeSemantics}
              </div>
              {/* #253 — the preview's data-preservation facts (over-limit
                  autopilots "preserved but not fired", profiles kept
                  read-only, workflow auto-pause) are returned by the API
                  but were never rendered before; shown here so downgrade
                  behavior is visible BEFORE any plan change is confirmed. */}
              {(transition.creditsImpact?.dataPreservation ?? []).length > 0 && (
                <div className="rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground">
                  <div className="mb-1 font-medium">What happens to your data on downgrade</div>
                  <ul className="list-disc space-y-0.5 pl-4">
                    {(transition.creditsImpact?.dataPreservation ?? []).map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      {/* ── Provider Spend Separation ────────────────────────────── */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Product Credits vs AI Provider Spend</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {providerSpendLoading && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <RefreshCw className="h-4 w-4 animate-spin" /> Loading separation...
            </div>
          )}
          {providerSpendError && (
            <div className="flex items-center justify-between gap-3 rounded-md border border-red-500/30 bg-red-500/5 p-3">
              <div className="flex items-center gap-2 text-sm text-red-500">
                <AlertTriangle className="h-4 w-4" /> {providerSpendError}
              </div>
              <Button size="sm" variant="outline" onClick={() => loadProviderSpend()}>
                <RefreshCw className="mr-1 h-3 w-3" /> Retry
              </Button>
            </div>
          )}
          {providerSpend && !providerSpendLoading && (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="rounded-md border p-3">
                  <div className="text-xs text-muted-foreground">
                    Product-action credits (last 30 days)
                  </div>
                  <div className="text-lg font-semibold">
                    {providerSpend.productActionCredits.totalCreditsConsumed}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {providerSpend.productActionCredits.entryCount} ledger entries · derived
                    sum
                  </div>
                </div>
                <div className="rounded-md border p-3">
                  <div className="text-xs text-muted-foreground">AI provider usage</div>
                  <div className="text-lg font-semibold">
                    {providerSpend.aiProviderUsage.events} events
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {providerSpend.aiProviderUsage.totalTokens} tokens · derived sum
                  </div>
                </div>
                <div className="rounded-md border p-3">
                  <div className="text-xs text-muted-foreground">Recorded provider cost</div>
                  {'notAvailable' in providerSpend.aiProviderCost ? (
                    <div className="text-sm text-muted-foreground">
                      <div className="font-medium">Not available</div>
                      <div className="text-[11px]">{providerSpend.aiProviderCost.reason}</div>
                    </div>
                  ) : (
                    <>
                      <div className="text-lg font-semibold">
                        {providerSpend.aiProviderCost.totalCostUsd.toFixed(2)} USD
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {providerSpend.aiProviderCost.recordCount} recorded cost rows ·
                        derived sum
                      </div>
                    </>
                  )}
                </div>
              </div>
              <SectionNote>{providerSpend.explanation}</SectionNote>
            </>
          )}
          {!providerSpend && !providerSpendLoading && !providerSpendError && (
            <SectionNote>No provider spend data to show yet.</SectionNote>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
