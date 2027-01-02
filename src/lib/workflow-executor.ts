// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Workflow Executor
// Heavy module: execution engine, action executor, execution control
// Only imported by routes that need to execute/control workflows
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { executeAICompletion } from '@/lib/ai/ai-provider';
import { recordSystemEvent } from '@/lib/system-event-service';
import { resolveLeadForExecution } from '@/lib/lead-resolution';
import { executeAction } from '@/lib/workflow-actions';
import { publishWorkflowEvent } from '@/lib/realtime-engine';
import { createNotificationOnce } from '@/lib/notification-service';
import { classifyStepError, computeBackoffDelayMs } from '@/lib/workflow-retry';
import { refundNeverStartedWorkflowExecutionFee } from '@/lib/workflow-credits';
import { reserveDailyOutreachSend, DAILY_OUTREACH_LIMIT_EXCEEDED } from '@/lib/daily-outreach-quota';
import { toCanonicalStage } from '@/lib/lead-stage-vocabulary';
import {
  validateWebhookUrl,
  describeWebhookFetchError,
  webhookTimeoutMs,
  methodAllowsBody,
  isValidWebhookMethod,
} from '@/lib/workflow-webhook';
import {
  type WorkflowNode,
  type WorkflowEdge,
  generateIdempotencyKey,
  generateWebhookPath,
  auditLog,
  syncSteps,
  getWorkflow,
} from '@/lib/workflow-utils';

/**
 * Single reliable lead resolution for executor steps: every lead access is
 * OWNER-SCOPED (same rule as the main engine + AI pipeline). A workflow step
 * may only operate on a lead that belongs to the user who started the run.
 */
async function requireOwnedLead(userId: string | undefined, leadId: string) {
  if (!userId) throw new Error('Lead not found');
  const resolution = await resolveLeadForExecution(userId, leadId);
  if (!resolution.ok) throw new Error('Lead not found');
  return resolution.lead;
}

// ── Execution Engine ──────────────────────────────────────────────

/** Queue a workflow for execution */
export async function executeWorkflow(
  workflowId: string,
  userId: string,
  triggerData?: Record<string, unknown>,
  idempotencyKey?: string,
  options?: { neverStartedAutoRefund?: boolean }
) {
  // Check workflow exists and is active
  const workflow = await db.workflowDefinition.findFirst({
    where: { id: workflowId, status: 'active' },
  });

  if (!workflow) {
    throw new Error('Workflow not found or not active');
  }

  // Check idempotency
  const key = idempotencyKey || generateIdempotencyKey();
  if (idempotencyKey) {
    const existing = await db.workflowExecution.findFirst({
      where: { idempotencyKey: key },
    });
    if (existing) {
      return existing; // Already queued/running
    }
  }

  // Check concurrency limit
  const runningCount = await db.workflowExecution.count({
    where: {
      workflowId,
      status: { in: ['queued', 'running'] },
    },
  });

  if (workflow.maxConcurrency !== null && runningCount >= workflow.maxConcurrency) {
    throw new Error('Workflow concurrency limit reached');
  }

  const nodes: WorkflowNode[] = JSON.parse(workflow.nodes);
  const actionNodes = nodes.filter((n) => n.type !== 'trigger');

  // Create execution record
  const execution = await db.workflowExecution.create({
    data: {
      workflowId,
      userId,
      status: 'queued',
      triggerData: triggerData ? JSON.stringify(triggerData) : null,
      currentStep: 0,
      totalSteps: actionNodes.length,
      maxRetries: workflow.maxRetries ?? undefined,
      idempotencyKey: key,
    },
  });

  await auditLog(userId, 'workflow_executed', workflowId, {
    executionId: execution.id,
    triggerType: workflow.triggerType,
  });

  // Process execution asynchronously (non-blocking)
  processExecution(execution.id, options).catch((err) => {
    console.error('[WorkflowService] processExecution error:', err);
  });

  return execution;
}

