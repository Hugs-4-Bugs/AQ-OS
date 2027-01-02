'use client';

// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Integrations Tab (NEW-08, issue #214 / EXP-08)
//
// Sections:
//   1. Connector catalog — public metadata + activation requirements.
//   2. Connections — lifecycle controls (test / activate / sync /
//      pause / resume / disconnect) with honest status and health.
//      Activation is only enabled after a PASSING test (the
//      human-approval boundary for external side effects).
//   3. Create connection — connector, name, per-connector config,
//      credentials (encrypted server-side; never displayed again),
//      field-mapping editor (whitelisted targets only), conflict
//      policy and sync direction.
//   4. Conflicts — pending pull conflicts with a local-vs-remote diff
//      and explicit resolution (source wins / target wins / manual
//      merge / skip).
//
// Honest UI contract: loading, error and empty states are explicit;
// a failed test or failed sync is reported as a failure, never as
// success. This tab is NOT wired into the dashboard layout here —
// the orchestrator registers it.
// ═══════════════════════════════════════════════════════════════════

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  CircleSlash,
  Cpu,
  Globe,
  Loader2,
  Pause,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Table2,
  Trash2,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { toast } from 'sonner';

// ── Types (mirror the API contracts) ───────────────────────────────

interface ConnectorInfo {
  id: string;
  label: string;
  description: string;
  capabilities: { pull: boolean; push: boolean };
  activationRequirements: string[];
}

interface FieldMappingRow {
  source: string;
  target: string;
  transform: string;
}

interface ConnectionInfo {
  id: string;
  connectorId: string;
  name: string;
  status: 'draft' | 'testing' | 'active' | 'paused' | 'disconnected' | string;
  config: Record<string, unknown>;
  fieldMappings: FieldMappingRow[];
  conflictPolicy: string;
  syncDirection: string;
  lastCursor: unknown;
  lastHealth: { ok?: boolean; checkedAt?: string; detail?: string };
  hasCredentials: boolean;
  createdAt: string;
  updatedAt: string;
}

interface SyncRunInfo {
  id: string;
  direction: string;
  status: string;
  recordsProcessed: number;
  recordsCreated: number;
  recordsUpdated: number;
  recordsSkipped: number;
  conflictsDetected: number;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

interface ConflictInfo {
  id: string;
  connectionId: string;
  entityType: string;
  externalId: string;
  status: string;
  localSnapshot: Record<string, unknown> | null;
  remoteSnapshot: Record<string, unknown> | null;
  createdAt: string;
}

const TARGET_FIELD_WHITELIST = [
  'businessName',
  'website',
  'email',
  'phone',
  'city',
  'country',
  'niche',
  'ownerName',
  'notes',
];

const TRANSFORMS = [
  'identity',
  'trim',
  'lowercase',
  'uppercase',
  'titlecase',
  'number_coerce',
  'date_to_iso',
];

const CONFLICT_POLICIES = [
  { value: 'manual', label: 'Manual review (create a pending conflict)' },
  { value: 'source_wins', label: 'Source wins (apply remote)' },
  { value: 'target_wins', label: 'Target wins (keep local)' },
  { value: 'newest_wins', label: 'Newest wins (compare timestamps)' },
];

const STATUS_BADGE_STYLES: Record<string, string> = {
  draft: 'bg-muted text-muted-foreground',
  testing: 'bg-blue-500/15 text-blue-600',
  active: 'bg-emerald-500/15 text-emerald-600',
  paused: 'bg-amber-500/15 text-amber-600',
  disconnected: 'bg-red-500/15 text-red-600',
};

// ── Small helpers ──────────────────────────────────────────────────

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error(body?.error || `Request failed (HTTP ${response.status})`);
  }
  return body;
}

function formatWhen(iso?: string | null): string {
  if (!iso) return 'never';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return String(iso);
  }
}

// ── Component ─────────────────────────────────────────────────────

