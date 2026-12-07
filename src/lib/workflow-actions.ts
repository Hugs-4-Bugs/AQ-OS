// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Workflow Action Execution Engine
// Phase 12: Execute each action type using existing services
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { resolveLeadForExecution } from '@/lib/lead-resolution';
import { sendEmail } from '@/lib/email';
import { reserveDailyOutreachSend, DAILY_OUTREACH_LIMIT_EXCEEDED } from '@/lib/daily-outreach-quota';
import { moveLeadToStage } from '@/lib/pipeline-service';
import { orchestrateAIAction } from '@/lib/ai/orchestrator';
import {
  buildSenderSignatureBlock,
  applySenderSignature,
} from '@/lib/ai/sender-signature';
import { loadSenderProfile } from '@/lib/ai/outreach-generator';
import { buildPersonalContextBlockForUser } from '@/lib/personal-context';
import {
  buildLeadIntelligenceBlock,
  composeLeadIntelligence,
  resolveEffectiveSettings,
  OUTREACH_SETTING_KEYS,
  type LeadIntelligence,
} from '@/lib/lead-intelligence';
import {
  validateWebhookUrl,
  describeWebhookFetchError,
  webhookTimeoutMs,
  methodAllowsBody,
  isValidWebhookMethod,
} from '@/lib/workflow-webhook';
import { getCircuitBreaker, BreakerOpenError } from '@/lib/resilience/circuit-breaker';

// ===== TYPES =====

export interface ActionContext {
  userId: string;
  workflowId: string;
  executionId: string;
  runId?: string;
  leadId?: string;
  /** Phase 26 — the executing step's name. Feeds the model-invocation
   *  idempotency key (execution + lead + step + provider + model) so
   *  retry/resume can reuse durably completed invocations. Optional and
   *  additive: legacy callers without it fall back to the action type. */
  stepName?: string;
  triggerData?: Record<string, unknown>;
  previousOutputs?: Record<string, unknown>;
  /** Workflow-level human-approval gate: send actions create a draft +
   *  notification instead of sending (a human approves before delivery). */
  requiresApproval?: boolean;
  /** Phase 16 — per-lead personalized intelligence, PRE-BUILT by the
   *  multi-lead batch runner (one composition per lead, reused by that
   *  lead's steps). Legacy single-lead paths leave it unset and the AI
   *  actions compose it on demand — every entry point gets the same
   *  personalization semantics. */
  leadIntelligence?: LeadIntelligence;
  /** Phase 17 — explicitly supplied execution settings (the HIGHEST
   *  precedence tier: they override workflow/campaign overrides which in
   *  turn override business-profile defaults). Supplied by the execute
   *  route from the request body. */
  executionSettings?: Record<string, unknown>;
}

export interface ActionResult {
  success: boolean;
  output?: Record<string, unknown>;
  error?: string;
  message?: string;
  creditsUsed?: number;
}

// ===== ACTION EXECUTOR =====

/**
 * Execute a workflow action based on its type and config.
 * Uses existing services where possible.
 */
export async function executeAction(
  actionType: string,
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  try {
    switch (actionType) {
      case 'send_email':
        return await executeSendEmail(config, context);
      case 'create_gmail_draft':
      case 'send_gmail_draft':
        return await executeCreateGmailDraft(config, context);
      case 'send_telegram':
        return await executeSendTelegram(config, context);
      case 'send_whatsapp':
        return await executeSendWhatsapp(config, context);
      case 'ai_analysis':
        return await executeAiAnalysis(config, context);
      case 'ai_outreach':
        return await executeAiOutreach(config, context);
      case 'move_lead_stage':
      case 'move_to_stage':
        return await executeMoveLeadStage(config, context);
      case 'update_tags':
      case 'add_tag':
        return await executeUpdateTags(config, context);
      case 'create_notification':
        return await executeCreateNotification(config, context);
      case 'wait_delay':
        return await executeWaitDelay(config, context);
      case 'conditional_branch':
        return await executeConditionalBranch(config, context);
      case 'webhook_call':
        return await executeWebhookCall(config, context);
      case 'export_data':
        return await executeExportData(config, context);
      case 'score_lead':
        return await executeScoreLead(config, context);
      case 'add_note':
        return await executeAddNote(config, context);
      case 'notify_low_credits':
        return await executeNotifyLowCredits(config, context);
      case 'notify_trial_ending':
        return await executeNotifyTrialEnding(config, context);
      case 'agent.run':
        // Phase 26 v3 — Decision K: workflow → agent integration.
        // A workflow step can invoke an AI agent to perform autonomous
        // reasoning + tool calls. The agent runs to completion (or pause/
        // timeout) before the workflow continues to the next step.
        return await executeAgentRun(config, context);
      default:
        return { success: false, error: `Unknown action type: ${actionType}` };
    }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Action execution failed',
    };
  }
}

// ===== ACTION IMPLEMENTATIONS =====