/** The CORE execution engine — processes a single execution */
export async function processExecution(
  executionId: string,
  options?: { neverStartedAutoRefund?: boolean }
): Promise<void> {
  const execution = await db.workflowExecution.findUnique({
    where: { id: executionId },
    include: { workflow: true },
  });

  if (!execution || execution.status === 'cancelled') return;

  const workflow = execution.workflow;
  const nodes: WorkflowNode[] = JSON.parse(workflow.nodes);
  const edges: WorkflowEdge[] = JSON.parse(workflow.edges);
  const actionNodes = nodes.filter((n) => n.type !== 'trigger');

  // Mark as running
  if (execution.status === 'queued') {
    await db.workflowExecution.update({
      where: { id: executionId },
      data: {
        status: 'running',
        startedAt: new Date(),
        totalSteps: actionNodes.length,
      },
    });
  }

  const startTime = Date.now();
  let currentStep = execution.currentStep;
  let lastError: string | null = null;
  // Part 2 §21 (amended) — steps that completed SUCCESSFULLY in this
  // segment. A run whose first action node fails with zero successful
  // steps never actually started; the caller that charged its fee (and
  // opted in via neverStartedAutoRefund) gets it released.
  let successfulSteps = 0;

  // Build a map for edge traversal
  const edgeMap = new Map<string, WorkflowEdge[]>();
  for (const edge of edges) {
    const existing = edgeMap.get(edge.source) || [];
    existing.push(edge);
    edgeMap.set(edge.source, existing);
  }

  // Get trigger data for context
  const triggerData = execution.triggerData ? JSON.parse(execution.triggerData) : {};
  const stepResults: Record<string, unknown> = {};
  const context: Record<string, unknown> = { triggerData, stepResults, executionId: execution.id, workflowId: execution.workflowId };

  // Find starting node (first non-trigger node connected from trigger)
  let currentNode: WorkflowNode | null = null;
  const triggerNode = nodes.find((n) => n.type === 'trigger');
  if (triggerNode) {
    const triggerEdges = edgeMap.get(triggerNode.id) || [];
    if (triggerEdges.length > 0) {
      const firstTarget = triggerEdges[0].target;
      currentNode = actionNodes.find((n) => n.id === firstTarget) || actionNodes[0] || null;
    }
  }
  if (!currentNode && actionNodes.length > 0) {
    currentNode = actionNodes[0];
  }

  // Execute steps sequentially
  let stepIndex = currentStep;
  const nodesToProcess = actionNodes.slice(stepIndex);

  for (const step of nodesToProcess) {
    // Check if execution was paused or cancelled
    const currentExec = await db.workflowExecution.findUnique({
      where: { id: executionId },
    });
    if (!currentExec) break;
    if (currentExec.status === 'paused') return;
    if (currentExec.status === 'cancelled') return;

    const stepStartTime = Date.now();
    let attempt = 0;
    const maxRetries = workflow.maxRetries ?? 0;
    let stepSuccess = false;
    let stepOutput: Record<string, unknown> = {};
    let stepError: string | null = null;

    while (attempt <= maxRetries && !stepSuccess) {
      try {
        const result = await executeStepAction(step, context, execution.userId || undefined);
        stepOutput = result;
        stepSuccess = true;
        stepResults[step.id] = result;
      } catch (error) {
        // Part 1 — classify BEFORE spending another attempt: only
        // positively-identified transient errors (429/rate limits, 5xx,
        // network, timeouts) are retried. Validation/auth/business errors
        // fail on the first attempt instead of blindly re-running
        // side-effecting steps.
        const classification = classifyStepError(
          error instanceof Error ? error.message : String(error),
        );
        stepError = error instanceof Error ? error.message : String(error);
        if (!classification.retryable) {
          break;
        }
        attempt++;

        if (attempt <= maxRetries) {
          // Part 1 — exponential backoff with FULL jitter (de-synchronizes
          // concurrent retries); a Retry-After hint from a 429 is honored.
          await new Promise((resolve) =>
            setTimeout(resolve, computeBackoffDelayMs(attempt - 1, {
              retryAfterMs: classification.retryAfterMs,
            }))
          );
        }
      }
    }

    const durationMs = Date.now() - stepStartTime;

    // This step's 0-based global index (captured before the loop's
    // stepIndex bookkeeping advances).
    const globalStepIndex = stepIndex;

    if (stepSuccess) {
      successfulSteps++;
    }

    // Create log entry
    await db.workflowLog.create({
      data: {
        executionId,
        stepName: step.title,
        stepType: step.type,
        status: stepSuccess ? 'success' : 'failed',
        input: JSON.stringify(step.config),
        output: stepSuccess ? JSON.stringify(stepOutput) : null,
        error: stepError,
        durationMs,
        retryAttempt: attempt > 0 ? attempt - 1 : 0,
        userId: execution.userId,
      },
    });

    // Update current step
    await db.workflowExecution.update({
      where: { id: executionId },
      data: { currentStep: stepIndex + 1 },
    });

    stepIndex++;

    if (!stepSuccess) {
      // Step failed after all retries
      lastError = stepError;

      // Check if this is a conditional branch — if so, follow failure path
      if (step.type === 'condition' || step.type === 'conditional_branch') {
        // Try to follow the failure/false branch
        const failEdges = (edgeMap.get(step.id) || []).filter(
          (e) => e.sourceHandle === 'false' || e.sourceHandle === 'failure'
        );
        if (failEdges.length > 0) {
          // Continue on the failure branch instead of failing
          continue;
        }
      }

      // Mark execution as failed / dead letter
      // Part 1 — 'exhausted' is the DISTINCT terminal state for a retryable
      // failure that burned its whole per-step retry budget; a first-attempt
      // (non-retryable) failure stays a plain honest 'failed'.
      const isDeadLetter = attempt > maxRetries;
      await db.workflowExecution.update({
        where: { id: executionId },
        data: {
          status: isDeadLetter ? 'exhausted' : 'failed',
          error: lastError,
          completedAt: new Date(),
          durationMs: Date.now() - startTime,
          isDeadLetter,
          deadLetterReason: isDeadLetter ? `Step "${step.title}" failed after ${maxRetries} retries: ${lastError}` : null,
        },
      });

      // ── Part 2 §21 (amended) — never-started fee release ──
      // The failing step is the run's FIRST action node and ZERO steps
      // completed successfully: the run never actually started (canonical
      // case: a pre-start webhook/network/provider failure). The caller's
      // acceptance-time fee is released — atomically and idempotently
      // (`wfexec-neverstarted:<executionId>`), so duplicate failure
      // handling can never double-refund. A run that failed AFTER any step
      // completed keeps its fee (the original Part 2 rule, preserved).
      if (options?.neverStartedAutoRefund && globalStepIndex === 0 && successfulSteps === 0) {
        await refundNeverStartedWorkflowExecutionFee({
          userId: execution.userId || '',
          workflowId: workflow.id,
          executionId,
          reason: lastError || undefined,
        }).catch(() => {
          // A refund failure must not mask the run's real outcome; the
          // ledger's idempotency key makes a later retry safe.
        });
      }

      // Update workflow stats
      await updateWorkflowStats(workflow.id, false, Date.now() - startTime);

      // User-facing notification — only for real users (skip the synthetic
      // 'system' owner), safe message (raw error stays in the execution row).
      const failedOwner = execution.userId || 'system';
      if (failedOwner !== 'system') {
        await createNotificationOnce({
          userId: failedOwner,
          type: 'workflow_failed',
          title: 'Workflow execution failed',
          message: `A workflow run stopped at step "${step.title || 'unknown'}" after ${maxRetries} retr${maxRetries === 1 ? 'y' : 'ies'}. You can retry it from the Workflows page.`,
          actionUrl: '/business-ai/workflows',
          metadata: { workflowId: workflow.id, executionId, failedStep: step.title, isDeadLetter },
          dedupeKey: `wfexec:${executionId}:failed`,
        }).catch(() => {
          // Never fail the execution path because of a notification problem
        });
      }

      await publishWorkflowEvent(execution.userId || 'system', 'step_failed', {
        workflowId: workflow.id,
        executionId,
        stepName: step.title,
        error: lastError,
      });

      await auditLog(execution.userId || 'system', 'workflow_failed', workflow.id, {
        executionId,
        stepName: step.title,
        error: lastError,
        isDeadLetter,
      });

      // Phase 32: Record operational SystemEvent for workflow failure
      // (separate from AuditLog — operational visibility, not admin accountability)
      void recordSystemEvent({
        type: isDeadLetter ? 'critical' : 'error',
        source: 'workflow_executor',
        message: `Workflow execution failed: ${workflow.name || workflow.id}`,
        details: {
          executionId,
          workflowId: workflow.id,
          workflowName: workflow.name,
          stepName: step.title,
          isDeadLetter,
          // error is already stored in the WorkflowExecution row — here we
          // include a bounded, sanitized version for operational visibility
          errorPreview: String(lastError || '').slice(0, 200),
        },
      }).catch(() => {
        // Never fail the execution path because of event logging
      });

      return;
    }

    // For conditional branches, determine the next node via edges
    if (step.type === 'condition' || step.type === 'conditional_branch') {
      const branchResult = stepOutput.branch || 'true';
      const handleKey = branchResult === 'true' ? 'true' : 'false';
      const branchEdges = (edgeMap.get(step.id) || []).filter(
        (e) => e.sourceHandle === handleKey
      );

      if (branchEdges.length > 0) {
        const nextNodeId = branchEdges[0].target;
        const nextIdx = actionNodes.findIndex((n) => n.id === nextNodeId);
        if (nextIdx >= 0) {
          // Skip to that step
          stepIndex = nextIdx;
        }
      }
    }

    // For delay steps, we just record and continue (in real prod this would schedule)
  }

  // All steps completed successfully
  const totalDuration = Date.now() - startTime;

  await db.workflowExecution.update({
    where: { id: executionId },
    data: {
      status: 'completed',
      completedAt: new Date(),
      durationMs: totalDuration,
    },
  });

  // Update workflow stats
  await updateWorkflowStats(workflow.id, true, totalDuration);

  // Update lastRunAt
  await db.workflowDefinition.update({
    where: { id: workflow.id },
    data: { lastRunAt: new Date() },
  });

  await publishWorkflowEvent(execution.userId || 'system', 'execution_completed', {
    workflowId: workflow.id,
    executionId,
    durationMs: totalDuration,
  });

  // User-facing notification — only for real users (skip 'system' owner);
  // deduped per execution so replay/retry cannot double-notify.
  const completedOwner = execution.userId || 'system';
  if (completedOwner !== 'system') {
    await createNotificationOnce({
      userId: completedOwner,
      type: 'workflow_completed',
      title: 'Workflow completed',
      message: `A workflow run finished successfully in ${totalDuration < 1000 ? `${totalDuration}ms` : `${Math.round(totalDuration / 1000)}s`}.`,
      actionUrl: '/business-ai/workflows',
      metadata: { workflowId: workflow.id, executionId, durationMs: totalDuration },
      dedupeKey: `wfexec:${executionId}:completed`,
    }).catch(() => {
      // Never fail the execution path because of a notification problem
    });
  }

  await auditLog(execution.userId || 'system', 'workflow_completed', workflow.id, {
    executionId,
    durationMs: totalDuration,
  });

  // Workstream D §5 — emit workflow_completion event so the agent
  // continuation engine (agent-continuation.ts → handleWorkflowCompletionEvent)
  // can advance the pipeline for affected leads. The event is idempotent
  // (UNIQUE idempotencyKey: "workflow-completion:<executionId>") — a retry/
  // replay of the execution will NOT duplicate the event or the continuation.
  try {
    const { emitWorkflowCompletion } = await import('@/lib/ai/agent-workflow-bridge');
    let leadIds: string[] = [];
    try {
      const executionLeads = await db.workflowExecutionLead.findMany({
        where: { executionId },
        select: { leadId: true },
      });
      leadIds = executionLeads
        .map((lead) => lead.leadId)
        .filter((leadId): leadId is string => typeof leadId === 'string' && leadId.length > 0);
    } catch { /* non-fatal — no leads associated */ }
    // A system-owned execution has no tenant continuation context.
    // Do not fabricate a user identity or emit an unscoped continuation.
    if (execution.userId) {
      await emitWorkflowCompletion({
        userId: execution.userId,
        executionId,
        workflowId: workflow.id,
        status: 'completed',
        leadIds,
      });
    }
  } catch {
    // Non-fatal — the event system is best-effort; the workflow itself
    // already completed successfully.
  }
}

