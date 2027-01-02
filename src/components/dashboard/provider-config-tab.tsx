// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Provider & Integration Configuration Center (#151)
//
// A centralized, RBAC-governed surface for WORKSPACE provider
// credentials, connection tests, enablement and monthly budgets:
//
//   - Discovery & verification providers: Apollo, MillionVerifier,
//     Hunter, Companies House. Free/no-key sources (GLEIF, SEC EDGAR,
//     Wikidata, OpenStreetMap) are listed with their honest
//     no-credential status instead of demanding an unnecessary key.
//   - Save / rotate a workspace credential (masked hint only — the
//     value is AES-256-GCM encrypted server-side and NEVER returned).
//   - Test connection (real provider validation where a zero-credit
//     path exists; honest format-check otherwise).
//   - Enable/disable a provider for the workspace + set a monthly
//     request ceiling enforced before every governed provider call.
//   - Current-month usage per provider.
//
// Authorization: workspace owner/admin (enforced server-side on every
// route this panel calls).
// ═══════════════════════════════════════════════════════════════════

'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { toast } from 'sonner';
import {
  CheckCircle2, XCircle, Loader2, Key, Trash2, ShieldAlert, FlaskConical,
  Globe, Building2, MailCheck, Search as SearchIcon, RefreshCw, Lock,
} from 'lucide-react';

interface CredentialRow {
  provider: string;
  hint: string;
  status: string;
  lastValidatedAt: string | null;
  lastValidationError: string | null;
  updatedAt: string;
  platformConfigured: boolean;
}

interface BudgetRow {
  provider: string;
  enabled: boolean;
  monthlyLimit: number | null;
  usageThisMonth: number;
  updatedAt: string | null;
}

/** Static catalog — matches the server-side GOVERNED_NON_AI_PROVIDERS
 *  plus the free/no-key public sources that never need credentials. */
const PROVIDER_CATALOG: Record<
  string,
  { label: string; category: string; envVar: string | null; icon: React.ReactNode; note: string }
> = {
  apollo: {
    label: 'Apollo',
    category: 'Discovery (primary)',
    envVar: 'APOLLO_API_KEY',
    icon: <SearchIcon className="h-4 w-4" />,
    note: 'Official Apollo.io API. Organization + people search and enrichment (spends Apollo credits).',
  },
  millionverifier: {
    label: 'MillionVerifier',
    category: 'Email verification',
    envVar: 'MILLIONVERIFIER_API_KEY',
    icon: <MailCheck className="h-4 w-4" />,
    note: 'Single + bulk email verification (1 credit per email). The workspace credential overrides the platform key.',
  },
  hunter: {
    label: 'Hunter.io',
    category: 'Email finding',
    envVar: 'HUNTER_API_KEY',
    icon: <SearchIcon className="h-4 w-4" />,
    note: 'Per-domain email finding. A distinct capability — never part of the discovery fan-out.',
  },
  companies_house: {
    label: 'Companies House (UK)',
    category: 'Discovery (public data)',
    envVar: 'COMPANIES_HOUSE_API_KEY',
    icon: <Building2 className="h-4 w-4" />,
    note: 'UK Companies House Public Data API (free tier, OGL v3 attribution).',
  },
  gleif: {
    label: 'GLEIF',
    category: 'Discovery (public data)',
    envVar: null,
    icon: <Globe className="h-4 w-4" />,
    note: 'Free, no key required. LEI registry — always available.',
  },
  sec_edgar: {
    label: 'SEC EDGAR',
    category: 'Discovery (public data)',
    envVar: null,
    icon: <Globe className="h-4 w-4" />,
    note: 'Free, no key required (fair-access User-Agent). Always available.',
  },
  wikidata: {
    label: 'Wikidata',
    category: 'Discovery (public data)',
    envVar: null,
    icon: <Globe className="h-4 w-4" />,
    note: 'Free, no key required (CC0). Always available.',
  },
  openstreetmap: {
    label: 'OpenStreetMap',
    category: 'Discovery (public data)',
    envVar: null,
    icon: <Globe className="h-4 w-4" />,
    note: 'Free, no key required (ODbL attribution). Always available.',
  },
};