async function executeSendEmail(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const { to, subject, body } = config;

  if (!subject || !body) {
    return { success: false, error: 'Email requires subject and body' };
  }

  // ── Recipient resolution ──────────────────────────────────────────
  // The workflow builder, the code templates, and the AI workflow
  // generator all create lead-scoped send_email steps WITHOUT an
  // explicit "to" (the builder exposes no recipient field) — the
  // intended recipient is the lead being processed. Resolve `to`
  // through templates first; when it is absent or still contains an
  // unresolved {{...}} placeholder, fall back to the lead's email.
  let recipient = to ? resolveTemplate(String(to), context).trim() : '';
  if (!recipient || recipient.includes('{{')) {
    if (context.leadId) {
      const recipientResolution = await resolveLeadForExecution(
        context.userId,
        context.leadId,
        { select: { email: true } }
      );
      if (recipientResolution.ok && recipientResolution.lead.email) {
        recipient = recipientResolution.lead.email;
      }
    }
  }
  if (!recipient || recipient.includes('{{')) {
    return {
      success: false,
      error:
        'Email requires a recipient ("to") — the step has none and no lead email could be resolved',
    };
  }

  // Resolve template variables in subject/body
  const resolvedSubject = resolveTemplate(String(subject), context);
  const resolvedBody = resolveTemplate(String(body), context);

  // ── Human-approval gate (workflow.requiresApproval) ──
  // Outbound delivery is NEVER automatic when the workflow is configured to
  // require approval: the message is parked as a DRAFT (the existing approval
  // queue in Outreach) and the owner is notified. A human must send it from
  // the Outreach tab — AI can never approve its own outbound action.
  if (context.requiresApproval) {
    const draft = await db.outreachMessage.create({
      data: {
        leadId: context.leadId || '',
        userId: context.userId,
        channel: 'email',
        direction: 'outbound',
        subject: resolvedSubject,
        content: resolvedBody,
        status: 'draft',
        generatedByAI: false,
      },
    });

    await db.notification.create({
      data: {
        userId: context.userId,
        type: 'workflow',
        title: 'Approval required: outreach draft ready',
        message: `A workflow prepared an email to ${recipient} and is waiting for your approval. Review and send it from the Outreach tab.`,
        actionUrl: '/business-ai/outreach',
        deliveredVia: 'in_app',
      },
    }).catch(() => {
      // Notification is best-effort; the draft itself is the source of truth.
    });

    return {
      success: true,
      output: { approvalRequired: true, draftId: draft.id, to: recipient },
      creditsUsed: 0,
    };
  }

  // ── Part 2 — daily outreach quota (race-safe, server-authoritative) ──
  // Applies to the ACTUAL outbound send only: the approval branch above
  // parks a draft (no delivery, no quota consumption). Blocked sends fail
  // this step honestly and consume ZERO credits (the flat execution fee
  // was charged for the run, not per send).
  const quota = await reserveDailyOutreachSend(context.userId);
  if (!quota.allowed) {
    return {
      success: false,
      error: `${DAILY_OUTREACH_LIMIT_EXCEEDED}: ${quota.blockedReason}`,
    };
  }

  const result = await sendEmail({
    to: recipient,
    subject: resolvedSubject,
    html: resolvedBody,
    text: resolvedBody,
  });

  return {
    success: result.sent,
    output: { messageId: result.messageId, devMode: result.devMode },
    error: result.error,
  };
}

async function executeCreateGmailDraft(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const { to, subject, body } = config;

  if (!subject || !body) {
    return { success: false, error: 'Gmail draft requires subject and body' };
  }

  // Same recipient resolution as send_email: builder/template/AI steps
  // carry no "to" — the lead being processed is the intended recipient.
  let recipient = to ? resolveTemplate(String(to), context).trim() : '';
  if (!recipient || recipient.includes('{{')) {
    if (context.leadId) {
      const recipientResolution = await resolveLeadForExecution(
        context.userId,
        context.leadId,
        { select: { email: true } }
      );
      if (recipientResolution.ok && recipientResolution.lead.email) {
        recipient = recipientResolution.lead.email;
      }
    }
  }
  if (!recipient || recipient.includes('{{')) {
    return {
      success: false,
      error:
        'Gmail draft requires a recipient ("to") — the step has none and no lead email could be resolved',
    };
  }

  // Check if user has a connected Gmail account
  const emailAccount = await db.emailAccount.findFirst({
    where: { userId: context.userId, status: 'active' },
  });

  if (!emailAccount) {
    return { success: false, error: 'No active Gmail account connected' };
  }

  // In production, this would call the Gmail API to create a draft
  // For now, create an outreach message as draft
  const message = await db.outreachMessage.create({
    data: {
      leadId: context.leadId || '',
      userId: context.userId,
      channel: 'email',
      direction: 'outbound',
      subject: resolveTemplate(String(subject), context),
      content: resolveTemplate(String(body), context),
      status: 'draft',
      generatedByAI: false,
    },
  });

  return {
    success: true,
    output: { draftId: message.id, to: recipient },
    creditsUsed: 2,
  };
}