export default function IntegrationsTab() {
  const [connectors, setConnectors] = useState<ConnectorInfo[]>([]);
  const [connections, setConnections] = useState<ConnectionInfo[]>([]);
  const [runs, setRuns] = useState<SyncRunInfo[]>([]);
  const [runsFor, setRunsFor] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<ConflictInfo[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [loadingConnections, setLoadingConnections] = useState(true);
  const [loadingConflicts, setLoadingConflicts] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [connectionsError, setConnectionsError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [runSummary, setRunSummary] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState<ConnectionInfo | null>(null);

  // Create-form state
  const [formOpen, setFormOpen] = useState(false);
  const [formConnectorId, setFormConnectorId] = useState('');
  const [formName, setFormName] = useState('');
  const [formConfig, setFormConfig] = useState<Record<string, string>>({});
  const [formCredentials, setFormCredentials] = useState<Record<string, string>>({});
  const [formMappings, setFormMappings] = useState<FieldMappingRow[]>([]);
  const [formPolicy, setFormPolicy] = useState('manual');
  const [formDirection, setFormDirection] = useState('pull');
  const [formSubmitting, setFormSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Conflict resolution state
  const [conflictDetail, setConflictDetail] = useState<ConflictInfo | null>(null);
  const [manualMerge, setManualMerge] = useState<Record<string, string>>({});
  const [resolving, setResolving] = useState(false);

  const loadCatalog = useCallback(async () => {
    setLoadingCatalog(true);
    setCatalogError(null);
    try {
      const data = await api<{ connectors: ConnectorInfo[] }>('/api/integrations/connectors');
      setConnectors(data.connectors);
    } catch (error) {
      setCatalogError(error instanceof Error ? error.message : 'Failed to load the connector catalog');
    } finally {
      setLoadingCatalog(false);
    }
  }, []);

  const loadConnections = useCallback(async () => {
    setLoadingConnections(true);
    setConnectionsError(null);
    try {
      const data = await api<{ connections: ConnectionInfo[] }>('/api/integrations/connections');
      setConnections(data.connections);
    } catch (error) {
      setConnectionsError(error instanceof Error ? error.message : 'Failed to load connections');
    } finally {
      setLoadingConnections(false);
    }
  }, []);

  const loadConflicts = useCallback(async (connectionId: string) => {
    setLoadingConflicts(true);
    try {
      const data = await api<{ conflicts: ConflictInfo[] }>(
        `/api/integrations/connections/${connectionId}/conflicts`
      );
      setConflicts(data.conflicts);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to load conflicts');
      setConflicts([]);
    } finally {
      setLoadingConflicts(false);
    }
  }, []);

  const loadRuns = useCallback(async (connectionId: string) => {
    setRunsFor(connectionId);
    try {
      const data = await api<{ runs: SyncRunInfo[] }>(
        `/api/integrations/connections/${connectionId}/sync`
      );
      setRuns(data.runs);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to load run history');
      setRuns([]);
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
    void loadConnections();
  }, [loadCatalog, loadConnections]);

  // ── Lifecycle actions ───────────────────────────────────────────

  async function runConnectionAction(connection: ConnectionInfo, action: string): Promise<void> {
    setBusyAction(`${connection.id}:${action}`);
    try {
      await api(`/api/integrations/connections/${connection.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ action }),
      });
      toast.success(`${action} succeeded for "${connection.name}".`);
      await loadConnections();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `${action} failed`);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleTest(connection: ConnectionInfo): Promise<void> {
    setBusyAction(`${connection.id}:test`);
    try {
      const data = await api<{ ok: boolean; detail: string }>(
        `/api/integrations/connections/${connection.id}/test`,
        { method: 'POST' }
      );
      // Honest result reporting — failures are shown as failures.
      if (data.ok) {
        toast.success(`Test passed: ${data.detail}`);
      } else {
        toast.error(`Test failed: ${data.detail}`);
      }
      await loadConnections();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Test failed');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSync(connection: ConnectionInfo, direction: 'pull' | 'push'): Promise<void> {
    setBusyAction(`${connection.id}:sync`);
    try {
      const data = await api<{
        ok: boolean;
        status: string;
        direction: string;
        counts: {
          processed: number;
          created: number;
          updated: number;
          skipped: number;
          conflictsDetected: number;
        };
        pendingConflicts: number;
        diagnostics: string[];
        error?: string;
      }>(`/api/integrations/connections/${connection.id}/sync`, {
        method: 'POST',
        body: JSON.stringify({ direction }),
      });
      const c = data.counts;
      const summary = `${data.direction} ${data.status}: ${c.processed} processed, ${c.created} created, ${c.updated} updated, ${c.skipped} skipped, ${c.conflictsDetected} conflict(s) detected${data.pendingConflicts > 0 ? `, ${data.pendingConflicts} pending review` : ''}.`;
      setRunSummary(data.error ? `${summary} Errors: ${data.error}` : summary);
      if (data.ok) {
        toast.success('Sync run completed.');
      } else {
        toast.error(`Sync run failed: ${data.error ?? 'unknown error'}`);
      }
      await Promise.all([loadConnections(), loadRuns(connection.id), loadConflicts(connection.id)]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Sync failed');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDelete(connection: ConnectionInfo): Promise<void> {
    setBusyAction(`${connection.id}:delete`);
    try {
      await api(`/api/integrations/connections/${connection.id}`, { method: 'DELETE' });
      toast.success(`Connection "${connection.name}" disconnected and deleted.`);
      setConfirmDisconnect(null);
      if (runsFor === connection.id) {
        setRunsFor(null);
        setRuns([]);
      }
      setConflicts([]);
      await loadConnections();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Delete failed');
    } finally {
      setBusyAction(null);
    }
  }

  // ── Create form ────────────────────────────────────────────────

  const selectedConnector = connectors.find((c) => c.id === formConnectorId);

  function resetForm(): void {
    setFormName('');
    setFormConfig({});
    setFormCredentials({});
    setFormMappings([]);
    setFormPolicy('manual');
    setFormDirection('pull');
    setFormError(null);
  }

  async function handleCreate(): Promise<void> {
    setFormError(null);
    if (!formConnectorId) {
      setFormError('Select a connector first.');
      return;
    }
    if (!formName.trim()) {
      setFormError('A connection name is required.');
      return;
    }
    setFormSubmitting(true);
    try {
      await api('/api/integrations/connections', {
        method: 'POST',
        body: JSON.stringify({
          connectorId: formConnectorId,
          name: formName.trim(),
          config: formConfig,
          credentials: Object.keys(formCredentials).length > 0 ? formCredentials : undefined,
          fieldMappings: formMappings,
          conflictPolicy: formPolicy,
          syncDirection: formDirection,
        }),
      });
      toast.success('Connection created in draft status. Run a test, then activate it.');
      setFormOpen(false);
      resetForm();
      await loadConnections();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Failed to create the connection');
    } finally {
      setFormSubmitting(false);
    }
  }

  // ── Conflict resolution ─────────────────────────────────────────

  async function handleResolve(conflict: ConflictInfo, resolution: string): Promise<void> {
    setResolving(true);
    try {
      await api(`/api/integrations/conflicts/${conflict.id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({
          resolution,
          ...(resolution === 'manual_merge' ? { manualData: manualMerge } : {}),
        }),
      });
      toast.success('Conflict resolved.');
      setConflictDetail(null);
      setManualMerge({});
      await loadConflicts(conflict.connectionId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to resolve the conflict');
    } finally {
      setResolving(false);
    }
  }

  function openConflictDetail(conflict: ConflictInfo): void {
    setConflictDetail(conflict);
    const merged: Record<string, string> = {};
    for (const field of TARGET_FIELD_WHITELIST) {
      const localValue = conflict.localSnapshot?.[field];
      const remoteValue = conflict.remoteSnapshot?.[field];
      // Default the manual-merge editor to the local value.
      if (typeof localValue === 'string' && localValue) merged[field] = localValue;
      else if (typeof remoteValue === 'string' && remoteValue) merged[field] = remoteValue;
    }
    setManualMerge(merged);
  }

  // ── Render helpers ─────────────────────────────────────────────

  function configFieldsFor(connectorId: string): { key: string; label: string; textarea?: boolean; placeholder?: string }[] {
    if (connectorId === 'generic_rest') {
      return [
        { key: 'baseUrl', label: 'Base URL (https required)', placeholder: 'https://api.example.com' },
        { key: 'listPath', label: 'List path', placeholder: '/api/contacts' },
        { key: 'pushPath', label: 'Push path (optional)', placeholder: '/api/import' },
        { key: 'authHeaderName', label: 'Auth header name (optional)', placeholder: 'Authorization' },
        { key: 'authHeaderTemplate', label: 'Auth header template (optional)', placeholder: 'Bearer {apiKey}' },
      ];
    }
    if (connectorId === 'csv_source') {
      return [
        { key: 'csvContent', label: 'CSV document (pasted text — no file upload)', textarea: true, placeholder: 'id,company,email\n1,Acme,a@b.c' },
        { key: 'idColumn', label: 'ID column', placeholder: 'id' },
      ];
    }
    return [];
  }

  function credentialFieldsFor(connectorId: string): { key: string; label: string; placeholder?: string }[] {
    if (connectorId === 'generic_rest') {
      return [{ key: 'apiKey', label: 'API key (referenced as {apiKey} in the template)', placeholder: 'stored encrypted — never displayed again' }];
    }
    return [];
  }

  function renderHealth(connection: ConnectionInfo): React.ReactNode {
    const health = connection.lastHealth ?? {};
    if (health.checkedAt === undefined) {
      return <span className="text-xs text-muted-foreground">No test recorded yet.</span>;
    }
    const ok = health.ok === true;
    return (
      <span className={`text-xs ${ok ? 'text-emerald-600' : 'text-red-600'}`}>
        {ok ? 'Last test passed' : 'Last test failed'} — {health.detail ?? 'no detail recorded'}{' '}
        <span className="text-muted-foreground">({formatWhen(health.checkedAt)})</span>
      </span>
    );
  }

  // ── Sections ───────────────────────────────────────────────────

  return (
    <TooltipProvider>
      <div className="space-y-6 p-4 md:p-6">
        {/* ── Connector catalog ───────────────────────────────────── */}
        <section>
          <div className="mb-3 flex items-center gap-2">
            <Cpu className="h-4 w-4" />
            <h2 className="text-lg font-semibold">Connectors</h2>
            <Button variant="ghost" size="sm" onClick={() => void loadCatalog()} disabled={loadingCatalog}>
              {loadingCatalog ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              Refresh
            </Button>
          </div>
          {loadingCatalog ? (
            <p className="text-sm text-muted-foreground">Loading connector catalog…</p>
          ) : catalogError ? (
            <p className="text-sm text-red-600">Failed to load connectors: {catalogError}</p>
          ) : connectors.length === 0 ? (
            <p className="text-sm text-muted-foreground">No connectors are registered.</p>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {connectors.map((connector) => (
                <Card key={connector.id}>
                  <CardHeader className="pb-2">
                    <CardTitle className="flex items-center gap-2 text-base">
                      <Globe className="h-4 w-4" />
                      {connector.label}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2">
                    <p className="text-sm text-muted-foreground">{connector.description}</p>
                    <div className="flex flex-wrap gap-2">
                      <Badge variant={connector.capabilities.pull ? 'default' : 'secondary'}>
                        {connector.capabilities.pull ? 'Pull' : 'No pull'}
                      </Badge>
                      <Badge variant={connector.capabilities.push ? 'default' : 'secondary'}>
                        {connector.capabilities.push ? 'Push' : 'No push'}
                      </Badge>
                    </div>
                    <div>
                      <p className="text-xs font-medium text-muted-foreground">Activation requirements</p>
                      <ul className="mt-1 list-inside list-disc space-y-0.5 text-xs text-muted-foreground">
                        {connector.activationRequirements.map((req) => (
                          <li key={req}>{req}</li>
                        ))}
                      </ul>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </section>

        {/* ── Connections ─────────────────────────────────────────── */}
        <section>
          <div className="mb-3 flex items-center gap-2">
            <Plug className="h-4 w-4" />
            <h2 className="text-lg font-semibold">Connections</h2>
            <Button size="sm" onClick={() => setFormOpen((open) => !open)}>
              {formOpen ? <XCircle className="mr-1 h-4 w-4" /> : <Plus className="mr-1 h-4 w-4" />}
              {formOpen ? 'Close form' : 'New connection'}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void loadConnections()} disabled={loadingConnections}>
              {loadingConnections ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              Refresh
            </Button>
          </div>

          {runSummary && (
            <div className="mb-3 rounded-md border bg-muted/40 p-3 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2">
                  <ArrowLeftRight className="h-4 w-4" /> Last sync result
                </span>
                <Button variant="ghost" size="sm" onClick={() => setRunSummary(null)}>
                  Dismiss
                </Button>
              </div>
              <p className="mt-1 text-muted-foreground">{runSummary}</p>
            </div>
          )}

          {loadingConnections ? (
            <p className="text-sm text-muted-foreground">Loading connections…</p>
          ) : connectionsError ? (
            <p className="text-sm text-red-600">Failed to load connections: {connectionsError}</p>
          ) : connections.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No integration connections yet. Create one to pull or push lead data.
            </p>
          ) : (
            <div className="space-y-3">
              {connections.map((connection) => {
                const canActivate = connection.status === 'testing' && connection.lastHealth?.ok === true;
                const canSync = connection.status === 'active';
                return (
                  <Card key={connection.id}>
                    <CardContent className="space-y-3 pt-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{connection.name}</span>
                          <Badge className={STATUS_BADGE_STYLES[connection.status] ?? ''}>{connection.status}</Badge>
                          <Badge variant="outline">{connection.connectorId}</Badge>
                          <Badge variant="outline">
                            {connection.syncDirection} · {connection.conflictPolicy}
                          </Badge>
                          {connection.hasCredentials ? (
                            <Badge variant="outline">credentials stored (encrypted)</Badge>
                          ) : (
                            <Badge variant="outline">no credentials</Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => void handleTest(connection)}
                            disabled={busyAction !== null || connection.status === 'disconnected'}
                          >
                            {busyAction === `${connection.id}:test` ? (
                              <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                            ) : (
                              <CheckCircle2 className="mr-1 h-4 w-4" />
                            )}
                            Test
                          </Button>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={!canActivate || busyAction !== null}
                                onClick={() => void runConnectionAction(connection, 'activate')}
                              >
                                {busyAction === `${connection.id}:activate` ? (
                                  <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                                ) : (
                                  <Play className="mr-1 h-4 w-4" />
                                )}
                                Activate
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>
                              {canSync
                                ? 'Connection is active.'
                                : connection.status !== 'testing'
                                  ? 'Run a test first (draft → testing), then activate.'
                                  : connection.lastHealth?.ok === true
                                    ? 'Ready to activate.'
                                    : 'Activation requires a PASSING connection test. The last test failed or was never run.'}
                            </TooltipContent>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={!canSync || busyAction !== null}
                                onClick={() => void handleSync(connection, connection.syncDirection === 'push' ? 'push' : 'pull')}
                              >
                                {busyAction === `${connection.id}:sync` ? (
                                  <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                                ) : (
                                  <ArrowLeftRight className="mr-1 h-4 w-4" />
                                )}
                                Sync now
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>
                              {canSync
                                ? 'Run a sync now.'
                                : 'Only active connections can sync. Test and activate the connection first.'}
                            </TooltipContent>
                          </Tooltip>
                          {connection.status === 'active' ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busyAction !== null}
                              onClick={() => void runConnectionAction(connection, 'pause')}
                            >
                              <Pause className="mr-1 h-4 w-4" /> Pause
                            </Button>
                          ) : connection.status === 'paused' ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busyAction !== null}
                              onClick={() => void runConnectionAction(connection, 'resume')}
                            >
                              <Play className="mr-1 h-4 w-4" /> Resume
                            </Button>
                          ) : null}
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busyAction !== null || connection.status === 'disconnected'}
                            onClick={() => setConfirmDisconnect(connection)}
                          >
                            <CircleSlash className="mr-1 h-4 w-4" /> Disconnect
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              void loadRuns(connection.id);
                              void loadConflicts(connection.id);
                            }}
                          >
                            <Table2 className="mr-1 h-4 w-4" /> Runs / Conflicts
                          </Button>
                          {connection.status === 'disconnected' && (
                            <Button
                              size="sm"
                              variant="destructive"
                              disabled={busyAction !== null}
                              onClick={() => void handleDelete(connection)}
                            >
                              {busyAction === `${connection.id}:delete` ? (
                                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                              ) : (
                                <Trash2 className="mr-1 h-4 w-4" />
                              )}
                              Delete
                            </Button>
                          )}
                        </div>
                      </div>
                      {renderHealth(connection)}
                      <div className="text-xs text-muted-foreground">
                        Field mappings: {connection.fieldMappings.length > 0
                          ? connection.fieldMappings.map((m) => `${m.source} → ${m.target} (${m.transform})`).join(', ')
                          : 'none configured'}
                      </div>
                      {runsFor === connection.id && runs.length > 0 && (
                        <div className="rounded-md border p-2">
                          <p className="mb-1 text-xs font-medium">Recent sync runs</p>
                          <ul className="space-y-1 text-xs text-muted-foreground">
                            {runs.slice(0, 5).map((run) => (
                              <li key={run.id}>
                                {formatWhen(run.startedAt)} — {run.direction} {run.status}: {run.recordsProcessed} processed,{' '}
                                {run.recordsCreated} created, {run.recordsUpdated} updated, {run.recordsSkipped} skipped,{' '}
                                {run.conflictsDetected} conflict(s)
                                {run.error ? ` — error: ${run.error}` : ''}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </section>

        {/* ── Create form ─────────────────────────────────────────── */}
        {formOpen && (
          <section>
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-base">New connection</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="integration-connector">Connector</Label>
                    <Select
                      value={formConnectorId}
                      onValueChange={(value) => {
                        setFormConnectorId(value);
                        setFormConfig({});
                        setFormCredentials({});
                      }}
                    >
                      <SelectTrigger id="integration-connector">
                        <SelectValue placeholder="Select a connector" />
                      </SelectTrigger>
                      <SelectContent>
                        {connectors.map((connector) => (
                          <SelectItem key={connector.id} value={connector.id}>
                            {connector.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {selectedConnector && (
                      <p className="text-xs text-muted-foreground">{selectedConnector.description}</p>
                    )}
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="integration-name">Connection name</Label>
                    <Input
                      id="integration-name"
                      value={formName}
                      onChange={(event) => setFormName(event.target.value)}
                      placeholder="e.g. HubSpot contacts export"
                    />
                  </div>
                </div>

                {selectedConnector && (
                  <div className="grid gap-4 md:grid-cols-2">
                    {configFieldsFor(selectedConnector.id).map((field) => (
                      <div key={field.key} className="space-y-1">
                        <Label htmlFor={`config-${field.key}`}>{field.label}</Label>
                        {field.textarea ? (
                          <Textarea
                            id={`config-${field.key}`}
                            value={formConfig[field.key] ?? ''}
                            onChange={(event) =>
                              setFormConfig((prev) => ({ ...prev, [field.key]: event.target.value }))
                            }
                            placeholder={field.placeholder}
                            rows={5}
                          />
                        ) : (
                          <Input
                            id={`config-${field.key}`}
                            value={formConfig[field.key] ?? ''}
                            onChange={(event) =>
                              setFormConfig((prev) => ({ ...prev, [field.key]: event.target.value }))
                            }
                            placeholder={field.placeholder}
                          />
                        )}
                      </div>
                    ))}
                    {credentialFieldsFor(selectedConnector.id).map((field) => (
                      <div key={field.key} className="space-y-1">
                        <Label htmlFor={`cred-${field.key}`}>{field.label}</Label>
                        <Input
                          id={`cred-${field.key}`}
                          type="password"
                          value={formCredentials[field.key] ?? ''}
                          onChange={(event) =>
                            setFormCredentials((prev) => ({ ...prev, [field.key]: event.target.value }))
                          }
                          placeholder={field.placeholder}
                        />
                        <p className="text-xs text-muted-foreground">
                          Stored encrypted (AES-256-GCM). Never displayed again after saving.
                        </p>
                      </div>
                    ))}
                  </div>
                )}

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label>Field mappings (source → target · transform)</Label>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        setFormMappings((rows) => [...rows, { source: '', target: 'businessName', transform: 'identity' }])
                      }
                    >
                      <Plus className="mr-1 h-4 w-4" /> Add mapping
                    </Button>
                  </div>
                  {formMappings.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      No mappings yet. Pulled records without a businessName mapping cannot create leads.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {formMappings.map((row, index) => (
                        <div key={index} className="grid grid-cols-12 items-center gap-2">
                          <Input
                            className="col-span-4"
                            placeholder="External field (source)"
                            value={row.source}
                            onChange={(event) =>
                              setFormMappings((rows) =>
                                rows.map((r, i) => (i === index ? { ...r, source: event.target.value } : r))
                              )
                            }
                          />
                          <Select
                            value={row.target}
                            onValueChange={(value) =>
                              setFormMappings((rows) => rows.map((r, i) => (i === index ? { ...r, target: value } : r)))
                            }
                          >
                            <SelectTrigger className="col-span-4">
                              <SelectValue placeholder="Lead field (target)" />
                            </SelectTrigger>
                            <SelectContent>
                              {TARGET_FIELD_WHITELIST.map((field) => (
                                <SelectItem key={field} value={field}>
                                  {field}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Select
                            value={row.transform}
                            onValueChange={(value) =>
                              setFormMappings((rows) =>
                                rows.map((r, i) => (i === index ? { ...r, transform: value } : r))
                              )
                            }
                          >
                            <SelectTrigger className="col-span-3">
                              <SelectValue placeholder="Transform" />
                            </SelectTrigger>
                            <SelectContent>
                              {TRANSFORMS.map((transform) => (
                                <SelectItem key={transform} value={transform}>
                                  {transform}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="col-span-1"
                            onClick={() => setFormMappings((rows) => rows.filter((_, i) => i !== index))}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-1">
                    <Label>Conflict policy</Label>
                    <Select value={formPolicy} onValueChange={(value) => setFormPolicy(value)}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {CONFLICT_POLICIES.map((policy) => (
                          <SelectItem key={policy.value} value={policy.value}>
                            {policy.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">
                      What to do when local and remote data changed concurrently. Manual always creates a pending conflict.
                    </p>
                  </div>
                  <div className="space-y-1">
                    <Label>Sync direction</Label>
                    <Select value={formDirection} onValueChange={(value) => setFormDirection(value)}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="pull">Pull (external → leads)</SelectItem>
                        <SelectItem value="push">Push (leads → external)</SelectItem>
                        <SelectItem value="bidirectional">Bidirectional (runs pull; push is an explicit leg)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {formError && (
                  <p className="flex items-center gap-2 text-sm text-red-600">
                    <AlertTriangle className="h-4 w-4" /> {formError}
                  </p>
                )}
                <div className="flex gap-2">
                  <Button onClick={() => void handleCreate()} disabled={formSubmitting}>
                    {formSubmitting ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Plus className="mr-1 h-4 w-4" />}
                    Create draft connection
                  </Button>
                  <Button variant="ghost" onClick={resetForm} disabled={formSubmitting}>
                    Clear
                  </Button>
                </div>
              </CardContent>
            </Card>
          </section>
        )}

        {/* ── Conflicts ───────────────────────────────────────────── */}
        <section>
          <div className="mb-3 flex items-center gap-2">
            <AlertTriangle className="h-4 w-4" />
            <h2 className="text-lg font-semibold">Sync conflicts</h2>
          </div>
          {loadingConflicts ? (
            <p className="text-sm text-muted-foreground">Loading conflicts…</p>
          ) : conflicts.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No pending conflicts. Conflicts appear here when a pull found locally-edited data and the policy is manual
              (or timestamps could not be compared). Use a connection&apos;s Runs / Conflicts button to load its queue.
            </p>
          ) : (
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-sm">
                <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2">Entity</th>
                    <th className="px-3 py-2">External ID</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2">Detected</th>
                    <th className="px-3 py-2">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {conflicts.map((conflict) => (
                    <tr key={conflict.id} className="border-t">
                      <td className="px-3 py-2">{conflict.entityType}</td>
                      <td className="px-3 py-2 font-mono text-xs">{conflict.externalId}</td>
                      <td className="px-3 py-2">
                        <Badge variant={conflict.status === 'pending' ? 'destructive' : 'secondary'}>
                          {conflict.status}
                        </Badge>
                      </td>
                      <td className="px-3 py-2 text-xs text-muted-foreground">{formatWhen(conflict.createdAt)}</td>
                      <td className="px-3 py-2">
                        <Button size="sm" variant="outline" onClick={() => openConflictDetail(conflict)}>
                          Review
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* ── Conflict detail / resolution dialog ─────────────────── */}
        {conflictDetail && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
            <Card className="max-h-[85vh] w-full max-w-2xl overflow-y-auto">
              <CardHeader className="pb-2">
                <CardTitle className="text-base">
                  Conflict: {conflictDetail.entityType} &quot;{conflictDetail.externalId}&quot;
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid gap-3 md:grid-cols-2">
                  <div className="rounded-md border p-2">
                    <p className="mb-1 text-xs font-medium">Local (target) snapshot</p>
                    <pre className="overflow-x-auto text-xs text-muted-foreground">
                      {JSON.stringify(conflictDetail.localSnapshot ?? {}, null, 2)}
                    </pre>
                  </div>
                  <div className="rounded-md border p-2">
                    <p className="mb-1 text-xs font-medium">Remote (source) snapshot</p>
                    <pre className="overflow-x-auto text-xs text-muted-foreground">
                      {JSON.stringify(conflictDetail.remoteSnapshot ?? {}, null, 2)}
                    </pre>
                  </div>
                </div>

                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    Manual merge values (applied to the lead — whitelisted fields only)
                  </p>
                  {TARGET_FIELD_WHITELIST.map((field) => (
                    <div key={field} className="grid grid-cols-3 items-center gap-2">
                      <Label className="text-xs">{field}</Label>
                      <Input
                        className="col-span-2"
                        value={manualMerge[field] ?? ''}
                        onChange={(event) =>
                          setManualMerge((prev) => ({ ...prev, [field]: event.target.value }))
                        }
                        placeholder="(leave empty to skip this field)"
                      />
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button size="sm" disabled={resolving} onClick={() => void handleResolve(conflictDetail, 'source_wins')}>
                    Remote wins
                  </Button>
                  <Button size="sm" disabled={resolving} onClick={() => void handleResolve(conflictDetail, 'target_wins')}>
                    Keep local
                  </Button>
                  <Button size="sm" disabled={resolving} onClick={() => void handleResolve(conflictDetail, 'manual_merge')}>
                    {resolving ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
                    Apply manual merge
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={resolving}
                    onClick={() => void handleResolve(conflictDetail, 'skipped')}
                  >
                    Skip conflict
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConflictDetail(null)} disabled={resolving}>
                    Close
                  </Button>
                </div>
              </CardContent>
            </Card>
          </div>
        )}

        {/* ── Disconnect confirm ──────────────────────────────────── */}
        <AlertDialog
          open={confirmDisconnect !== null}
          onOpenChange={(open) => {
            if (!open) setConfirmDisconnect(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Disconnect this connection?</AlertDialogTitle>
              <AlertDialogDescription>
                {confirmDisconnect &&
                  `"${confirmDisconnect.name}" will be disconnected and its stored credentials will be permanently cleared (real revocation). It cannot sync or resume until recreated. To also remove the connection row, use Delete after disconnecting.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={() => confirmDisconnect && void runConnectionAction(confirmDisconnect, 'disconnect')}>
                Disconnect
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </TooltipProvider>
  );
}
