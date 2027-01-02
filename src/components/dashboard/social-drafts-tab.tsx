'use client';

// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Social Drafts Tab (NEW-03)
//
// Draft-only by design: nothing here is ever posted automatically.
// This library offers the honest workflow: create →
// edit (revision history kept server-side) → submit for HUMAN approval
// → approve/reject → copy & hand off (you act on the platform
// manually). Publishing to your OWN connected accounts is a separate,
// explicitly-governed surface (Connections/External actions: real OAuth
// connection + separate owner approval) — never from this library.
// ═══════════════════════════════════════════════════════════════════

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Textarea } from '@/components/ui/textarea';

interface SocialDraft {
  id: string;
  platform: string;
  contentType: string;
  content: string;
  charCount: number;
  status: 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'handed_off';
  revision: number;
  reviewNote?: string | null;
  handoffNote?: string | null;
  updatedAt: string;
}

const PLATFORMS = [
  { id: 'linkedin', label: 'LinkedIn' },
  { id: 'instagram', label: 'Instagram' },
] as const;

const CONTENT_TYPES = [
  { id: 'connection_note', label: 'Connection note' },
  { id: 'direct_message', label: 'Direct message' },
  { id: 'follow_up', label: 'Follow-up' },
] as const;

const STATUS_STYLES: Record<SocialDraft['status'], string> = {
  draft: 'bg-muted text-muted-foreground',
  pending_approval: 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
  approved: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  rejected: 'bg-red-500/15 text-red-600 dark:text-red-400',
  handed_off: 'bg-blue-500/15 text-blue-600 dark:text-blue-400',
};

const STATUS_OPTIONS = [
  { id: 'draft', label: 'Draft' },
  { id: 'pending_approval', label: 'Pending approval' },
  { id: 'approved', label: 'Approved' },
  { id: 'rejected', label: 'Rejected' },
  { id: 'handed_off', label: 'Handed off' },
] as const;

interface QueueStats {
  total: number;
  byStatus: Array<{ platform: string; status: string; _count: { _all: number } }>;
}