async function executeSendTelegram(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const { message, chatId } = config;

  if (!message) {
    return { success: false, error: 'Telegram action requires a message' };
  }

  // Check if user has Telegram configured
  const telegramConfig = await db.telegramConfig.findFirst({
    where: { userId: context.userId, isConnected: true },
  });

  if (!telegramConfig) {
    return { success: false, error: 'Telegram not connected' };
  }

  // ── Part 2 — daily outreach quota (race-safe, server-authoritative) ──
  const quota = await reserveDailyOutreachSend(context.userId);
  if (!quota.allowed) {
    return {
      success: false,
      error: `${DAILY_OUTREACH_LIMIT_EXCEEDED}: ${quota.blockedReason}`,
    };
  }

  // In production, this would send via Telegram Bot API
  // Create an outreach message record
  if (context.leadId) {
    await db.outreachMessage.create({
      data: {
        leadId: context.leadId,
        userId: context.userId,
        channel: 'telegram',
        direction: 'outbound',
        content: resolveTemplate(String(message), context),
        status: 'sent',
        generatedByAI: false,
        metadata: JSON.stringify({ chatId: chatId || telegramConfig.chatId }),
      },
    });
  }

  return {
    success: true,
    output: { chatId: chatId || telegramConfig.chatId },
  };
}

async function executeSendWhatsapp(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const { message, phoneNumber } = config;

  if (!message) {
    return { success: false, error: 'WhatsApp action requires a message' };
  }

  // Check if user has WhatsApp configured
  const whatsappConfig = await db.whatsappConfig.findFirst({
    where: { userId: context.userId, isConnected: true },
  });

  if (!whatsappConfig) {
    return { success: false, error: 'WhatsApp not connected' };
  }

  // ── Part 2 — daily outreach quota (race-safe, server-authoritative) ──
  const quota = await reserveDailyOutreachSend(context.userId);
  if (!quota.allowed) {
    return {
      success: false,
      error: `${DAILY_OUTREACH_LIMIT_EXCEEDED}: ${quota.blockedReason}`,
    };
  }

  // Create outreach message record
  if (context.leadId) {
    await db.outreachMessage.create({
      data: {
        leadId: context.leadId,
        userId: context.userId,
        channel: 'whatsapp',
        direction: 'outbound',
        content: resolveTemplate(String(message), context),
        status: 'sent',
        generatedByAI: false,
        metadata: JSON.stringify({ phoneNumber: phoneNumber || '' }),
      },
    });
  }

  return {
    success: true,
    output: { phoneNumber: phoneNumber || '' },
  };
}

