'use client';

// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Get Started (Onboarding & Education) Tab (NEW-09)
//
// Consumes ONLY the existing onboarding APIs:
//   • GET  /api/onboarding/guide      — 12-step guide, artifact-backed
//     completion (a step only SHOWS complete when the real artifact
//     exists; marking is an engagement signal, never a completion)
//   • POST /api/onboarding/guide      — mark a step done
//   • GET  /api/onboarding/education  — article list + detail (?id=);
//     the detail read fires view telemetry server-side
//   • GET  /api/onboarding/adoption   — workspace adoption summary
//   • POST /api/onboarding/feedback   — onboarding feedback
//
// UX states are honest by contract: loading skeletons, errors with
// retry, honest empty states and blocked states — never fake success.
// ═══════════════════════════════════════════════════════════════════

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { CheckCircle2, Circle, PlayCircle, AlertTriangle } from 'lucide-react';

// ── API response shapes (mirror the server contracts) ──────────────

interface GuideStepProgress {
  id: string;
  title: string;
  description: string;
  completed: boolean;
  evidenceHint: string;
}

interface GuideStepGuidance {
  stepId: string;
  title: string;
  actionHint: string;
  state: 'available' | 'blocked';
  blockedReason?: string;
  requiredPlan?: string;
  whatToDo: string[];
}

interface GuideResponse {
  progress: {
    steps: GuideStepProgress[];
    completedCount: number;
    totalSteps: number;
    completionRate: number;
  };
  plan: string;
  planSource: string;
  nextStep: GuideStepGuidance | null;
  blockedSteps: GuideStepGuidance[];
  support: { supportTicketsUrl: string; knowledgeBaseUrl: string; feedbackUrl: string };
}

interface GuideMarkResponse {
  success: boolean;
  stepId: string;
  stepCompleted: boolean;
  eventRecorded: boolean;
  eventDeduplicated: boolean;
  progress: GuideResponse['progress'];
  nextStep: GuideStepGuidance | null;
  error?: string;
}

interface ArticleSummary {
  id: string;
  title: string;
  category: string;
  summary: string;
  topics: string[];
}

interface ArticleDetail {
  id: string;
  title: string;
  category: string;
  summary: string;
  body: string;
  topics: string[];
}

interface AdoptionSummary {
  windowDays: number;
  onboarding: { stepsDone: number; totalSteps: number; completionRate: number; note: string };
  activeUsers: { count: number; windowDays: number; note: string };
  eventsByType: Record<string, number>;
  totalEventsLast30d: number;
  note?: string;
}

// ── Small shared pieces ────────────────────────────────────────────

function SectionError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-400">
      <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{message}</span>
      <Button size="sm" variant="outline" className="ml-auto" onClick={onRetry} aria-label="Retry loading">
        Retry
      </Button>
    </div>
  );
}

function TabSkeleton() {
  return (
    <div className="space-y-3" aria-hidden="true">
      <Skeleton className="h-5 w-48" />
      <Skeleton className="h-4 w-full max-w-md" />
      <div className="space-y-2 pt-2">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-12 w-full" />
        ))}
      </div>
    </div>
  );
}

// ── The tab ────────────────────────────────────────────────────────