function statusBadge(status: SocialDraft['status']) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[status]}`}>{status.replace('_', ' ')}</span>;
}

export default function SocialDraftsTab() {
  const [drafts, setDrafts] = useState<SocialDraft[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [platformFilter, setPlatformFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [queueStats, setQueueStats] = useState<QueueStats | null>(null);
  const [newDraft, setNewDraft] = useState({ platform: 'linkedin', contentType: 'connection_note', content: '' });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (platformFilter) params.set('platform', platformFilter);
      if (statusFilter) params.set('status', statusFilter);
      const qs = params.toString();
      const res = await fetch(`/api/social/drafts${qs ? `?${qs}` : ''}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load drafts.');
      setDrafts(data.drafts ?? []);
      setQueueStats((data.queueStats as QueueStats | undefined) ?? null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load drafts.');
    } finally {
      setLoading(false);
    }
  }, [platformFilter, statusFilter]);

  useEffect(() => { void load(); }, [load]);

  const limit = useMemo(() => {
    // Mirrors the server-side PLATFORM_LIMITS contract for the live counter.
    const table: Record<string, number> = {
      'linkedin/connection_note': 300,
      'linkedin/direct_message': 8000,
      'linkedin/follow_up': 8000,
      'instagram/connection_note': 500,
      'instagram/direct_message': 1000,
      'instagram/follow_up': 1000,
    };
    return table[`${newDraft.platform}/${newDraft.contentType}`] ?? 300;
  }, [newDraft.platform, newDraft.contentType]);

  const act = async (draftId: string, action: string, extra: Record<string, unknown> = {}) => {
    setBusy(true);
    try {
      const res = await fetch(`/api/social/drafts/${draftId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...extra }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Action failed.');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/social/drafts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newDraft),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to create draft.');
      setNewDraft((d) => ({ ...d, content: '' }));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create draft.');
    } finally {
      setBusy(false);
    }
  };

  const copy = async (content: string, draftId: string) => {
    try {
      await navigator.clipboard.writeText(content);
    } catch {
      setError('Clipboard unavailable — select and copy the text manually.');
      return;
    }
    await act(draftId, 'handoff', { note: 'copied to clipboard' });
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Social Draft Library</CardTitle>
          <p className="text-xs text-muted-foreground">
            Draft-only library: nothing here is ever posted automatically. Approve drafts here, then
            copy and send them yourself — or, for your OWN connected accounts, use the separately
            governed Connections/External-actions surface (real OAuth connection + explicit owner
            approval required there, never from this library).
          </p>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">New draft</span>
            <select
              aria-label="Platform"
              className="h-8 rounded-md border bg-background text-sm"
              value={newDraft.platform}
              onChange={(e) => setNewDraft((d) => ({ ...d, platform: e.target.value }))}
            >
              {PLATFORMS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
            <select
              aria-label="Content type"
              className="h-8 rounded-md border bg-background text-sm"
              value={newDraft.contentType}
              onChange={(e) => setNewDraft((d) => ({ ...d, contentType: e.target.value }))}
            >
              {CONTENT_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
            <Badge variant="outline" className="text-xs">
              {newDraft.content.length}/{limit}
            </Badge>
          </div>
          <Textarea
            aria-label="Draft content"
            placeholder="Write the outreach draft…"
            value={newDraft.content}
            maxLength={limit}
            onChange={(e) => setNewDraft((d) => ({ ...d, content: e.target.value }))}
            rows={3}
          />
          <div className="flex items-center gap-2">
            <Button size="sm" disabled={busy || !newDraft.content.trim()} onClick={() => void create()}>
              Save draft
            </Button>
            <div className="ml-auto flex items-center gap-2">
              <span className="text-xs text-muted-foreground">Queue</span>
              <select
                aria-label="Filter by status"
                className="h-8 rounded-md border bg-background text-sm"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
              >
                <option value="">All statuses</option>
                {STATUS_OPTIONS.map((s) => (
                  <option key={s.id} value={s.id}>{s.label}</option>
                ))}
              </select>
              <select
                aria-label="Filter by platform"
                className="h-8 rounded-md border bg-background text-sm"
                value={platformFilter}
                onChange={(e) => setPlatformFilter(e.target.value)}
              >
                <option value="">All platforms</option>
                {PLATFORMS.map((p) => (
                  <option key={p.id} value={p.id}>{p.label}</option>
                ))}
              </select>
            </div>
          </div>
          {queueStats && (
            <p className="text-xs text-muted-foreground" aria-label="Draft queue summary">
              {queueStats.total} draft{queueStats.total === 1 ? '' : 's'} in the library
              {queueStats.byStatus.length > 0 && (
                <>
                  {' —'}
                  {Object.entries(
                    queueStats.byStatus.reduce<Record<string, number>>((acc, row) => {
                      acc[row.status] = (acc[row.status] ?? 0) + row._count._all;
                      return acc;
                    }, {})
                  )
                    .map(([status, count]) => `${count} ${status.replace(/_/g, ' ')}`)
                    .join(' · ')}
                </>
              )}
            </p>
          )}
        </CardContent>
      </Card>

      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      {loading ? (
        <p className="text-sm text-muted-foreground">Loading drafts…</p>
      ) : drafts.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No social drafts yet. Create one above — it will stay a draft until a human approves it.
        </p>
      ) : (
        <ul className="space-y-3">
          {drafts.map((d) => (
            <li key={d.id}>
              <Card>
                <CardContent className="space-y-2 pt-4">
                  <div className="flex flex-wrap items-center gap-2">
                    {statusBadge(d.status)}
                    <span className="text-sm font-medium">
                      {d.platform === 'linkedin' ? 'LinkedIn' : 'Instagram'} · {d.contentType.replace('_', ' ')}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      rev {d.revision} · {d.charCount} chars
                    </span>
                    <div className="ml-auto flex flex-wrap gap-1">
                      {(d.status === 'draft' || d.status === 'rejected' || d.status === 'pending_approval') && (
                        <Button size="sm" variant="outline" disabled={busy}
                          onClick={() => {
                            const content = window.prompt('Edit draft content', d.content);
                            if (content !== null) void act(d.id, 'update', { content });
                          }}>
                          Edit
                        </Button>
                      )}
                      {(d.status === 'draft' || d.status === 'rejected') && (
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(d.id, 'submit')}>
                          Submit for approval
                        </Button>
                      )}
                      {d.status === 'pending_approval' && (
                        <>
                          <Button size="sm" disabled={busy} onClick={() => void act(d.id, 'review', { approved: true })}>
                            Approve
                          </Button>
                          <Button size="sm" variant="outline" disabled={busy}
                            onClick={() => {
                              const note = window.prompt('Rejection note (optional)', '') ?? undefined;
                              void act(d.id, 'review', { approved: false, note });
                            }}>
                            Reject
                          </Button>
                        </>
                      )}
                      {d.status === 'approved' && (
                        <Button size="sm" disabled={busy} onClick={() => void copy(d.content, d.id)}>
                          Copy & mark handed off
                        </Button>
                      )}
                    </div>
                  </div>
                  <p className="whitespace-pre-wrap text-sm">{d.content}</p>
                  {d.reviewNote && (
                    <p className="text-xs text-muted-foreground">Review note: {d.reviewNote}</p>
                  )}
                  {d.handoffNote && (
                    <p className="text-xs text-muted-foreground">Handoff: {d.handoffNote}</p>
                  )}
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
