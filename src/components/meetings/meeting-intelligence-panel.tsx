'use client';

// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Meeting Intelligence Panel (NEW-04, issue #210)
//
// Structured, evidence-backed view of a meeting's intelligence: facts
// by category (each with the note segment it was extracted from),
// candidate next actions with follow-up task creation, and the
// proposed pipeline stage with explicit CONFIRM / REJECT actions.
//
// HONEST SCOPE: call recording and transcription are NOT available —
// they are separately gated and disabled by design. This panel only
// reflects post-meeting notes and human edits.
// ═══════════════════════════════════════════════════════════════════

import { useState, useEffect, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Loader2, CheckCircle2, XCircle, Quote, ListTodo, Sparkles, Info, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';

/* ===== Types (mirror the API response) ===== */

interface EvidencedFact {
  text: string;
  evidence: string;
}

interface StoredNextAction {
  text: string;
  dueAt: string | null;
  assignee: string | null;
  evidence: string;
}

interface Intelligence {
  id: string;
  meetingId: string;
  facts: {
    outcomes: EvidencedFact[];
    objections: EvidencedFact[];
    buyingSignals: EvidencedFact[];
    requirements: EvidencedFact[];
    painPoints: EvidencedFact[];
  };
  nextActions: StoredNextAction[];
  proposedStage: string | null;
  stageReasoning: string | null;
  confidence: string;
  pipelineStatus: string;
  confirmedBy: string | null;
  confirmedAt: string | null;
  source: string;
  createdAt: string;
  updatedAt: string;
}

interface FollowUpTask {
  id: string;
  title: string;
  status: string;
  priority: string;
  dueAt: string | null;
  meetingId: string | null;
  leadId: string | null;
  createdAt: string;
}

interface Bundle {
  meeting: {
    id: string;
    title: string;
    status: string;
    leadId: string | null;
    hasNotes: boolean;
  };
  intelligence: Intelligence | null;
  followUpTasks: FollowUpTask[];
}

const FACT_CATEGORY_META: Array<{
  key: keyof Intelligence['facts'];
  label: string;
  className: string;
}> = [
  { key: 'outcomes', label: 'Outcomes', className: 'bg-teal-500/10 text-teal-600 border-teal-500/20' },
  { key: 'objections', label: 'Objections', className: 'bg-red-500/10 text-red-600 border-red-500/20' },
  { key: 'buyingSignals', label: 'Buying Signals', className: 'bg-emerald-500/10 text-emerald-600 border-emerald-500/20' },
  { key: 'requirements', label: 'Requirements', className: 'bg-blue-500/10 text-blue-600 border-blue-500/20' },
  { key: 'painPoints', label: 'Pain Points', className: 'bg-amber-500/10 text-amber-600 border-amber-500/20' },
];

const PRIORITY_CLASS: Record<string, string> = {
  low: 'bg-muted/40 text-muted-foreground border-border/30',
  medium: 'bg-blue-500/10 text-blue-600 border-blue-500/20',
  high: 'bg-amber-500/10 text-amber-600 border-amber-500/20',
  urgent: 'bg-red-500/10 text-red-600 border-red-500/20',
};

export default function MeetingIntelligencePanel({ meetingId }: { meetingId: string }) {
  const [bundle, setBundle] = useState<Bundle | null>(null);
  const [loading, setLoading] = useState(true);
  const [extracting, setExtracting] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/meetings/${meetingId}/intelligence`, { cache: 'no-store' });
      if (res.status === 404) {
        setBundle(null);
        return;
      }
      if (!res.ok) {
        throw new Error('Failed to load meeting intelligence');
      }
      setBundle((await res.json()) as Bundle);
    } catch {
      toast.error('Failed to load meeting intelligence');
    } finally {
      setLoading(false);
    }
  }, [meetingId]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  const handleExtract = async () => {
    setExtracting(true);
    try {
      const res = await fetch(`/api/meetings/${meetingId}/intelligence/extract`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'notes' }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to extract intelligence from notes');
        return;
      }
      toast.success('Meeting intelligence extracted from notes');
      await load();
    } catch {
      toast.error('Failed to extract intelligence from notes');
    } finally {
      setExtracting(false);
    }
  };

  const handlePipelineUpdate = async (action: 'confirm' | 'reject') => {
    setActionBusy(`pipeline-${action}`);
    try {
      const res = await fetch(`/api/meetings/${meetingId}/intelligence/pipeline-update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to update pipeline proposal');
        return;
      }
      toast.success(action === 'confirm' ? 'Pipeline update confirmed' : 'Pipeline update rejected');
      await load();
    } catch {
      toast.error('Failed to update pipeline proposal');
    } finally {
      setActionBusy(null);
    }
  };

  const handleCreateTask = async (action: StoredNextAction) => {
    setActionBusy(`task-${action.text}`);
    try {
      const res = await fetch(`/api/meetings/${meetingId}/intelligence/follow-ups`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tasks: [{ title: action.text, dueAt: action.dueAt }],
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to create follow-up task');
        return;
      }
      toast.success('Follow-up task created');
      await load();
    } catch {
      toast.error('Failed to create follow-up task');
    } finally {
      setActionBusy(null);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-4">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const intelligence = bundle?.intelligence ?? null;
  const meeting = bundle?.meeting ?? null;

  return (
    <div className="rounded-xl border border-border/40 bg-muted/10 p-3 space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <Sparkles className="h-3.5 w-3.5 text-teal-600" />
          <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            Meeting Intelligence
          </h4>
        </div>
        <div className="flex items-center gap-1.5">
          {intelligence && (
            <>
              <Badge variant="outline" className="text-[9px] bg-muted/30">
                {intelligence.source === 'manual' ? 'Manual' : 'From notes'}
              </Badge>
              <Badge
                variant="outline"
                className={cn(
                  'text-[9px]',
                  intelligence.confidence === 'high'
                    ? 'bg-emerald-500/10 text-emerald-600 border-emerald-500/20'
                    : intelligence.confidence === 'low'
                      ? 'bg-muted/40 text-muted-foreground border-border/30'
                      : 'bg-amber-500/10 text-amber-600 border-amber-500/20'
                )}
              >
                {intelligence.confidence} confidence
              </Badge>
            </>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="h-6 w-6 p-0"
            onClick={() => void load()}
            title="Reload"
          >
            <RefreshCw className="h-3 w-3" />
          </Button>
        </div>
      </div>

      {/* Honest recording disclosure */}
      <div className="flex items-start gap-2 p-2.5 rounded-lg bg-muted/30 border border-border/30">
        <Info className="h-3.5 w-3.5 text-muted-foreground shrink-0 mt-0.5" />
        <p className="text-[10px] text-muted-foreground leading-relaxed">
          Call recording and transcription are not available in AcquisitionOS — recording and
          conversation intelligence are separately gated and currently disabled by design. Facts
          below come from post-meeting notes and human edits only.
        </p>
      </div>

      {/* No intelligence yet */}
      {!intelligence ? (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            {meeting?.hasNotes
              ? 'No structured intelligence yet for this meeting.'
              : 'This meeting has no notes yet — add post-meeting notes, then extract structured facts from them.'}
          </p>
          {meeting?.hasNotes && (
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-[10px] gap-1.5"
              onClick={handleExtract}
              disabled={extracting}
            >
              {extracting ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Sparkles className="h-3 w-3" />
              )}
              Extract from notes
            </Button>
          )}
        </div>
      ) : (
        <>
          {/* Facts by category */}
          <div className="space-y-3">
            {FACT_CATEGORY_META.map(({ key, label, className }) => {
              const items = intelligence.facts[key];
              if (!items || items.length === 0) return null;
              return (
                <div key={key}>
                  <div className="flex items-center gap-2 mb-1.5">
                    <Badge variant="outline" className={cn('text-[9px]', className)}>
                      {label}
                    </Badge>
                    <span className="text-[9px] text-muted-foreground/60">{items.length}</span>
                  </div>
                  <div className="space-y-1.5">
                    {items.map((fact, i) => (
                      <div
                        key={i}
                        className="p-2 rounded-lg bg-muted/20 border border-border/20 space-y-1"
                      >
                        <p className="text-xs leading-snug">{fact.text}</p>
                        {fact.evidence && (
                          <div className="flex items-start gap-1.5">
                            <Quote className="h-2.5 w-2.5 text-muted-foreground/50 shrink-0 mt-0.5" />
                            <p className="text-[9px] text-muted-foreground/70 italic leading-snug line-clamp-2">
                              {fact.evidence}
                            </p>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
            {FACT_CATEGORY_META.every(
              ({ key }) => !intelligence.facts[key] || intelligence.facts[key].length === 0
            ) && (
              <p className="text-[10px] text-muted-foreground">
                No structured facts were detected in the meeting notes.
              </p>
            )}
          </div>

          {/* Next actions */}
          <div>
            <div className="flex items-center gap-1.5 mb-1.5">
              <ListTodo className="h-3 w-3 text-muted-foreground" />
              <h5 className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">
                Next Actions
              </h5>
            </div>
            {intelligence.nextActions.length === 0 ? (
              <p className="text-[10px] text-muted-foreground">
                No next actions detected in the notes.
              </p>
            ) : (
              <div className="space-y-1.5">
                {intelligence.nextActions.map((action, i) => {
                  const existingTask = (bundle?.followUpTasks ?? []).some(
                    (task) => task.title.toLowerCase() === action.text.toLowerCase()
                  );
                  return (
                    <div
                      key={i}
                      className="flex items-start justify-between gap-2 p-2 rounded-lg bg-muted/20 border border-border/20"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-xs leading-snug">{action.text}</p>
                        <div className="flex items-center gap-2 flex-wrap">
                          {action.dueAt && (
                            <span className="text-[9px] text-muted-foreground/70">
                              Due {new Date(action.dueAt).toLocaleDateString()}
                            </span>
                          )}
                          {action.evidence && (
                            <span className="text-[9px] text-muted-foreground/50 italic line-clamp-1">
                              &quot;{action.evidence}&quot;
                            </span>
                          )}
                        </div>
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 text-[9px] px-2 shrink-0"
                        disabled={existingTask || actionBusy === `task-${action.text}`}
                        onClick={() => void handleCreateTask(action)}
                      >
                        {actionBusy === `task-${action.text}` ? (
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        ) : existingTask ? (
                          <CheckCircle2 className="h-2.5 w-2.5" />
                        ) : null}
                        {existingTask ? 'Task exists' : 'Create task'}
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Follow-up tasks created from this meeting */}
          {(bundle?.followUpTasks ?? []).length > 0 && (
            <div>
              <h5 className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider mb-1.5">
                Follow-Up Tasks ({bundle?.followUpTasks.length})
              </h5>
              <div className="space-y-1">
                {bundle?.followUpTasks.map((task) => (
                  <div
                    key={task.id}
                    className="flex items-center justify-between gap-2 p-1.5 rounded-lg bg-muted/10 border border-border/20"
                  >
                    <span className="text-[10px] truncate">{task.title}</span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Badge
                        variant="outline"
                        className={cn('text-[8px]', PRIORITY_CLASS[task.priority] ?? PRIORITY_CLASS.medium)}
                      >
                        {task.priority}
                      </Badge>
                      <Badge variant="outline" className="text-[8px] bg-muted/30">
                        {task.status}
                      </Badge>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Proposed pipeline stage */}
          <div>
            <h5 className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider mb-1.5">
              Proposed Pipeline Update
            </h5>
            {intelligence.proposedStage ? (
              <div className="p-2.5 rounded-lg bg-violet-500/5 border border-violet-500/20 space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <Badge
                      variant="outline"
                      className="text-[9px] bg-violet-500/10 text-violet-600 border-violet-500/20"
                    >
                      {intelligence.proposedStage}
                    </Badge>
                    <Badge
                      variant="outline"
                      className={cn(
                        'text-[8px]',
                        intelligence.pipelineStatus === 'pending'
                          ? 'bg-amber-500/10 text-amber-600 border-amber-500/20'
                          : intelligence.pipelineStatus === 'confirmed'
                            ? 'bg-emerald-500/10 text-emerald-600 border-emerald-500/20'
                            : 'bg-muted/40 text-muted-foreground border-border/30'
                      )}
                    >
                      {intelligence.pipelineStatus}
                    </Badge>
                  </div>
                  {intelligence.pipelineStatus === 'pending' && (
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="sm"
                        className="h-6 text-[9px] gap-1 bg-emerald-600 hover:bg-emerald-700"
                        disabled={actionBusy === 'pipeline-confirm'}
                        onClick={() => void handlePipelineUpdate('confirm')}
                      >
                        {actionBusy === 'pipeline-confirm' ? (
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        ) : (
                          <CheckCircle2 className="h-2.5 w-2.5" />
                        )}
                        Confirm
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 text-[9px] gap-1"
                        disabled={actionBusy === 'pipeline-reject'}
                        onClick={() => void handlePipelineUpdate('reject')}
                      >
                        {actionBusy === 'pipeline-reject' ? (
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        ) : (
                          <XCircle className="h-2.5 w-2.5" />
                        )}
                        Reject
                      </Button>
                    </div>
                  )}
                </div>
                {intelligence.stageReasoning && (
                  <p className="text-[9px] text-muted-foreground leading-relaxed">
                    {intelligence.stageReasoning}
                  </p>
                )}
                {intelligence.pipelineStatus === 'confirmed' && intelligence.confirmedAt && (
                  <p className="text-[9px] text-emerald-600">
                    Confirmed {new Date(intelligence.confirmedAt).toLocaleString()}
                  </p>
                )}
                {intelligence.pipelineStatus === 'rejected' && (
                  <p className="text-[9px] text-muted-foreground">
                    The proposal was rejected — the lead pipeline was not changed.
                  </p>
                )}
              </div>
            ) : (
              <p className="text-[10px] text-muted-foreground">
                No pipeline stage was proposed from this meeting&apos;s notes.
              </p>
            )}
          </div>

          {/* Re-extract */}
          {meeting?.hasNotes && (
            <div className="flex items-center justify-between gap-2">
              <p className="text-[9px] text-muted-foreground/70">
                Re-run the rules-based extraction to refresh facts from the latest notes.
              </p>
              <Button
                size="sm"
                variant="outline"
                className="h-6 text-[9px] gap-1 shrink-0"
                onClick={handleExtract}
                disabled={extracting}
              >
                {extracting ? (
                  <Loader2 className="h-2.5 w-2.5 animate-spin" />
                ) : (
                  <Sparkles className="h-2.5 w-2.5" />
                )}
                Re-extract
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