async function executeAiAnalysis(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const { prompt } = config;

  if (!context.leadId) {
    return { success: false, error: 'AI analysis requires a lead context' };
  }

  try {
    const resolution = await resolveLeadForExecution(context.userId, context.leadId, {
      include: { leadAnalysis: true },
    });
    if (!resolution.ok) {
      return { success: false, error: 'Lead not found for AI analysis' };
    }
    const lead = resolution.lead;

    // Phase 16 — per-lead personalized intelligence: the analysis sees the
    // user's business profile / context / offer AND this lead's specific
    // business, niche, geography and signals. Pre-built by the batch
    // runner when available; composed on demand otherwise (legacy paths).
    const intelligence =
      context.leadIntelligence ??
      (await composeLeadIntelligence(context.userId, context.leadId, {
        workflowProfileId: await workflowProfileId(context),
      }).catch(() => null));
    const intelligenceBlock = intelligence ? buildLeadIntelligenceBlock(intelligence) : '';

    const analysisPrompt = prompt
      ? resolveTemplate(String(prompt), context)
      : `Analyze this lead for sales potential: ${lead.businessName}. 
         Current stage: ${lead.stage}. Reply score: ${lead.replyScore}. 
         Conversion score: ${lead.conversionScore}. Urgency: ${lead.urgencyScore}.
         Provide a brief analysis and recommendations.`;

    // ── Phase 26 — multi-model orchestration ──
    // Replaces the hardcoded single Z-AI chat call. The step's model
    // configuration (model / provider / models[] / orchestration /
    // concurrency) now actually routes the invocation, with invocation-level
    // idempotency, failure isolation, and model-level tracking.
    const orchestration = await orchestrateAIAction({
      actionType: 'ai_analysis',
      basePrompt: `${analysisPrompt}${intelligenceBlock}`,
      config,
      context: {
        executionId: context.executionId,
        workflowId: context.workflowId,
        leadId: context.leadId,
        stepName: context.stepName,
        userId: context.userId,
      },
    });

    if (!orchestration.success) {
      return {
        success: false,
        error: `AI analysis failed: ${orchestration.error ?? 'no model produced output'}`,
      };
    }

    return {
      success: true,
      output: {
        analysis: orchestration.primaryContent,
        leadId: context.leadId,
        // The ACTUAL serving model (Phase 26: no longer a decorative echo
        // of the configured value).
        model: orchestration.primaryModel ?? 'default',
        provider: orchestration.primaryProvider,
        models: orchestration.models,
        orchestration: orchestration.summary,
      },
      creditsUsed: 5,
    };
  } catch (error) {
    return {
      success: false,
      error: `AI analysis failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
    };
  }
}

async function executeAiOutreach(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const { channel, style, tone } = config;

  if (!context.leadId) {
    return { success: false, error: 'AI outreach requires a lead context' };
  }

  try {
    const resolution = await resolveLeadForExecution(context.userId, context.leadId);
    if (!resolution.ok) {
      return { success: false, error: 'Lead not found for AI outreach' };
    }
    const lead = resolution.lead;

    // ── Phase 16 — PER-LEAD personalized intelligence ──
    // Pre-built by the multi-lead batch runner (one composition per lead);
    // composed on demand for legacy single-lead paths. The block embeds
    // THIS lead's business, niche, geography and signals plus the user's
    // business profile / My Context / My Offer — no generic
    // one-message-for-all-1,000-leads behavior is possible.
    const intelligence =
      context.leadIntelligence ??
      (await composeLeadIntelligence(context.userId, context.leadId, {
        workflowProfileId: await workflowProfileId(context),
      }).catch(() => null));

    // ── Phase 17 — REQUIRED precedence hierarchy ──
    // business-profile defaults → workflow/campaign overrides (step
    // config) → explicitly supplied execution settings (highest).
    const profileDefaults: Record<string, unknown> = intelligence?.businessProfile
      ? {
          tone: intelligence.businessProfile.preferredTone,
          language: intelligence.businessProfile.preferredLanguage,
          cta: intelligence.businessProfile.cta,
        }
      : {};
    const effective = resolveEffectiveSettings(
      OUTREACH_SETTING_KEYS,
      profileDefaults,
      { tone, style, channel, language: config.language, cta: config.cta },
      context.executionSettings
    );

    const outreachChannel = String(effective.channel || channel || 'email');
    const outreachStyle = String(effective.style || style || 'professional');
    const outreachTone = String(effective.tone || tone || 'friendly');
    const outreachLanguage = effective.language ? ` Language: ${effective.language}.` : '';
    const outreachCta = effective.cta ? ` Preferred call to action: ${effective.cta}.` : '';
    const intelligenceBlock = intelligence ? buildLeadIntelligenceBlock(intelligence) : '';

    // SENDER IDENTITY: the workflow acts on behalf of the user who owns it.
    // Real profile goes into the prompt; placeholder tokens the model still
    // emits are replaced before the draft is stored.
    const senderProfile = await loadSenderProfile(context.userId);
    const senderBlock = buildSenderSignatureBlock(senderProfile);

    // USER PERSONAL CONTEXT (legacy block retained for users with no
    // business profile — the intelligence block already embeds it when
    // present, so this stays ONLY when no intelligence was resolvable).
    const personalContextBlock = intelligence ? '' : await buildPersonalContextBlockForUser(context.userId);

    const prompt = `Generate a ${outreachStyle} ${outreachChannel} outreach message for:
      Business: ${lead.businessName}
      Owner: ${lead.ownerName || 'Unknown'}
      Niche: ${lead.niche || 'Unknown'}
      City: ${lead.city || 'Unknown'}
      Tone: ${outreachTone}${outreachLanguage}${outreachCta}
      
      Create a compelling, personalized message that addresses their potential needs.

${senderBlock}${intelligenceBlock}${personalContextBlock}`;

    // ── Phase 26 — multi-model orchestration ──
    // Replaces the hardcoded single Z-AI chat call (same rationale as AI
    // analysis above). The FIRST successful model slot's output becomes
    // the generated message; partial success is preserved.
    const orchestration = await orchestrateAIAction({
      actionType: 'ai_outreach',
      basePrompt: prompt,
      config,
      context: {
        executionId: context.executionId,
        workflowId: context.workflowId,
        leadId: context.leadId,
        stepName: context.stepName,
        userId: context.userId,
      },
    });

    if (!orchestration.success) {
      return {
        success: false,
        error: `AI outreach failed: ${orchestration.error ?? 'no model produced output'}`,
      };
    }

    const generatedMessage = applySenderSignature(
      orchestration.primaryContent,
      senderProfile
    );

    // Create outreach message record
    const message = await db.outreachMessage.create({
      data: {
        leadId: context.leadId,
        userId: context.userId,
        channel: outreachChannel,
        direction: 'outbound',
        subject: outreachChannel === 'email' ? `Re: ${lead.businessName}` : null,
        content: generatedMessage,
        status: 'draft',
        generatedByAI: true,
      },
    });

    return {
      success: true,
      output: {
        messageId: message.id,
        channel: outreachChannel,
        generatedMessage,
        model: orchestration.primaryModel ?? 'default',
        provider: orchestration.primaryProvider,
        orchestration: orchestration.summary,
        personalization: intelligence
          ? {
              profileId: intelligence.businessProfile?.id ?? null,
              profileSource: intelligence.businessProfile?.source ?? 'none',
              leadNiche: intelligence.lead.niche,
              leadGeography: intelligence.lead.geography,
              signalCount: intelligence.lead.signals.length,
            }
          : null,
      },
      creditsUsed: 5,
    };
  } catch (error) {
    return {
      success: false,
      error: `AI outreach failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
    };
  }
}

/** The workflow's own Business Profile association (Tier-2 precedence),
 * loaded lazily and cached per execution in the action context's
 * triggerData to avoid repeated lookups inside one run. */
async function workflowProfileId(context: ActionContext): Promise<string | null> {
  try {
    const wf = await db.workflowDefinition.findUnique({
      where: { id: context.workflowId },
      select: { profileId: true },
    });
    return wf?.profileId ?? null;
  } catch {
    return null;
  }
}

async function executeMoveLeadStage(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  // Accept both config shapes that legitimately exist in the system:
  // the workflow builder stores targetStage, the AI workflow generator
  // (and legacy steps) store stage. Same fallback the legacy executor uses.
  const targetStage = config.targetStage || config.stage;

  if (!context.leadId) {
    return { success: false, error: 'Move lead stage requires a lead context' };
  }

  if (!targetStage) {
    return { success: false, error: 'Target stage is required' };
  }

  const result = await moveLeadToStage(
    context.leadId,
    String(targetStage),
    context.userId
  );

  return {
    success: result.success,
    output: {
      leadId: result.leadId,
      fromStage: result.fromStage,
      toStage: result.toStage,
    },
    error: result.error,
    creditsUsed: 1,
  };
}

