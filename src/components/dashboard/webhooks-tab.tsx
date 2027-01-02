'use client';

// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Webhooks Tab (NEW-07)
//
// Owner-facing webhook management UI:
//   - endpoint list (URL, events, status, failure counters)
//   - register form (https-only URL validation, event multi-select)
//   - one-time secret reveal modal (create + rotate)
//   - per-endpoint delivery log with replay buttons
//   - receiver docs: the HMAC-SHA256 signature verification recipe
//
// NOTE: this tab is intentionally NOT wired into dashboard-layout —
// the orchestrator registers it.
// ═══════════════════════════════════════════════════════════════════

import React, { useCallback, useEffect, useState } from 'react';
import {
  Webhook as WebhookIcon,
  Plus,
  RefreshCw,
  Trash2,
  Copy,
  CheckCircle2,
  AlertTriangle,
  PauseCircle,
  PlayCircle,
  RotateCcw,
  Loader2,
  KeyRound,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';

// ===== TYPES =====

interface WebhookEndpointView {
  id: string;
  url: string;
  description: string | null;
  events: string[];
  status: string;
  pausedReason: string | null;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastRotatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface WebhookDeliveryView {
  id: string;
  eventId: string;
  eventType: string;
  sequence: number;
  status: string;
  attempts: number;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  lastStatusCode: number | null;
  lastError: string | null;
  responseSnippet: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

const WEBHOOK_EVENTS = ['lead.created', 'lead.stage_changed', 'deal.won', 'deal.lost'] as const;

// ===== HELPERS =====

function formatDate(iso: string | null): string {
  if (!iso) return 'never';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function statusBadge(status: string) {
  if (status === 'delivered') return <Badge className="bg-green-100 text-green-800">delivered</Badge>;
  if (status === 'pending') return <Badge className="bg-blue-100 text-blue-800">pending</Badge>;
  if (status === 'failed') return <Badge className="bg-amber-100 text-amber-800">failed</Badge>;
  if (status === 'dead') return <Badge className="bg-red-100 text-red-800">dead</Badge>;
  return <Badge variant="secondary">{status}</Badge>;
}

// ===== SECRET REVEAL MODAL =====

function SecretRevealModal({
  secret,
  context,
  onClose,
}: {
  secret: string;
  context: 'created' | 'rotated';
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Webhook signing secret"
    >
      <div className="w-full max-w-xl rounded-lg bg-background p-6 shadow-xl">
        <h3 className="flex items-center gap-2 text-lg font-semibold">
          <KeyRound className="h-5 w-5" aria-hidden="true" />
          {context === 'created' ? 'Webhook endpoint created' : 'Signing secret rotated'}
        </h3>
        <p className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <AlertTriangle className="mr-1 inline h-4 w-4" aria-hidden="true" />
          This signing secret is shown <strong>exactly once</strong>. Store it now — it cannot be
          viewed again (it is stored encrypted and never sent back by the API).
        </p>
        <div className="mt-4 flex items-center gap-2">
          <code className="flex-1 break-all rounded-md bg-muted p-3 font-mono text-xs">{secret}</code>
          <Button type="button" variant="outline" size="sm" onClick={copy} aria-label="Copy secret">
            {copied ? <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
            {copied ? 'Copied' : 'Copy'}
          </Button>
        </div>
        <div className="mt-4 flex justify-end">
          <Button type="button" onClick={onClose}>
            I saved the secret
          </Button>
        </div>
      </div>
    </div>
  );
}

// ===== MAIN COMPONENT =====

export function WebhooksTab() {
  const [endpoints, setEndpoints] = useState<WebhookEndpointView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Register form state
  const [formUrl, setFormUrl] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formEvents, setFormEvents] = useState<string[]>(['lead.created']);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // One-time secret reveal state (shown exactly once)
  const [secretReveal, setSecretReveal] = useState<{ secret: string; context: 'created' | 'rotated' } | null>(null);

  // Delivery log state (per expanded endpoint)
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [deliveries, setDeliveries] = useState<WebhookDeliveryView[]>([]);
  const [deliveriesLoading, setDeliveriesLoading] = useState(false);
  const [deliveriesError, setDeliveriesError] = useState<string | null>(null);

  const loadEndpoints = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/webhooks/endpoints');
      if (!res.ok) throw new Error(`Failed to load endpoints (HTTP ${res.status}).`);
      const body = (await res.json()) as { endpoints?: WebhookEndpointView[] };
      setEndpoints(Array.isArray(body.endpoints) ? body.endpoints : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load webhook endpoints.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadEndpoints();
  }, [loadEndpoints]);

  const loadDeliveries = useCallback(async (endpointId: string) => {
    setDeliveriesLoading(true);
    setDeliveriesError(null);
    try {
      const res = await fetch(`/api/webhooks/endpoints/${endpointId}?limit=20`);
      if (!res.ok) throw new Error(`Failed to load delivery log (HTTP ${res.status}).`);
      const body = (await res.json()) as { deliveries?: WebhookDeliveryView[] };
      setDeliveries(Array.isArray(body.deliveries) ? body.deliveries : []);
    } catch (err) {
      setDeliveriesError(err instanceof Error ? err.message : 'Failed to load delivery log.');
    } finally {
      setDeliveriesLoading(false);
    }
  }, []);

  const toggleEndpoint = (endpointId: string) => {
    if (expandedId === endpointId) {
      setExpandedId(null);
      return;
    }
    setExpandedId(endpointId);
    setDeliveries([]);
    loadDeliveries(endpointId);
  };

  const toggleEvent = (event: string) => {
    setFormEvents((prev) =>
      prev.includes(event) ? prev.filter((e) => e !== event) : [...prev, event]
    );
  };

  const registerEndpoint = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    // https-only validation (client-side honesty; the API enforces it too).
    const url = formUrl.trim();
    if (!url) {
      setFormError('URL is required.');
      return;
    }
    if (!/^https:\/\//i.test(url)) {
      setFormError('Endpoint URL must start with https:// (http:// is rejected).');
      return;
    }
    if (formEvents.length === 0) {
      setFormError('Select at least one event.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/webhooks/endpoints', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url,
          events: formEvents,
          description: formDescription.trim() || undefined,
        }),
      });
      const body = (await res.json()) as { secret?: string; error?: string };
      if (!res.ok || !body.secret) {
        throw new Error(body.error || `Registration failed (HTTP ${res.status}).`);
      }
      setFormUrl('');
      setFormDescription('');
      setFormEvents(['lead.created']);
      setSecretReveal({ secret: body.secret, context: 'created' });
      await loadEndpoints();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Registration failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const rotateSecret = async (endpointId: string) => {
    setBusy(`rotate:${endpointId}`);
    setActionError(null);
    try {
      const res = await fetch(`/api/webhooks/endpoints/${endpointId}/rotate-secret`, { method: 'POST' });
      const body = (await res.json()) as { secret?: string; error?: string };
      if (!res.ok || !body.secret) throw new Error(body.error || `Rotation failed (HTTP ${res.status}).`);
      setSecretReveal({ secret: body.secret, context: 'rotated' });
      await loadEndpoints();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Secret rotation failed.');
    } finally {
      setBusy(null);
    }
  };

  const setStatus = async (endpointId: string, status: 'active' | 'paused') => {
    setBusy(`status:${endpointId}`);
    setActionError(null);
    try {
      const res = await fetch(`/api/webhooks/endpoints/${endpointId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) {
        const body = (await res.json()) as { error?: string };
        throw new Error(body.error || `Update failed (HTTP ${res.status}).`);
      }
      await loadEndpoints();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Update failed.');
    } finally {
      setBusy(null);
    }
  };

  const deleteEndpoint = async (endpointId: string) => {
    setBusy(`delete:${endpointId}`);
    setActionError(null);
    try {
      const res = await fetch(`/api/webhooks/endpoints/${endpointId}`, { method: 'DELETE' });
      if (!res.ok) {
        const body = (await res.json()) as { error?: string };
        throw new Error(body.error || `Delete failed (HTTP ${res.status}).`);
      }
      if (expandedId === endpointId) setExpandedId(null);
      await loadEndpoints();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Delete failed.');
    } finally {
      setBusy(null);
    }
  };

  const replay = async (endpointId: string, payload: { deliveryId: string } | { allDead: true }) => {
    setBusy(`replay:${endpointId}:${'deliveryId' in payload ? payload.deliveryId : 'all'}`);
    setActionError(null);
    try {
      const res = await fetch(`/api/webhooks/endpoints/${endpointId}/replay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const body = (await res.json()) as { error?: string };
        throw new Error(body.error || `Replay failed (HTTP ${res.status}).`);
      }
      await loadDeliveries(endpointId);
      await loadEndpoints();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Replay failed.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-6">
      {secretReveal && (
        <SecretRevealModal
          secret={secretReveal.secret}
          context={secretReveal.context}
          onClose={() => setSecretReveal(null)}
        />
      )}

      {/* ── Docs blurb: signature verification recipe ── */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <WebhookIcon className="h-5 w-5" aria-hidden="true" />
            Webhooks — receiver verification recipe
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm text-muted-foreground">
          <p>
            Every delivery is signed. Verify it with the endpoint signing secret before trusting
            the body:
          </p>
          <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs leading-relaxed">
{`// 1. Read the raw request body as text (do not re-serialize JSON).
const body = await request.text();
// 2. Take the delivery headers:
const eventId   = request.headers.get('X-AQOS-Event');
const timestamp = request.headers.get('X-AQOS-Timestamp');
const signature = request.headers.get('X-AQOS-Signature'); // hex
// 3. Recompute the signature:
const expected = crypto.createHmac('sha256', secret)
  .update(\`\${eventId}.\${timestamp}.\${body}\`)
  .digest('hex');
// 4. Compare in constant time and reject on mismatch:
const ok = timingSafeEqual(expected, signature);`}
          </pre>
          <p>
            Deduplicate on <code>X-AQOS-Delivery-Id</code> / the event id — deliveries are
            at-least-once. Retries use exponential backoff (30s doubling, capped at 1h, 6 attempts).
          </p>
        </CardContent>
      </Card>

      {/* ── Register form ── */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Plus className="h-5 w-5" aria-hidden="true" />
            Register endpoint
          </CardTitle>
        </CardHeader>
        <CardContent>
          <form className="space-y-4" onSubmit={registerEndpoint}>
            <div className="grid gap-2">
              <Label htmlFor="webhook-url">Endpoint URL (https only)</Label>
              <Input
                id="webhook-url"
                type="url"
                placeholder="https://example.com/hooks/acquisitionos"
                value={formUrl}
                onChange={(e) => setFormUrl(e.target.value)}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="webhook-description">Description (optional)</Label>
              <Input
                id="webhook-description"
                type="text"
                placeholder="CRM sync"
                value={formDescription}
                onChange={(e) => setFormDescription(e.target.value)}
              />
            </div>
            <fieldset className="grid gap-2">
              <legend className="text-sm font-medium">Events</legend>
              <div className="flex flex-wrap gap-3">
                {WEBHOOK_EVENTS.map((event) => (
                  <label key={event} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={formEvents.includes(event)}
                      onChange={() => toggleEvent(event)}
                      aria-label={`Subscribe to ${event}`}
                    />
                    {event}
                  </label>
                ))}
              </div>
            </fieldset>
            {formError && (
              <p className="text-sm text-red-600" role="alert">
                {formError}
              </p>
            )}
            <Button type="submit" disabled={submitting}>
              {submitting ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Plus className="mr-2 h-4 w-4" aria-hidden="true" />
              )}
              Register endpoint
            </Button>
          </form>
        </CardContent>
      </Card>

      {/* ── Endpoint list ── */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center justify-between text-base">
            <span className="flex items-center gap-2">
              <WebhookIcon className="h-5 w-5" aria-hidden="true" />
              Endpoints ({endpoints.length})
            </span>
            <Button type="button" variant="outline" size="sm" onClick={loadEndpoints} disabled={loading}>
              <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />
              Refresh
            </Button>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {loading && <p className="text-sm text-muted-foreground">Loading endpoints...</p>}
          {error && (
            <p className="text-sm text-red-600" role="alert">
              {error}
            </p>
          )}
          {actionError && (
            <p className="text-sm text-red-600" role="alert">
              {actionError}
            </p>
          )}
          {!loading && !error && endpoints.length === 0 && (
            <p className="text-sm text-muted-foreground">
              No webhook endpoints registered yet. Register one above to receive signed event
              deliveries.
            </p>
          )}
          {endpoints.map((endpoint) => (
            <div key={endpoint.id} className="rounded-md border p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <button
                    type="button"
                    className="flex items-center gap-1 text-left font-medium hover:underline"
                    onClick={() => toggleEndpoint(endpoint.id)}
                    aria-expanded={expandedId === endpoint.id}
                  >
                    {expandedId === endpoint.id ? (
                      <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                    <span className="break-all">{endpoint.url}</span>
                  </button>
                  {endpoint.description && (
                    <p className="mt-1 text-xs text-muted-foreground">{endpoint.description}</p>
                  )}
                  <div className="mt-2 flex flex-wrap gap-1">
                    {endpoint.events.map((event) => (
                      <Badge key={event} variant="outline">
                        {event}
                      </Badge>
                    ))}
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground">
                    Status:{' '}
                    {endpoint.status === 'active' ? (
                      <Badge className="bg-green-100 text-green-800">active</Badge>
                    ) : (
                      <Badge className="bg-amber-100 text-amber-800">paused</Badge>
                    )}
                    {endpoint.pausedReason ? ` — ${endpoint.pausedReason}` : ''} · consecutive
                    failures: {endpoint.consecutiveFailures} · last success:{' '}
                    {formatDate(endpoint.lastSuccessAt)} · last failure:{' '}
                    {formatDate(endpoint.lastFailureAt)}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => rotateSecret(endpoint.id)}
                    disabled={busy === `rotate:${endpoint.id}`}
                    title="Rotate the signing secret (old secret stops working)"
                  >
                    <KeyRound className="mr-1 h-4 w-4" aria-hidden="true" />
                    Rotate secret
                  </Button>
                  {endpoint.status === 'active' ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setStatus(endpoint.id, 'paused')}
                      disabled={busy === `status:${endpoint.id}`}
                    >
                      <PauseCircle className="mr-1 h-4 w-4" aria-hidden="true" />
                      Pause
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setStatus(endpoint.id, 'active')}
                      disabled={busy === `status:${endpoint.id}`}
                    >
                      <PlayCircle className="mr-1 h-4 w-4" aria-hidden="true" />
                      Resume
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    onClick={() => deleteEndpoint(endpoint.id)}
                    disabled={busy === `delete:${endpoint.id}`}
                  >
                    <Trash2 className="mr-1 h-4 w-4" aria-hidden="true" />
                    Delete
                  </Button>
                </div>
              </div>

              {/* Delivery log (expanded) */}
              {expandedId === endpoint.id && (
                <div className="mt-4 border-t pt-4">
                  <div className="mb-2 flex items-center justify-between">
                    <h4 className="text-sm font-medium">Delivery log</h4>
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => replay(endpoint.id, { allDead: true })}
                        disabled={busy === `replay:${endpoint.id}:all`}
                        title="Reset every dead delivery to pending and process it now"
                      >
                        <RotateCcw className="mr-1 h-4 w-4" aria-hidden="true" />
                        Replay dead
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => loadDeliveries(endpoint.id)}
                        disabled={deliveriesLoading}
                      >
                        <RefreshCw className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                  {deliveriesLoading && (
                    <p className="text-sm text-muted-foreground">Loading delivery log...</p>
                  )}
                  {deliveriesError && (
                    <p className="text-sm text-red-600" role="alert">
                      {deliveriesError}
                    </p>
                  )}
                  {!deliveriesLoading && !deliveriesError && deliveries.length === 0 && (
                    <p className="text-sm text-muted-foreground">
                      No deliveries yet. Deliveries appear here when a subscribed event fires.
                    </p>
                  )}
                  {deliveries.length > 0 && (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b text-muted-foreground">
                            <th className="py-2 pr-3">Event</th>
                            <th className="py-2 pr-3">Status</th>
                            <th className="py-2 pr-3">Attempts</th>
                            <th className="py-2 pr-3">Next attempt</th>
                            <th className="py-2 pr-3">Last error</th>
                            <th className="py-2 pr-3">Replay</th>
                          </tr>
                        </thead>
                        <tbody>
                          {deliveries.map((delivery) => (
                            <tr key={delivery.id} className="border-b last:border-0">
                              <td className="py-2 pr-3">
                                <span className="font-mono">{delivery.eventId}</span>
                              </td>
                              <td className="py-2 pr-3">{statusBadge(delivery.status)}</td>
                              <td className="py-2 pr-3">{delivery.attempts}</td>
                              <td className="py-2 pr-3">{formatDate(delivery.nextAttemptAt)}</td>
                              <td className="max-w-[16rem] truncate py-2 pr-3" title={delivery.lastError ?? ''}>
                                {delivery.lastError ?? '—'}
                              </td>
                              <td className="py-2 pr-3">
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  onClick={() => replay(endpoint.id, { deliveryId: delivery.id })}
                                  disabled={
                                    busy === `replay:${endpoint.id}:${delivery.id}` ||
                                    delivery.status === 'delivered'
                                  }
                                  title={
                                    delivery.status === 'delivered'
                                      ? 'Delivered deliveries cannot be replayed'
                                      : 'Reset this delivery to pending and process it now'
                                  }
                                >
                                  <RotateCcw className="h-4 w-4" aria-hidden="true" />
                                </Button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}

export default WebhooksTab;