export default function ProviderConfigTab() {
  const [credentials, setCredentials] = useState<CredentialRow[]>([]);
  const [budgets, setBudgets] = useState<BudgetRow[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [savingProvider, setSavingProvider] = useState<string | null>(null);
  const [testingProvider, setTestingProvider] = useState<string | null>(null);
  const [keyInputs, setKeyInputs] = useState<Record<string, string>>({});
  const [budgetInputs, setBudgetInputs] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [credRes, budgetRes] = await Promise.all([
        fetch('/api/settings/provider-credentials'),
        fetch('/api/settings/provider-budgets'),
      ]);
      if (credRes.ok) {
        const data = await credRes.json();
        setCredentials(data.credentials ?? []);
        setCanManage(Boolean(data.canManage));
      }
      if (budgetRes.ok) {
        const data = await budgetRes.json();
        setBudgets(data.budgets ?? []);
        if (budgetRes.ok && data.canManage !== undefined) setCanManage(Boolean(data.canManage));
      }
    } catch {
      toast.error('Failed to load provider configuration');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const credentialFor = (provider: string) => credentials.find((c) => c.provider === provider);
  const budgetFor = (provider: string) => budgets.find((b) => b.provider === provider);

  async function saveCredential(provider: string) {
    const apiKey = (keyInputs[provider] || '').trim();
    if (!apiKey) {
      toast.error('Paste the API key first');
      return;
    }
    setSavingProvider(provider);
    try {
      const res = await fetch('/api/settings/provider-credentials', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, apiKey }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Save failed');
      toast.success(data.message || 'Credential saved (masked)');
      setKeyInputs((prev) => ({ ...prev, [provider]: '' }));
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setSavingProvider(null);
    }
  }

  async function deleteCredential(provider: string) {
    setSavingProvider(provider);
    try {
      const res = await fetch(`/api/settings/provider-credentials/${provider}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Delete failed');
      toast.success(data.message || 'Credential removed');
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Delete failed');
    } finally {
      setSavingProvider(null);
    }
  }

  async function testConnection(provider: string) {
    setTestingProvider(provider);
    try {
      const res = await fetch(`/api/settings/provider-credentials/${provider}/test`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Test failed');
      if (data.connected) {
        toast.success(data.message || 'Connection OK');
      } else {
        toast.warning(data.message || 'Connection failed');
      }
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Test failed');
    } finally {
      setTestingProvider(null);
    }
  }

  async function saveBudget(provider: string, enabled: boolean) {
    const raw = budgetInputs[provider];
    const parsed = raw === undefined || raw.trim() === '' ? null : Number(raw);
    if (parsed != null && (!Number.isInteger(parsed) || parsed < 0)) {
      toast.error('Monthly limit must be a non-negative whole number (or empty for unlimited)');
      return;
    }
    setSavingProvider(provider);
    try {
      const res = await fetch('/api/settings/provider-budgets', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, enabled, monthlyLimit: parsed }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Save failed');
      toast.success(data.message || 'Provider budget saved');
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setSavingProvider(null);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20 text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading provider configuration…
      </div>
    );
  }

  return (
    <div className="space-y-6 p-4 md:p-6">
      <div>
        <h2 className="flex items-center gap-2 text-xl font-semibold">
          <Lock className="h-5 w-5" /> Provider &amp; Integration Configuration Center
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Workspace-level provider credentials, connection tests, enablement and monthly request
          ceilings. Credential values are encrypted at rest and only ever shown masked. Only
          workspace owners and admins can change this configuration; the limits are enforced
          server-side before every governed provider call.
        </p>
        {!canManage && (
          <div className="mt-3 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-400">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            You need the workspace owner or admin role to change provider configuration. The
            current status is shown read-only.
          </div>
        )}
      </div>

      {Object.entries(PROVIDER_CATALOG).map(([provider, meta]) => {
        const cred = credentialFor(provider);
        const budget = budgetFor(provider);
        const needsKey = meta.envVar != null;
        return (
          <Card key={provider} data-testid={`provider-card-${provider}`}>
            <CardContent className="space-y-4 p-4 md:p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {meta.icon}
                  <span className="font-medium">{meta.label}</span>
                  <Badge variant="outline">{meta.category}</Badge>
                </div>
                <div className="flex items-center gap-2">
                  {!needsKey && <Badge variant="secondary">No key required</Badge>}
                  {needsKey && cred?.status === 'active' && (
                    <Badge className="gap-1 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2 className="h-3 w-3" /> Credential saved
                    </Badge>
                  )}
                  {needsKey && cred?.status === 'invalid' && (
                    <Badge className="gap-1 bg-red-500/15 text-red-700 dark:text-red-400">
                      <XCircle className="h-3 w-3" /> Validation failed
                    </Badge>
                  )}
                  {needsKey && !cred && (
                    <Badge variant="secondary">
                      Workspace key not set{meta.envVar ? ` (platform ${meta.envVar} applies if configured)` : ''}
                    </Badge>
                  )}
                </div>
              </div>

              <p className="text-sm text-muted-foreground">{meta.note}</p>

              {needsKey ? (
                <>
                  {cred && (
                    <div className="grid gap-2 text-xs text-muted-foreground sm:grid-cols-2">
                      <div>
                        Masked key: <span className="font-mono">{cred.hint}</span>
                      </div>
                      <div>
                        Last test:{' '}
                        {cred.lastValidatedAt
                          ? new Date(cred.lastValidatedAt).toLocaleString()
                          : 'never'}
                        {cred.lastValidationError ? ` — ${cred.lastValidationError}` : ''}
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-end gap-2">
                    <div className="min-w-60 flex-1">
                      <Label htmlFor={`key-${provider}`}>
                        API key {cred ? '(rotate — replaces the saved key)' : ''}
                      </Label>
                      <Input
                        id={`key-${provider}`}
                        type="password"
                        autoComplete="off"
                        placeholder={meta.envVar ?? ''}
                        value={keyInputs[provider] ?? ''}
                        onChange={(e) =>
                          setKeyInputs((prev) => ({ ...prev, [provider]: e.target.value }))
                        }
                        disabled={!canManage || savingProvider === provider}
                      />
                    </div>
                    <Button
                      size="sm"
                      onClick={() => saveCredential(provider)}
                      disabled={!canManage || savingProvider === provider || !(keyInputs[provider] || '').trim()}
                    >
                      {savingProvider === provider ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Key className="h-4 w-4" />
                      )}
                      {cred ? 'Update key' : 'Save key'}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => testConnection(provider)}
                      disabled={testingProvider === provider}
                    >
                      {testingProvider === provider ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <FlaskConical className="h-4 w-4" />
                      )}
                      Test connection
                    </Button>
                    {cred && (
                      <Button
                        size="sm"
                        variant="destructive"
                        onClick={() => deleteCredential(provider)}
                        disabled={!canManage || savingProvider === provider}
                      >
                        <Trash2 className="h-4 w-4" /> Remove
                      </Button>
                    )}
                  </div>

                  <div className="rounded-md border p-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-2 text-sm">
                        <Switch
                          id={`enabled-${provider}`}
                          checked={budget?.enabled ?? true}
                          disabled={!canManage}
                          onCheckedChange={(checked) => saveBudget(provider, checked)}
                        />
                        <Label htmlFor={`enabled-${provider}`}>Enabled for this workspace</Label>
                      </div>
                      <div className="flex items-center gap-2 text-sm">
                        <Label htmlFor={`limit-${provider}`}>Monthly limit</Label>
                        <Input
                          id={`limit-${provider}`}
                          type="number"
                          min={0}
                          className="h-8 w-28"
                          placeholder="unlimited"
                          value={budgetInputs[provider] ?? (budget?.monthlyLimit != null ? String(budget.monthlyLimit) : '')}
                          onChange={(e) =>
                            setBudgetInputs((prev) => ({ ...prev, [provider]: e.target.value }))
                          }
                          disabled={!canManage}
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => saveBudget(provider, budget?.enabled ?? true)}
                          disabled={!canManage || savingProvider === provider}
                        >
                          Save limit
                        </Button>
                      </div>
                      <div className="text-xs text-muted-foreground">
                        Used this month:{' '}
                        <span className="font-medium">{budget?.usageThisMonth ?? 0}</span>
                        {budget?.monthlyLimit != null ? ` / ${budget.monthlyLimit}` : ' (unlimited)'}
                      </div>
                    </div>
                  </div>
                </>
              ) : (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <RefreshCw className="h-3 w-3" /> Operational status: active — free public API,
                  no configuration needed, no workspace budget applies.
                </div>
              )}
            </CardContent>
          </Card>
        );
      })}

      <p className="text-xs text-muted-foreground">
        Credential values never leave the server in readable form: they are stored AES-256-GCM
        encrypted, returned only as masked hints, and every change is recorded in the workspace
        audit log. Free public sources (GLEIF, SEC EDGAR, Wikidata, OpenStreetMap) never require
        credentials and are not budget-gated.
      </p>
    </div>
  );
}