async function executeUpdateTags(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  // Accept both config shapes that legitimately exist in the system:
  // the builder/AI generator may store `tags` (array), `tag` (single string)
  // or a comma-separated string — the saved definition is the truth.
  const rawTags = config.tags ?? config.tag;
  const tags: string[] = Array.isArray(rawTags)
    ? rawTags.map(String).map((t) => t.trim()).filter(Boolean)
    : typeof rawTags === 'string' && rawTags.trim()
      ? rawTags.split(',').map((t) => t.trim()).filter(Boolean)
      : [];

  if (!context.leadId) {
    return { success: false, error: 'Update tags requires a lead context' };
  }

  if (tags.length === 0) {
    return { success: false, error: 'Tags array is required' };
  }

  const tagsResolution = await resolveLeadForExecution(context.userId, context.leadId, {
    select: { tags: true },
  });

  if (!tagsResolution.ok) {
    return { success: false, error: 'Lead not found' };
  }
  const lead = tagsResolution.lead;

  let currentTags: string[] = [];
  try {
    currentTags = JSON.parse(lead.tags || '[]');
  } catch {
    currentTags = [];
  }

  // 'action' (add | remove | set) is optional config — the builder and
  // templates never set it, so 'add' is the default. (This previously
  // referenced an undefined bare identifier `action`, which threw
  // ReferenceError and failed every add_tag/update_tags step.)
  const tagAction = String(config.action || 'add');
  let newTags: string[];

  if (tagAction === 'add') {
    newTags = [...new Set([...currentTags, ...tags.map(String)])];
  } else if (tagAction === 'remove') {
    newTags = currentTags.filter(t => !tags.map(String).includes(t));
  } else {
    newTags = tags.map(String);
  }

  await db.lead.update({
    where: { id: context.leadId },
    data: { tags: JSON.stringify(newTags) },
  });

  return {
    success: true,
    output: { previousTags: currentTags, newTags, action: tagAction },
    creditsUsed: 1,
  };
}

async function executeCreateNotification(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const { title, message, type, actionUrl } = config;

  if (!title || !message) {
    return { success: false, error: 'Notification requires title and message' };
  }

  const notification = await db.notification.create({
    data: {
      userId: context.userId,
      type: String(type || 'workflow'),
      title: resolveTemplate(String(title), context),
      message: resolveTemplate(String(message), context),
      actionUrl: actionUrl ? String(actionUrl) : null,
      deliveredVia: 'in_app',
    },
  });

  return {
    success: true,
    output: { notificationId: notification.id },
    creditsUsed: 1,
  };
}

async function executeWaitDelay(
  config: Record<string, unknown>,
  _context: ActionContext
): Promise<ActionResult> {
  const { duration, unit } = config;

  if (!duration) {
    return { success: false, error: 'Delay requires a duration' };
  }

  const durationNum = Number(duration);
  const delayUnit = String(unit || 'minutes');

  // Convert to milliseconds
  let delayMs: number;
  switch (delayUnit) {
    case 'seconds': delayMs = durationNum * 1000; break;
    case 'minutes': delayMs = durationNum * 60 * 1000; break;
    case 'hours': delayMs = durationNum * 60 * 60 * 1000; break;
    case 'days': delayMs = durationNum * 24 * 60 * 60 * 1000; break;
    default: delayMs = durationNum * 60 * 1000; break;
  }

  return {
    success: true,
    output: { delayMs, duration: durationNum, unit: delayUnit },
    creditsUsed: 0,
  };
}

async function executeConditionalBranch(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const { field, operator, value, trueBranch, falseBranch } = config;

  if (!field || !operator) {
    return { success: false, error: 'Conditional branch requires field and operator' };
  }

  // Get the field value from context
  let fieldValue: unknown;
  if (field === 'leadStage' && context.leadId) {
    const lead = await db.lead.findUnique({
      where: { id: context.leadId },
      select: { stage: true },
    });
    fieldValue = lead?.stage;
  } else if (field === 'leadScore' && context.leadId) {
    const lead = await db.lead.findUnique({
      where: { id: context.leadId },
      select: { conversionScore: true },
    });
    fieldValue = lead?.conversionScore;
  } else if (field === 'triggerData') {
    fieldValue = context.triggerData?.[String(field)];
  } else if (context.previousOutputs) {
    fieldValue = context.previousOutputs[String(field)];
  } else {
    fieldValue = context.triggerData?.[String(field)];
  }

  // Evaluate condition
  let conditionMet = false;
  const compareValue = value;

  switch (operator) {
    case 'eq': case '==': conditionMet = fieldValue == compareValue; break;
    case 'neq': case '!=': conditionMet = fieldValue != compareValue; break;
    case 'gt': case '>': conditionMet = Number(fieldValue) > Number(compareValue); break;
    case 'gte': case '>=': conditionMet = Number(fieldValue) >= Number(compareValue); break;
    case 'lt': case '<': conditionMet = Number(fieldValue) < Number(compareValue); break;
    case 'lte': case '<=': conditionMet = Number(fieldValue) <= Number(compareValue); break;
    case 'contains': conditionMet = String(fieldValue).includes(String(compareValue)); break;
    case 'not_contains': conditionMet = !String(fieldValue).includes(String(compareValue)); break;
    case 'in': conditionMet = String(compareValue).split(',').map(s => s.trim()).includes(String(fieldValue)); break;
    case 'not_in': conditionMet = !String(compareValue).split(',').map(s => s.trim()).includes(String(fieldValue)); break;
    default: conditionMet = false;
  }

  return {
    success: true,
    output: {
      conditionMet,
      branch: conditionMet ? (trueBranch || 'true') : (falseBranch || 'false'),
      fieldValue,
      operator,
      compareValue,
    },
    creditsUsed: 0,
  };
}