export default function OnboardingTab() {
  // Guide
  const [guide, setGuide] = useState<GuideResponse | null>(null);
  const [guideLoading, setGuideLoading] = useState(true);
  const [guideError, setGuideError] = useState<string | null>(null);
  const [markingStepId, setMarkingStepId] = useState<string | null>(null);
  const [markNote, setMarkNote] = useState<string | null>(null);

  // Adoption measurement
  const [adoption, setAdoption] = useState<AdoptionSummary | null>(null);
  const [adoptionLoading, setAdoptionLoading] = useState(true);
  const [adoptionError, setAdoptionError] = useState<string | null>(null);

  // Education
  const [articles, setArticles] = useState<ArticleSummary[]>([]);
  const [articlesLoading, setArticlesLoading] = useState(true);
  const [articlesError, setArticlesError] = useState<string | null>(null);
  const [openArticle, setOpenArticle] = useState<ArticleDetail | null>(null);
  const [articleLoading, setArticleLoading] = useState(false);
  const [articleError, setArticleError] = useState<string | null>(null);

  // Feedback
  const [feedback, setFeedback] = useState({ topic: '', message: '', rating: '' });
  const [feedbackBusy, setFeedbackBusy] = useState(false);
  const [feedbackResult, setFeedbackResult] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);

  const loadGuide = useCallback(async () => {
    setGuideLoading(true);
    setGuideError(null);
    try {
      const res = await fetch('/api/onboarding/guide');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load the onboarding guide.');
      setGuide(data as GuideResponse);
    } catch (e) {
      setGuideError(e instanceof Error ? e.message : 'Failed to load the onboarding guide.');
    } finally {
      setGuideLoading(false);
    }
  }, []);

  const loadAdoption = useCallback(async () => {
    setAdoptionLoading(true);
    setAdoptionError(null);
    try {
      const res = await fetch('/api/onboarding/adoption');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load adoption measurement.');
      setAdoption(data as AdoptionSummary);
    } catch (e) {
      setAdoptionError(e instanceof Error ? e.message : 'Failed to load adoption measurement.');
    } finally {
      setAdoptionLoading(false);
    }
  }, []);

  const loadArticles = useCallback(async () => {
    setArticlesLoading(true);
    setArticlesError(null);
    try {
      const res = await fetch('/api/onboarding/education');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load education articles.');
      setArticles((data.articles ?? []) as ArticleSummary[]);
    } catch (e) {
      setArticlesError(e instanceof Error ? e.message : 'Failed to load education articles.');
    } finally {
      setArticlesLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadGuide();
    void loadAdoption();
    void loadArticles();
  }, [loadGuide, loadAdoption, loadArticles]);

  /** Mark a step done — engagement signal only; completion needs the artifact. */
  const markStepDone = async (stepId: string) => {
    setMarkingStepId(stepId);
    setMarkNote(null);
    try {
      const res = await fetch('/api/onboarding/guide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stepId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to record the step.');
      const mark = data as GuideMarkResponse;
      setGuide((prev) =>
        prev
          ? { ...prev, progress: mark.progress, nextStep: mark.nextStep }
          : prev
      );
      // Honest response: marking alone never completes a step.
      setMarkNote(
        mark.stepCompleted
          ? `Step completed — the underlying artifact exists, so the guide shows it as done.`
          : `Marked as your signal — this step shows complete only when the real artifact exists in the product.`
      );
    } catch (e) {
      setMarkNote(e instanceof Error ? e.message : 'Failed to record the step.');
    } finally {
      setMarkingStepId(null);
    }
  };

  /** Open an article — the detail fetch fires view telemetry server-side. */
  const openArticleById = async (articleId: string) => {
    setArticleLoading(true);
    setArticleError(null);
    try {
      const res = await fetch(`/api/onboarding/education?id=${encodeURIComponent(articleId)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to open the article.');
      setOpenArticle((data.article ?? null) as ArticleDetail | null);
    } catch (e) {
      setArticleError(e instanceof Error ? e.message : 'Failed to open the article.');
    } finally {
      setArticleLoading(false);
    }
  };

  const submitFeedback = async () => {
    setFeedbackBusy(true);
    setFeedbackResult(null);
    setFeedbackError(null);
    try {
      const ratingValue = feedback.rating ? Number(feedback.rating) : undefined;
      const res = await fetch('/api/onboarding/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: feedback.topic,
          message: feedback.message,
          ...(ratingValue ? { rating: ratingValue } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        // 503 = the durable FeedbackReport could not be created — the
        // honest degraded answer is surfaced, never faked success.
        throw new Error(
          data.note || data.error || 'Feedback could not be submitted.'
        );
      }
      setFeedbackResult(
        `Thanks — feedback received (ticket ${data.ticketNumber}). The numeric rating is stored in the adoption event metadata because the feedback table has no rating column.`
      );
      setFeedback({ topic: '', message: '', rating: '' });
    } catch (e) {
      setFeedbackError(e instanceof Error ? e.message : 'Feedback could not be submitted.');
    } finally {
      setFeedbackBusy(false);
    }
  };

  const steps = guide?.progress.steps ?? [];
  const currentStepId = guide?.nextStep?.stepId ?? null;
  const blockedFor = (stepId: string) =>
    guide?.blockedSteps.find((b) => b.stepId === stepId) ?? null;

  return (
    <div className="space-y-4">
      {/* ═══ 1. Adoption measurement ═══ */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Adoption measurement</CardTitle>
          <p className="text-xs text-muted-foreground">
            Observed values from workspace adoption events — honest zeros, never estimates.
          </p>
        </CardHeader>
        <CardContent>
          {adoptionError ? (
            <SectionError message={adoptionError} onRetry={() => void loadAdoption()} />
          ) : adoptionLoading ? (
            <TabSkeleton />
          ) : adoption ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-4">
                <div>
                  <p className="text-2xl font-semibold">
                    {Math.round(adoption.onboarding.completionRate * 100)}%
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Marked-step completion — {adoption.onboarding.stepsDone} of{' '}
                    {adoption.onboarding.totalSteps} guided steps
                  </p>
                </div>
                <div>
                  <p className="text-2xl font-semibold">{adoption.activeUsers.count}</p>
                  <p className="text-xs text-muted-foreground">
                    Active members (any event, last {adoption.activeUsers.windowDays} days)
                  </p>
                </div>
                <div>
                  <p className="text-2xl font-semibold">{adoption.totalEventsLast30d}</p>
                  <p className="text-xs text-muted-foreground">Events in the last {adoption.windowDays} days</p>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">{adoption.onboarding.note}</p>
              {adoption.note && <p className="text-xs text-muted-foreground">{adoption.note}</p>}
              {Object.keys(adoption.eventsByType).length > 0 && (
                <div className="flex flex-wrap gap-1" aria-label="Adoption event counts by type">
                  {Object.entries(adoption.eventsByType)
                    .sort((a, b) => b[1] - a[1])
                    .map(([type, count]) => (
                      <Badge key={type} variant="outline" className="text-xs">
                        {type.replace(/_/g, ' ')}: {count}
                      </Badge>
                    ))}
                </div>
              )}
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* ═══ 2. The 12-step guide ═══ */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Your first workflow — the 12-step guide</CardTitle>
          <p className="text-xs text-muted-foreground">
            Steps complete when the real artifact exists in the product — a step is never
            ticked just because it was clicked.
          </p>
        </CardHeader>
        <CardContent className="space-y-3">
          {guideError ? (
            <SectionError message={guideError} onRetry={() => void loadGuide()} />
          ) : guideLoading ? (
            <TabSkeleton />
          ) : guide ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">
                  {guide.progress.completedCount}/{guide.progress.totalSteps} steps done
                </Badge>
                <Badge variant="outline">{guide.plan} plan</Badge>
                {guide.progress.completedCount === guide.progress.totalSteps && (
                  <Badge className="bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                    First workflow complete
                  </Badge>
                )}
              </div>
              <div
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
                role="progressbar"
                aria-valuenow={guide.progress.completedCount}
                aria-valuemin={0}
                aria-valuemax={guide.progress.totalSteps}
                aria-label="Onboarding progress"
              >
                <div
                  className="h-full bg-primary transition-all"
                  style={{ width: `${Math.round(guide.progress.completionRate * 100)}%` }}
                />
              </div>

              {/* Honest blocked state for the next step */}
              {guide.nextStep && guide.nextStep.state === 'blocked' && (
                <div
                  role="alert"
                  className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-400"
                >
                  <p className="font-medium">
                    Blocked: {guide.nextStep.title}
                    {guide.nextStep.requiredPlan ? ` — requires the ${guide.nextStep.requiredPlan} plan` : ''}
                  </p>
                  <p className="mt-1">{guide.nextStep.blockedReason}</p>
                  <ul className="mt-2 list-disc pl-5">
                    {guide.nextStep.whatToDo.map((todo) => (
                      <li key={todo}>{todo}</li>
                    ))}
                  </ul>
                </div>
              )}

              {markNote && (
                <p role="status" className="text-sm text-muted-foreground">
                  {markNote}
                </p>
              )}

              <ol className="space-y-2" aria-label="Guided onboarding steps">
                {steps.map((step) => {
                  const blocked = blockedFor(step.id);
                  const isCurrent = currentStepId === step.id;
                  const stateLabel = step.completed ? 'done' : isCurrent ? 'current' : 'pending';
                  return (
                    <li
                      key={step.id}
                      className={`rounded-md border p-3 ${
                        isCurrent && !step.completed
                          ? 'border-primary/40 bg-primary/5'
                          : 'border-border'
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        {step.completed ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                        ) : isCurrent ? (
                          <PlayCircle className="h-4 w-4 text-primary" aria-hidden="true" />
                        ) : (
                          <Circle className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                        )}
                        <span className="text-sm font-medium">
                          {step.completed ? null : (
                            <span className="mr-1 text-muted-foreground">
                              {steps.indexOf(step) + 1}.
                            </span>
                          )}
                          {step.title}
                        </span>
                        <Badge variant="outline" className="text-xs">
                          {stateLabel}
                        </Badge>
                        {isCurrent && !step.completed && blocked?.state === 'blocked' ? null : (
                          isCurrent && !step.completed ? (
                            <Button
                              size="sm"
                              variant="outline"
                              className="ml-auto"
                              disabled={markingStepId === step.id}
                              onClick={() => void markStepDone(step.id)}
                              aria-label={`Mark step "${step.title}" as done`}
                            >
                              {markingStepId === step.id ? 'Recording…' : 'Mark as done'}
                            </Button>
                          ) : null
                        )}
                      </div>
                      <p className="mt-1 text-sm text-muted-foreground">{step.description}</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Completed when: {step.evidenceHint}
                      </p>
                      {isCurrent && guide.nextStep && (
                        <p className="mt-1 text-xs text-primary">
                          Next action: {guide.nextStep.actionHint}
                        </p>
                      )}
                      {blocked && (
                        <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
                          Blocked — {blocked.blockedReason}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ol>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              No onboarding guide available yet. Try again in a moment.
            </p>
          )}
        </CardContent>
      </Card>

      {/* ═══ 3. Education articles ═══ */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Learn how it works</CardTitle>
          <p className="text-xs text-muted-foreground">
            Opening an article records an anonymous read event — it tells us which content is
            actually useful. Nothing else is tracked.
          </p>
        </CardHeader>
        <CardContent className="space-y-3">
          {articlesError ? (
            <SectionError message={articlesError} onRetry={() => void loadArticles()} />
          ) : articlesLoading ? (
            <TabSkeleton />
          ) : articles.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No education articles available right now.
            </p>
          ) : (
            <ul className="space-y-2" aria-label="Education articles">
              {articles.map((article) => (
                <li key={article.id} className="rounded-md border border-border p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline" className="text-xs">
                      {article.category}
                    </Badge>
                    <span className="text-sm font-medium">{article.title}</span>
                    <Button
                      size="sm"
                      variant="outline"
                      className="ml-auto"
                      disabled={articleLoading}
                      onClick={() => void openArticleById(article.id)}
                      aria-label={`Open article "${article.title}"`}
                    >
                      {openArticle?.id === article.id && articleLoading ? 'Opening…' : 'Read'}
                    </Button>
                  </div>
                  <p className="mt-1 text-sm text-muted-foreground">{article.summary}</p>
                </li>
              ))}
            </ul>
          )}

          {articleError && <SectionError message={articleError} onRetry={() => void (openArticle ? openArticleById(openArticle.id) : loadArticles())} />}

          {openArticle && !articleLoading && (
            <div className="rounded-md border border-border bg-muted/30 p-4">
              <h3 className="text-sm font-semibold">{openArticle.title}</h3>
              <div className="mt-2 space-y-3">
                {openArticle.body.split(/\n\n+/).map((paragraph, i) => (
                  <p key={i} className="text-sm text-foreground/90">
                    {paragraph}
                  </p>
                ))}
              </div>
              <Button
                size="sm"
                variant="ghost"
                className="mt-3"
                onClick={() => setOpenArticle(null)}
                aria-label="Close article"
              >
                Close
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* ═══ 4. Feature boundaries (honest, static) ═══ */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">What this product is — and is not</CardTitle>
          <p className="text-xs text-muted-foreground">
            The honest boundaries of the beta, stated up front.
          </p>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <div>
            <h3 className="font-medium">Private beta access</h3>
            <p className="text-muted-foreground">
              AcquisitionOS is in a private beta: access is limited, some provider
              integrations are not yet available (mailbox warmup, social publishing,
              WhatsApp automation), and no deliverability guarantees are made.
            </p>
          </div>
          <div>
            <h3 className="font-medium">The 12-stage workflow</h3>
            <p className="text-muted-foreground">
              AcquisitionOS walks a research-led path from connecting an account to a tracked
              deal: connect, discover, research, gaps, opportunity, score, draft, review,
              send, reply, meet, pipeline. Each stage completes only when its real artifact
              exists — a lead, an analysis, an approved draft, a meeting, a deal.
            </p>
          </div>
          <div>
            <h3 className="font-medium">Public-data grounding</h3>
            <p className="text-muted-foreground">
              Lead research uses public web data only — business websites, listings and
              visible review presence. Findings distinguish cited evidence from inference, and
              a lead with no public footprint gets an honest &quot;insufficient public
              data&quot;, not a fabricated profile.
            </p>
          </div>
          <div>
            <h3 className="font-medium">What the AI does vs. what you control</h3>
            <p className="text-muted-foreground">
              The AI researches, scores and drafts. Humans approve and send — nothing is
              ever sent without your explicit review, and every send is tied to your user in
              an auditable log.
            </p>
          </div>
          <div>
            <h3 className="font-medium">Normal Workflow vs. Autopilot</h3>
            <p className="text-muted-foreground">
              The Normal Workflow runs stage by stage with you at every approval gate.
              Autopilot (a plan feature) keeps the same gates — it prepares and batches work
              for your approval instead of asking at each step. The human gate is never
              removed.
            </p>
          </div>
          <div>
            <h3 className="font-medium">Channel limits</h3>
            <p className="text-muted-foreground">
              Email and WhatsApp send through your connected accounts under provider rules,
              with human-approved content. LinkedIn and Instagram are draft-only by design —
              you copy the approved draft and post it yourself; nothing is ever published
              automatically.
            </p>
          </div>
        </CardContent>
      </Card>

      {/* ═══ 5. Feedback ═══ */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Tell us how onboarding is going</CardTitle>
          <p className="text-xs text-muted-foreground">
            Goes to the team as a real feedback record with a ticket number.
          </p>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <Input
              aria-label="Feedback topic"
              placeholder="Topic (e.g. research report was confusing)"
              maxLength={100}
              value={feedback.topic}
              onChange={(e) => setFeedback((f) => ({ ...f, topic: e.target.value }))}
            />
            <select
              aria-label="Optional rating from 1 to 5"
              className="h-9 rounded-md border bg-background px-2 text-sm"
              value={feedback.rating}
              onChange={(e) => setFeedback((f) => ({ ...f, rating: e.target.value }))}
            >
              <option value="">Rating (optional)</option>
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n} / 5
                </option>
              ))}
            </select>
          </div>
          <Textarea
            aria-label="Feedback message"
            placeholder="What worked, what did not…"
            maxLength={5000}
            rows={3}
            value={feedback.message}
            onChange={(e) => setFeedback((f) => ({ ...f, message: e.target.value }))}
          />
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              disabled={feedbackBusy || !feedback.topic.trim() || !feedback.message.trim()}
              onClick={() => void submitFeedback()}
              aria-label="Submit onboarding feedback"
            >
              {feedbackBusy ? 'Sending…' : 'Send feedback'}
            </Button>
            {feedbackResult && (
              <p role="status" className="text-xs text-muted-foreground">
                {feedbackResult}
              </p>
            )}
            {feedbackError && <p role="alert" className="text-xs text-red-500">{feedbackError}</p>}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