/** Execute a single step action based on its type and config */
// Exported for focused tests (same precedent as the NEW-01 slice's
// `determineNextStage` export) — the stage-validation contract of the
// workflow move step is regression-tested directly.
export async function executeStepAction(
  step: WorkflowNode,
  context: Record<string, unknown>,
  userId?: string
): Promise<Record<string, unknown>> {
  const config = step.config;
  const triggerData = (context.triggerData || {}) as Record<string, unknown>;
  const leadId = (config.leadId as string) || (triggerData.leadId as string) || null;

  // Resolve the effective action type from config if step.type is a category
  const effectiveType = (step.config?.actionType as string) || step.type;

  switch (effectiveType) {
    case 'send_email': {
      if (!leadId) throw new Error('No lead ID for send_email step');

      // ── Part 2 — daily outreach quota (race-safe, server-authoritative).
      // Throwing here fails the step honestly; the executor's error handling
      // (classifyStepError) treats it as a non-retryable business refusal.
      const emailQuota = await reserveDailyOutreachSend(userId || '');
      if (!emailQuota.allowed) {
        throw new Error(`${DAILY_OUTREACH_LIMIT_EXCEEDED}: ${emailQuota.blockedReason}`);
      }

      const lead = await requireOwnedLead(userId, leadId);

      const message = await db.outreachMessage.create({
        data: {
          leadId,
          userId: userId || null,
          channel: 'email',
          direction: 'outbound',
          subject: (config.subject as string) || 'Outreach',
          content: (config.content as string) || `Email to ${lead.businessName}`,
          status: 'queued',
          generatedByAI: false,
          metadata: JSON.stringify({ workflowStepId: step.id }),
        },
      });

      return { messageId: message.id, channel: 'email', leadId };
    }

    case 'send_whatsapp': {
      if (!leadId) throw new Error('No lead ID for send_whatsapp step');

      // ── Part 2 — daily outreach quota (race-safe, server-authoritative).
      const waQuota = await reserveDailyOutreachSend(userId || '');
      if (!waQuota.allowed) {
        throw new Error(`${DAILY_OUTREACH_LIMIT_EXCEEDED}: ${waQuota.blockedReason}`);
      }

      const message = await db.messageDelivery.create({
        data: {
          userId: userId || 'system',
          leadId,
          channel: 'whatsapp',
          direction: 'outbound',
          status: 'pending',
          content: (config.content as string) || 'WhatsApp message',
          recipientId: (config.recipient as string) || null,
        },
      });

      return { deliveryId: message.id, channel: 'whatsapp', leadId };
    }

    case 'send_telegram': {
      // ── Part 2 — daily outreach quota (race-safe, server-authoritative).
      const tgQuota = await reserveDailyOutreachSend(userId || '');
      if (!tgQuota.allowed) {
        throw new Error(`${DAILY_OUTREACH_LIMIT_EXCEEDED}: ${tgQuota.blockedReason}`);
      }

      const message = await db.messageDelivery.create({
        data: {
          userId: userId || 'system',
          leadId,
          channel: 'telegram',
          direction: 'outbound',
          status: 'pending',
          content: (config.content as string) || 'Telegram message',
          recipientId: (config.recipient as string) || null,
        },
      });

      // Update with tracking info
      await db.messageDelivery.update({
        where: { id: message.id },
        data: {
          providerMessageId: `tg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          metadata: JSON.stringify({
            workflowStepId: step.id,
            trackingEnabled: true,
            sentVia: 'workflow',
          }),
        },
      });

      return { deliveryId: message.id, channel: 'telegram', trackingEnabled: true };
    }

    case 'send_gmail_reply': {
      if (!leadId) throw new Error('No lead ID for send_gmail_reply step');
      const lead = await requireOwnedLead(userId, leadId);

      // Find the most recent email thread for this lead
      const lastEmail = await db.outreachMessage.findFirst({
        where: { leadId, channel: 'email', direction: 'outbound' },
        orderBy: { createdAt: 'desc' },
      });

      const message = await db.outreachMessage.create({
        data: {
          leadId,
          userId: userId || null,
          channel: 'email',
          direction: 'outbound',
          subject: lastEmail ? `Re: ${lastEmail.subject}` : ((config.subject as string) || 'Reply'),
          content: (config.content as string) || `Reply to ${lead.businessName}`,
          status: 'queued',
          generatedByAI: false,
          metadata: JSON.stringify({
            workflowStepId: step.id,
            type: 'gmail_reply',
            replyToId: lastEmail?.id || null,
          }),
        },
      });

      return { messageId: message.id, channel: 'gmail', leadId, status: 'reply', replyToId: lastEmail?.id };
    }

    case 'move_to_stage':
    case 'move_lead_stage': {
      // 'move_lead_stage' is the workflow-builder vocabulary for the same
      // action — the saved definition must execute identically on either
      // engine (executor vs workflow-actions), so both spellings are honored.
      if (!leadId) throw new Error('No lead ID for move_to_stage step');
      const targetStage = (config.targetStage as string) || (config.stage as string);
      if (!targetStage) throw new Error('No target stage specified');

      const lead = await requireOwnedLead(userId, leadId);

      // NEW-01 / EXP-01: the canonical stage vocabulary applies to every
      // stage write. Unknown or ambiguous values fail the step with a
      // clear error instead of silently persisting a value that vanishes
      // from pipeline buckets — the same contract as POST move-stage and
      // workflow-actions (validated moveLeadToStage).
      const canonicalStage = toCanonicalStage(targetStage);
      if (!canonicalStage) {
        throw new Error(
          `Invalid target stage "${targetStage}" — use a canonical stage or documented alias from src/lib/lead-stage-vocabulary.ts`
        );
      }

      await db.lead.update({
        where: { id: leadId },
        data: { stage: canonicalStage },
      });

      await db.leadActivity.create({
        data: {
          leadId,
          type: 'stage_change',
          description: `Moved to ${canonicalStage} via workflow`,
          metadata: JSON.stringify({ fromStage: lead.stage, toStage: canonicalStage }),
        },
      });

      return { leadId, previousStage: lead.stage, newStage: canonicalStage };
    }

    case 'add_note': {
      if (!leadId) throw new Error('No lead ID for add_note step');
      const content = (config.content as string) || 'Note added by workflow';

      // ACCOUNT ISOLATION: notes are written onto the lead — it must be
      // owned by the workflow owner (previously unscoped).
      await requireOwnedLead(userId, leadId);

      const note = await db.leadNote.create({
        data: {
          leadId,
          userId: userId || 'system',
          content,
        },
      });

      return { noteId: note.id, leadId };
    }

    case 'add_tag':
    case 'update_tags': {
      if (!leadId) throw new Error('No lead ID for add_tag step');
      // Builder stores `tag` (single) in some saved definitions and `tags`
      // (array) in others — both are legitimate saved shapes; comma-separated
      // strings are also accepted. Empty result stays an honest failure.
      const rawTags = config.tags ?? config.tag;
      const tagsToAdd = Array.isArray(rawTags)
        ? rawTags.map(String).map((t) => t.trim()).filter(Boolean)
        : typeof rawTags === 'string' && rawTags.trim()
          ? rawTags.split(',').map((t) => t.trim()).filter(Boolean)
          : [];
      if (tagsToAdd.length === 0) throw new Error('No tags specified');

      const lead = await requireOwnedLead(userId, leadId);

      const existingTags: string[] = JSON.parse(lead.tags || '[]');
      const merged = Array.from(new Set([...existingTags, ...tagsToAdd]));

      await db.lead.update({
        where: { id: leadId },
        data: { tags: JSON.stringify(merged) },
      });

      return { leadId, tags: merged, added: tagsToAdd };
    }

    case 'generate_ai_message': {
      const prompt = (config.prompt as string) || 'Generate a professional outreach message';
      const contextStr = (config.context as string) || '';

      try {
        if (!userId) throw new Error('Authenticated user context is required for AI workflow message generation');
        const response = await executeAICompletion({
          messages: [
            {
              role: 'system',
              content: 'You are a professional outreach assistant. Generate concise, personalized messages.',
            },
            { role: 'user', content: `${prompt}\n\nContext: ${contextStr}` },
          ],
        }, userId, 'workflow_ai_message_generation');

        if (!response.success) {
          throw new Error(response.error || 'AI workflow message generation failed');
        }
        const generatedMessage = response.content || 'Generated message';

        return { generatedMessage, prompt };
      } catch (error) {
        // If AI SDK fails, return a fallback
        console.error('[WorkflowService] AI message generation failed:', error);
        return { generatedMessage: 'AI message generation failed — manual review needed', prompt, error: String(error) };
      }
    }

    case 'conditional_branch':
    case 'condition': {
      const field = (config.field as string) || 'score';
      const operator = (config.operator as string) || '>';
      const value = (config.value as string) || '0';

      // Get the actual value from trigger data or lead
      let actualValue: unknown = triggerData[field];
      if (leadId && actualValue === undefined) {
        // ACCOUNT ISOLATION: read the field from the caller's OWN lead
        // only (requireOwnedLead keeps condition evaluation owner-scoped).
        const lead = await requireOwnedLead(userId, leadId);
        if (lead) {
          actualValue = (lead as Record<string, unknown>)[field];
        }
      }

      let conditionMet = false;
      const numValue = Number(value);
      const numActual = Number(actualValue);

      if (!isNaN(numValue) && !isNaN(numActual)) {
        switch (operator) {
          case '>': conditionMet = numActual > numValue; break;
          case '>=': conditionMet = numActual >= numValue; break;
          case '<': conditionMet = numActual < numValue; break;
          case '<=': conditionMet = numActual <= numValue; break;
          case '==': case '===': conditionMet = numActual === numValue; break;
          case '!=': case '!==': conditionMet = numActual !== numValue; break;
        }
      } else {
        const strActual = String(actualValue || '');
        switch (operator) {
          case '==': case '===': conditionMet = strActual === value; break;
          case '!=': case '!==': conditionMet = strActual !== value; break;
          case 'contains': conditionMet = strActual.includes(value); break;
          case 'not_in': conditionMet = !value.split(',').includes(strActual); break;
          case 'in': conditionMet = value.split(',').includes(strActual); break;
        }
      }

      return { branch: conditionMet ? 'true' : 'false', field, operator, value, actualValue };
    }

    case 'wait_delay':
    case 'delay': {
      const duration = Number(config.duration) || 1;
      const unit = (config.unit as string) || 'minutes';

      // In production, this would schedule continuation. For now, we record the delay.
      // We don't actually block the process — the delay is logged.
      let delayMs = duration * 60 * 1000; // default minutes
      if (unit === 'seconds') delayMs = duration * 1000;
      if (unit === 'hours') delayMs = duration * 60 * 60 * 1000;
      if (unit === 'days') delayMs = duration * 24 * 60 * 60 * 1000;

      return { duration, unit, delayMs, note: 'Delay recorded in workflow log' };
    }

    case 'webhook_call': {
      const url = (config.url as string) || '';
      const method = String((config.method as string) || 'POST').toUpperCase();
      const body = config.body || triggerData;
      const params = config.params;

      // Pre-flight URL validation (Oct 2026 incident fix): placeholder /
      // malformed URLs fail fast with actionable guidance instead of the
      // opaque "fetch failed" (Node hides the real cause in error.cause).
      const check = validateWebhookUrl(url);
      if (!check.valid) {
        throw new Error(`Webhook call failed: ${check.error}`);
      }
      const target = check.url!;
      if (!isValidWebhookMethod(method)) {
        throw new Error(`Webhook call failed: unsupported HTTP method "${method}"`);
      }
      // GET/HEAD must not carry a body; the step's `params` merge into the
      // query string (search-style endpoints: url + params + method GET).
      if (!methodAllowsBody(method) && params && typeof params === 'object' && !Array.isArray(params)) {
        for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
          if (value !== undefined && value !== null) {
            target.searchParams.set(key, String(value));
          }
        }
      }

      const timeoutMs = webhookTimeoutMs(config);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetch(target.toString(), {
          method,
          headers: {
            'Content-Type': 'application/json',
            ...((config.headers && typeof config.headers === 'object' ? config.headers : {}) as Record<string, string>),
          },
          ...(methodAllowsBody(method) ? { body: JSON.stringify(body) } : {}),
          signal: controller.signal,
        });

        const responseText = await response.text();
        return { statusCode: response.status, response: responseText.slice(0, 1000) };
      } catch (error) {
        throw new Error(`Webhook call failed: ${describeWebhookFetchError(error, timeoutMs)}`);
      } finally {
        clearTimeout(timer);
      }
    }

    case 'send_gmail_draft': {
      if (!leadId) throw new Error('No lead ID for send_gmail_draft step');
      // ACCOUNT ISOLATION: the draft references the lead and stores its
      // business name — it must be owned by the workflow owner.
      const lead = await requireOwnedLead(userId, leadId);

      const message = await db.outreachMessage.create({
        data: {
          leadId,
          userId: userId || null,
          channel: 'email',
          direction: 'outbound',
          subject: (config.subject as string) || 'Draft',
          content: (config.content as string) || `Draft email to ${lead.businessName}`,
          status: 'draft',
          generatedByAI: false,
          metadata: JSON.stringify({ workflowStepId: step.id, type: 'gmail_draft' }),
        },
      });

      return { messageId: message.id, channel: 'gmail', leadId, status: 'draft' };
    }

    case 'ai_analyze': {
      if (!leadId) throw new Error('No lead ID for ai_analyze step');

      // ACCOUNT ISOLATION: analysis is written onto the lead — owner only.
      const lead = await requireOwnedLead(userId, leadId);

      try {
        if (!userId) throw new Error('Authenticated user context is required for workflow lead analysis');
        const response = await executeAICompletion({
          messages: [
            {
              role: 'system',
              content: 'You are a lead analysis AI. Analyze the lead and provide scores (0-100) for: replyScore, conversionScore, urgencyScore, revenuePotentialScore. Return JSON only.',
            },
            {
              role: 'user',
              content: `Analyze this lead: ${JSON.stringify({
                businessName: lead.businessName,
                niche: lead.niche,
                website: lead.website,
                city: lead.city,
                country: lead.country,
                stage: lead.stage,
              })}`,
            },
          ],
        }, userId, 'workflow_ai_lead_analysis');

        if (!response.success) throw new Error(response.error || 'AI workflow lead analysis failed');
        const content = response.content || '{}';
        let scores: Record<string, number> = {};
        try {
          const parsed = JSON.parse(content);
          scores = parsed;
        } catch {
          // If AI didn't return valid JSON, use defaults
          scores = { replyScore: 50, conversionScore: 50, urgencyScore: 50, revenuePotentialScore: 50 };
        }

        // Update lead scores
        await db.lead.update({
          where: { id: leadId },
          data: {
            replyScore: scores.replyScore || lead.replyScore,
            conversionScore: scores.conversionScore || lead.conversionScore,
            urgencyScore: scores.urgencyScore || lead.urgencyScore,
            revenuePotentialScore: scores.revenuePotentialScore || lead.revenuePotentialScore,
          },
        });

        return { leadId, scores, analysis: content };
      } catch (error) {
        console.error('[WorkflowService] AI analyze failed:', error);
        return { leadId, error: String(error) };
      }
    }

    case 'update_lead_field': {
      if (!leadId) throw new Error('No lead ID for update_lead_field step');
      const field = (config.field as string) || '';
      const value = config.value;

      if (!field) throw new Error('No field specified');

      const allowedFields = [
        'stage', 'emailStatus', 'estimatedQuality', 'estimatedRevenue',
        'websiteQuality', 'bestContactPerson', 'bestChannel', 'bestTiming',
        'outreachStyle', 'niche', 'city', 'country', 'notes',
      ];

      if (!allowedFields.includes(field)) {
        throw new Error(`Field "${field}" is not allowed to be updated via workflow`);
      }

      await db.lead.update({
        where: { id: leadId },
        data: { [field]: value },
      });

      return { leadId, field, value };
    }

    case 'credit_check': {
      if (!userId) throw new Error('No user ID for credit_check step');
      const threshold = Number(config.threshold) || 10;

      const user = await db.user.findUnique({ where: { id: userId } });
      if (!user) throw new Error(`User ${userId} not found`);

      const sufficient = user.credits >= threshold;

      return { credits: user.credits, threshold, sufficient };
    }

    default: {
      // TRUTHFUL FAILURE (fix): an action the execution engine cannot
      // perform is a FAILED step, not a successful no-op. Returning a
      // fake success here marked executions "completed" while silently
      // skipping the user's configured actions — exactly the dishonest
      // behavior this engine must never exhibit.
      //
      // Builder-vocabulary coverage: action types this executor does not
      // natively implement (ai_analysis, ai_outreach, create_notification,
      // export_data, score_lead, notify_low_credits, …) are delegated to
      // the canonical executor in workflow-actions.ts, which implements the
      // full builder ACTION_TYPES set. The saved definition — not the
      // engine's subset — remains the source of execution truth. If BOTH
      // engines reject the type, the step still fails honestly.
      const canonical = await executeAction(effectiveType, config, {
        workflowId: (context.workflowId as string) || (step as { workflowId?: string }).workflowId || '',
        executionId: (context.executionId as string) || '',
        userId: userId || '',
        leadId: leadId || undefined,
        triggerData,
      });
      if (canonical.success || !/Unknown action type/i.test(canonical.error || '')) {
        if (!canonical.success) throw new Error(canonical.error || 'Action failed');
        return canonical.output ?? { success: true };
      }
      throw new Error(`Unknown step type: ${effectiveType}`);
    }
  }
}

/** Update workflow stats after execution */
async function updateWorkflowStats(
  workflowId: string,
  success: boolean,
  durationMs: number
): Promise<void> {
  const workflow = await db.workflowDefinition.findUnique({
    where: { id: workflowId },
  });
  if (!workflow) return;

  const runCount = workflow.runCount + 1;
  const successCount = workflow.successCount + (success ? 1 : 0);
  const failureCount = workflow.failureCount + (success ? 0 : 1);
  const avgRuntimeMs = Math.round(
    ((workflow.avgRuntimeMs ?? 0) * workflow.runCount + durationMs) / runCount
  );

  await db.workflowDefinition.update({
    where: { id: workflowId },
    data: {
      runCount,
      successCount,
      failureCount,
      avgRuntimeMs,
    },
  });
}

// ── Execution Control ──────────────────────────────────────────────

/** Ownership check shared by all execution-control operations.
 *  ACCOUNT ISOLATION: an execution must belong to the caller via its
 *  workflow's userId (WorkflowExecution.userId is untrustworthy for
 *  legacy rows; workflow.userId is the authoritative owner). */
async function assertExecutionOwnership(executionId: string, userId: string) {
  const execution = await db.workflowExecution.findUnique({
    where: { id: executionId },
    select: {
      id: true,
      status: true,
      workflowId: true,
      retryCount: true,
      workflow: { select: { userId: true } },
    },
  });
  if (!execution) throw new Error('Execution not found');
  if (execution.workflow.userId !== userId) {
    // Same generic error as "not found" — never reveal existence.
    throw new Error('Execution not found');
  }
  return execution;
}

/** Pause a running execution */
export async function pauseExecution(executionId: string, userId: string) {
  const execution = await assertExecutionOwnership(executionId, userId);
  if (execution.status !== 'running') throw new Error('Execution is not running');

  await db.workflowExecution.update({
    where: { id: executionId },
    data: { status: 'paused', pausedAt: new Date() },
  });

  await auditLog(userId, 'workflow_paused', execution.workflowId, { executionId });

  return { id: executionId, status: 'paused' };
}

/** Resume a paused execution */
export async function resumeExecution(executionId: string, userId: string) {
  const execution = await assertExecutionOwnership(executionId, userId);
  if (execution.status !== 'paused') throw new Error('Execution is not paused');

  await db.workflowExecution.update({
    where: { id: executionId },
    data: { status: 'running', resumedAt: new Date() },
  });

  await auditLog(userId, 'workflow_resumed', execution.workflowId, { executionId });

  // Continue processing
  processExecution(executionId).catch((err) => {
    console.error('[WorkflowService] Resume processExecution error:', err);
  });

  return { id: executionId, status: 'running' };
}

/** Cancel an execution */
export async function cancelExecution(executionId: string, userId: string) {
  const execution = await assertExecutionOwnership(executionId, userId);
  if (!['queued', 'running', 'paused'].includes(execution.status)) {
    throw new Error('Execution cannot be cancelled in current state');
  }

  await db.workflowExecution.update({
    where: { id: executionId },
    data: { status: 'cancelled', completedAt: new Date() },
  });

  await auditLog(userId, 'workflow_cancelled', execution.workflowId, { executionId });

  return { id: executionId, status: 'cancelled' };
}

// ── Webhook Trigger ──────────────────────────────────────────────

/** Handle webhook trigger */
export async function handleWebhookTrigger(
  webhookPath: string,
  body: Record<string, unknown>,
  options?: { rawBody?: string; signature?: string }
) {
  const workflow = await db.workflowDefinition.findFirst({
    where: { webhookPath, status: 'active' },
  });

  if (!workflow) {
    throw new Error('No active workflow found for this webhook path');
  }

  // ACCOUNT ISOLATION (SECURITY HARDENING): a webhook secret is now
  // MANDATORY for path-based webhook triggers. Every call must present a
  // valid HMAC-SHA256 signature over the raw request body. Without this,
  // anyone who guesses the path could execute another user's workflow and
  // consume their credits.
  let config: Record<string, unknown> = {};
  if (workflow.triggerConfig) {
    try {
      config = JSON.parse(workflow.triggerConfig) as Record<string, unknown>;
    } catch {
      config = {};
    }
  }

  if (!config.webhookSecret) {
    throw new Error('Webhook secret not configured');
  }

  {
    const { createHmac } = await import('crypto');
    const expected = createHmac('sha256', String(config.webhookSecret))
      .update(options?.rawBody ?? '')
      .digest('hex');
    const provided = options?.signature || '';
    if (provided !== `sha256=${expected}` && provided !== expected) {
      throw new Error('Invalid webhook signature');
    }
  }

  return executeWorkflow(workflow.id, workflow.userId, body);
}

// ── Retry Execution ──────────────────────────────────────────────

/** Retry a failed execution */
export async function retryExecution(executionId: string, userId: string) {
  const execution = await assertExecutionOwnership(executionId, userId);
  if (!['failed', 'dead_letter', 'exhausted'].includes(execution.status)) {
    throw new Error('Execution is not in a retryable state');
  }

  await db.workflowExecution.update({
    where: { id: executionId },
    data: {
      status: 'queued',
      currentStep: 0,
      error: null,
      retryCount: execution.retryCount + 1,
      lastRetryAt: new Date(),
    },
  });

  // Clear old step logs
  await db.workflowLog.deleteMany({ where: { executionId } });

  await auditLog(userId, 'workflow_retried', execution.workflowId, { executionId });

  // Process again
  processExecution(executionId).catch((err) => {
    console.error('[WorkflowService] Retry processExecution error:', err);
  });

  return { id: executionId, status: 'queued' };
}