async function executeWebhookCall(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const { url, method, headers, body, params } = config;

  // ── Pre-flight URL validation (Oct 2026 incident fix) ────────────
  // A placeholder/malformed URL (https://api.example.com/…) previously
  // went straight to fetch and failed with the opaque "fetch failed".
  // Validate BEFORE any network I/O and fail with actionable guidance.
  const check = validateWebhookUrl(url);
  if (!check.valid) {
    return { success: false, error: `Webhook call failed: ${check.error}` };
  }
  const target = check.url!;

  // ── Request construction ─────────────────────────────────────────
  const httpMethod = String(method || 'POST').toUpperCase();
  if (!isValidWebhookMethod(httpMethod)) {
    return { success: false, error: `Webhook call failed: unsupported HTTP method "${httpMethod}"` };
  }
  // GET/HEAD must NOT carry a body (fetch rejects it). The step's `params`
  // object is merged into the query string instead — the natural shape for
  // search-style endpoints (url + params + method GET).
  if (!methodAllowsBody(httpMethod) && params && typeof params === 'object' && !Array.isArray(params)) {
    for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
      if (value !== undefined && value !== null) {
        target.searchParams.set(key, String(value));
      }
    }
  }

  // ── Bounded per-call timeout ─────────────────────────────────────
  const timeoutMs = webhookTimeoutMs(config);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  // Phase 6 resilience: per-host circuit breaker
  const hostKey = `webhook:${target.hostname}`;
  const webhookBreaker = getCircuitBreaker(hostKey, {
    failureThreshold: 5,
    cooldownMs: 60_000,
    timeoutMs: timeoutMs + 1000,
  });

  try {
    const response = await webhookBreaker.exec(() =>
      fetch(target.toString(), {
        method: httpMethod,
        headers: {
          'Content-Type': 'application/json',
          ...((headers && typeof headers === 'object' ? headers : {}) as Record<string, string>),
        },
        ...(methodAllowsBody(httpMethod)
          ? {
              body: JSON.stringify(
                body
                  ? {
                      ...((typeof body === 'object' ? body : {}) as Record<string, unknown>),
                      workflowId: context.workflowId,
                      executionId: context.executionId,
                      leadId: context.leadId,
                      triggerData: context.triggerData,
                    }
                  : {
                      workflowId: context.workflowId,
                      executionId: context.executionId,
                      leadId: context.leadId,
                      triggerData: context.triggerData,
                    }
              ),
            }
          : {}),
        signal: controller.signal,
      })
    );

    let responseBody: unknown;
    try {
      responseBody = await response.json();
    } catch {
      responseBody = await response.text();
    }

    return {
      success: response.ok,
      output: {
        statusCode: response.status,
        body: responseBody,
      },
      error: response.ok ? undefined : `Webhook returned ${response.status}`,
      creditsUsed: 1,
    };
  } catch (error) {
    // ── Real cause surfacing + breaker-open handling ───────────────
    if (error instanceof BreakerOpenError) {
      return {
        success: false,
        error:
          `Webhook call skipped: circuit breaker for "${target.hostname}" is open ` +
          `(cooldown ${Math.round(error.retryAfterMs / 1000)}s remaining). ` +
          `The endpoint has failed 5 consecutive times — temporarily suspending calls to avoid cascading timeouts.`,
      };
    }
    return {
      success: false,
      error: `Webhook call failed: ${describeWebhookFetchError(error, timeoutMs)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function executeExportData(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const { format, dataType, filters } = config;

  if (!dataType) {
    return { success: false, error: 'Export requires a data type' };
  }

  // For now, create a data export record
  const exportRecord = await db.dataExport.create({
    data: {
      userId: context.userId,
      exportType: String(dataType),
      type: String(format || 'csv'),
      status: 'pending',
    },
  });

  return {
    success: true,
    output: {
      exportId: exportRecord.id,
      format: format || 'csv',
      dataType,
    },
    creditsUsed: 3,
  };
}

async function executeScoreLead(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  if (!context.leadId) {
    return { success: false, error: 'Score lead requires a lead context' };
  }

  try {
    const resolution = await resolveLeadForExecution(context.userId, context.leadId);
    if (!resolution.ok) {
      return { success: false, error: 'Lead not found' };
    }
    const lead = resolution.lead;

    const prompt = `Score this lead on a scale of 0-100 for sales conversion potential:
      Business: ${lead.businessName}
      Niche: ${lead.niche || 'Unknown'}
      Current stage: ${lead.stage}
      Reply score: ${lead.replyScore}
      Conversion score: ${lead.conversionScore}
      
      Return ONLY a number between 0-100.`;

    // ── Phase 26 — multi-model orchestration (replaces hardcoded Z-AI chat) ──
    const orchestration = await orchestrateAIAction({
      actionType: 'score_lead',
      basePrompt: prompt,
      config,
      context: {
        executionId: context.executionId,
        workflowId: context.workflowId,
        leadId: context.leadId,
        stepName: context.stepName,
        userId: context.userId,
      },
    });

    if (!orchestration.success) {
      return {
        success: false,
        error: `Score lead failed: ${orchestration.error ?? 'no model produced output'}`,
      };
    }

    const scoreText = (orchestration.primaryContent || '0').trim();
    const score = Math.min(100, Math.max(0, parseInt(scoreText.replace(/[^0-9]/g, ''), 10) || 0));

    // Update lead scores
    await db.lead.update({
      where: { id: context.leadId },
      data: { conversionScore: score },
    });

    // Create score record
    await db.leadScore.create({
      data: {
        leadId: context.leadId,
        scoreType: 'conversion',
        score,
        explanation: scoreText,
      },
    });

    return {
      success: true,
      output: {
        leadId: context.leadId,
        score,
        explanation: scoreText,
        model: orchestration.primaryModel ?? 'default',
        provider: orchestration.primaryProvider,
        orchestration: orchestration.summary,
      },
      creditsUsed: 5,
    };
  } catch (error) {
    return {
      success: false,
      error: `Score lead failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
    };
  }
}

async function executeAddNote(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const { content, pinned } = config;

  if (!context.leadId) {
    return { success: false, error: 'Add note requires a lead context' };
  }

  // Content policy: an explicit non-empty note is used as-is (with template
  // resolution). A missing/empty note is NO LONGER a hard failure — every
  // creation path (AI-generate, builder, editor) can produce contentless
  // add_note steps, and failing the whole run with "Note content is
  // required" made normal workflows un-executable at their final step.
  // Instead we derive an informative note from the trusted execution context.
  const explicitContent = typeof content === 'string' ? content.trim() : '';
  const finalContent = explicitContent || (await buildContextualNoteContent(context));

  if (!finalContent) {
    // Derivation itself failed — fail honestly rather than write junk.
    return { success: false, error: 'Note content is required' };
  }

  const note = await db.leadNote.create({
    data: {
      leadId: context.leadId,
      userId: context.userId,
      content: resolveTemplate(finalContent, context),
      pinned: Boolean(pinned),
    },
  });

  return {
    success: true,
    output: { noteId: note.id },
    creditsUsed: 1,
  };
}

/**
 * Build a meaningful note from the trusted execution context when a step was
 * saved without explicit content. Labels come from owner-scoped lookups (the
 * caller's own lead + workflow), never from user-supplied free text, so the
 * note cannot be poisoned and stays honest about what actually ran.
 */
async function buildContextualNoteContent(context: ActionContext): Promise<string> {
  let leadLabel = `lead ${context.leadId}`;
  let stageLabel = '';
  try {
    const resolved = await resolveLeadForExecution(context.userId, context.leadId, {
      select: { businessName: true, stage: true },
    });
    if (resolved.ok) {
      if (resolved.lead.businessName) leadLabel = resolved.lead.businessName;
      if (resolved.lead.stage) stageLabel = ` (stage: ${resolved.lead.stage})`;
    }
  } catch {
    // fall through to the generic label above
  }

  let workflowName = 'workflow';
  try {
    const wf = await db.workflowDefinition.findUnique({
      where: { id: context.workflowId },
      select: { name: true },
    });
    if (wf?.name) workflowName = wf.name;
  } catch {
    // keep the generic label
  }

  const stamp = new Date().toISOString();
  return `Activity recorded by workflow "${workflowName}" on ${leadLabel}${stageLabel} — execution ${context.executionId} at ${stamp}`;
}

async function executeNotifyLowCredits(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const user = await db.user.findUnique({
    where: { id: context.userId },
    select: { credits: true, name: true, email: true },
  });

  if (!user) {
    return { success: false, error: 'User not found' };
  }

  const threshold = Number(config.threshold) || 10;

  if (user.credits > threshold) {
    return {
      success: true,
      output: { skipped: true, reason: `Credits (${user.credits}) above threshold (${threshold})` },
      creditsUsed: 0,
    };
  }

  // Create notification
  await db.notification.create({
    data: {
      userId: context.userId,
      type: 'credit_low',
      title: 'Low Credit Warning',
      message: `You have ${user.credits} credits remaining. Consider upgrading your plan or purchasing additional credits.`,
      deliveredVia: 'in_app',
      metadata: JSON.stringify({ credits: user.credits, threshold }),
    },
  });

  // Also send email if configured
  if (user.email) {
    await sendEmail({
      to: user.email,
      subject: 'Low Credit Warning — AcquisitionOS',
      html: `<p>Hi ${user.name || 'there'},</p><p>You have <strong>${user.credits}</strong> credits remaining.</p>`,
      text: `Hi ${user.name || 'there'}, You have ${user.credits} credits remaining.`,
    });
  }

  return {
    success: true,
    output: { credits: user.credits, threshold },
    creditsUsed: 0,
  };
}

async function executeNotifyTrialEnding(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const user = await db.user.findUnique({
    where: { id: context.userId },
    select: { isTrial: true, trialEndsAt: true, name: true, email: true, plan: true },
  });

  if (!user || !user.isTrial || !user.trialEndsAt) {
    return {
      success: true,
      output: { skipped: true, reason: 'Not on trial or no trial end date' },
      creditsUsed: 0,
    };
  }

  const daysUntilExpiry = Math.ceil(
    (user.trialEndsAt.getTime() - Date.now()) / (1000 * 60 * 60 * 24)
  );

  const notifyThreshold = Number(config.daysThreshold) || 3;

  if (daysUntilExpiry > notifyThreshold) {
    return {
      success: true,
      output: { skipped: true, reason: `Trial ends in ${daysUntilExpiry} days (threshold: ${notifyThreshold})` },
      creditsUsed: 0,
    };
  }

  // Create notification
  await db.notification.create({
    data: {
      userId: context.userId,
      type: 'trial_ending',
      title: 'Trial Ending Soon',
      message: `Your ${user.plan} plan trial ends in ${daysUntilExpiry} day(s). Upgrade to keep access to all features.`,
      deliveredVia: 'in_app',
      metadata: JSON.stringify({ daysUntilExpiry, trialEndsAt: user.trialEndsAt }),
    },
  });

  return {
    success: true,
    output: { daysUntilExpiry, trialEndsAt: user.trialEndsAt },
    creditsUsed: 0,
  };
}

// ===== TEMPLATE VARIABLE RESOLVER =====

function resolveTemplate(template: string, context: ActionContext): string {
  let resolved = template;

  // Replace common variables
  const replacements: Record<string, string> = {
    '{{leadId}}': context.leadId || '',
    '{{workflowId}}': context.workflowId,
    '{{executionId}}': context.executionId,
    '{{userId}}': context.userId,
  };

  // Add trigger data variables
  if (context.triggerData) {
    for (const [key, value] of Object.entries(context.triggerData)) {
      replacements[`{{trigger.${key}}}`] = String(value ?? '');
    }
  }

  // Add previous output variables
  if (context.previousOutputs) {
    for (const [key, value] of Object.entries(context.previousOutputs)) {
      replacements[`{{output.${key}}}`] = String(value ?? '');
    }
  }

  for (const [placeholder, value] of Object.entries(replacements)) {
    resolved = resolved.replace(new RegExp(escapeRegExp(placeholder), 'g'), value);
  }

  return resolved;
}

function escapeRegExp(string: string): string {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ═══════════════════════════════════════════════════════════════════
// Phase 26 v3 — Decision K: Workflow → Agent integration.
//
// A workflow step with actionType='agent.run' invokes an AI agent to
// perform autonomous reasoning + tool calls. The agent runs to
// completion (or pause/timeout) before the workflow continues to the
// next step.
//
// Config fields:
//   - agentId: string (required) — the Agent.id to invoke
//   - initialPrompt: string (optional) — task description for this run
//   - leadId: string (optional) — scoped to a lead (passed via context)
// ═══════════════════════════════════════════════════════════════════

async function executeAgentRun(
  config: Record<string, unknown>,
  context: ActionContext
): Promise<ActionResult> {
  const agentId = config.agentId as string | undefined;
  if (!agentId) {
    return { success: false, error: 'agentId is required for agent.run action' };
  }
  const initialPrompt = config.initialPrompt as string | undefined;
  const leadId = (config.leadId as string | undefined) || context.leadId || null;

  // Dynamically import to avoid circular deps with the orchestrator.
  const { runAgent } = await import('@/lib/ai/agent-runtime');

  const result = await runAgent({
    agentId,
    userId: context.userId,
    triggerSource: `workflow:${context.executionId || 'unknown'}`,
    initialPrompt,
    executionId: context.executionId,
    runId: context.runId,
    leadId: leadId || undefined,
    isCancelled: async () => {
      // Probe the workflow execution status — if it's been cancelled,
      // the agent should stop. The runtime checks this between iterations.
      if (!context.executionId) return false;
      try {
        const { db } = await import('@/lib/db');
        const exec = await db.workflowExecution.findUnique({
          where: { id: context.executionId },
          select: { status: true },
        });
        return exec?.status === 'cancelled' || exec?.status === 'paused';
      } catch { return false; }
    },
  });

  if (result.status === 'completed') {
    return {
      success: true,
      message: `Agent run ${result.runId} completed: ${result.iterationsUsed} iterations, ${result.toolsCalled} tool calls, ${result.tokensUsed} tokens`,
      output: {
        agentRunId: result.runId,
        iterationsUsed: result.iterationsUsed,
        toolsCalled: result.toolsCalled,
        tokensUsed: result.tokensUsed,
        finalAnswer: result.finalAnswer,
      },
    };
  }
  if (result.status === 'paused_awaiting_approval') {
    return {
      success: true, // not a failure — the workflow step completed by pausing
      message: `Agent run ${result.runId} paused awaiting approval: ${result.error}`,
      output: { agentRunId: result.runId, status: result.status },
    };
  }
  return {
    success: false,
    error: `Agent run ${result.runId} ${result.status}: ${result.error || 'no error detail'}`,
    output: { agentRunId: result.runId, status: result.status },
  };
}
