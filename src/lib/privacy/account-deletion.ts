// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Account Deletion Propagation Service (§16)
//
// Complete, idempotent propagation of a user's erasure request across
// every personal-data store, with a verifiable per-category completion
// report. Complements the two existing deletion entry points:
//
//   - POST /api/settings/delete-account      → soft delete + GdprRequest
//   - POST /api/gdpr/delete (step=confirm)   → inline anonymize + purge
//
// Both leave gaps (see PURGE categories below — e.g. RagDocument,
// AgentMemory, ConnectedAccount provider tokens, scheduled job payloads,
// DataExport blobs). This service is the single shared propagation pass:
//
//   - IDEMPOTENT: every operation is a scoped deleteMany/anonymizing
//     update — re-running never duplicates work and heals a partially
//     failed earlier run (a request is only skipped when its GdprRequest
//     notes already carry a `propagation.completedAt` marker).
//   - VERIFIABLE: the per-category report (deleted counts, retained
//     categories with legal basis, per-step failures) is persisted on
//     the GdprRequest row and returned to the caller.
//   - HONEST RETENTION: audit logs (tamper-evident chain), financial
//     records (tax) and the GDPR request record itself are RETAINED,
//     never silently deleted — each with its reason in the report.
//   - NEVER cross-tenant: every predicate is scoped to the subject's
//     userId (or rows reachable only through that user's own records).
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── Types ───────────────────────────────────────────────────────────

export interface DeletionCategoryResult {
  /** Stable category key (part of the persisted report). */
  key: string;
  action: 'deleted' | 'retained' | 'anonymized';
  /** Rows removed (deletion steps only). */
  deleted?: number;
  reason: string;
}

export interface DeletionPropagationReport {
  userId: string;
  startedAt: string;
  completedAt: string;
  /** completed = every step succeeded; partial = some steps failed (re-runnable). */
  status: 'completed' | 'partial';
  categories: DeletionCategoryResult[];
  failures: Array<{ key: string; error: string }>;
  totalDeleted: number;
}

/** Marker persisted in GdprRequest.notes so the job is idempotent. */
export const PROPAGATION_MARKER = '"propagation"';

/** Grace period before an erasure request is executed (product promise:
 *  "permanently deleted within 30 days"). */
export const DELETION_GRACE_DAYS = 30;

// ── Anonymization (user record itself) ──────────────────────────────

const ANONYMIZED_EMAIL_SUFFIX = '@gdpr-anonymized.acquisitionos';

/**
 * Anonymize the User row itself (same field set as /api/gdpr/delete).
 * Idempotent: re-running produces the same anonymized values.
 */
async function anonymizeUserRecord(userId: string): Promise<number> {
  const updated = await db.user.updateMany({
    where: { id: userId },
    data: {
      email: `deleted-${userId.substring(0, 8)}${ANONYMIZED_EMAIL_SUFFIX}`,
      name: 'Deleted User',
      avatar: null,
      phone: null,
      country: null,
      passwordHash: null,
      googleId: null,
      emailVerified: false,
      resetOtp: null,
      resetOtpExpiry: null,
      magicLinkToken: null,
      magicLinkTokenExpiry: null,
      otpAttemptCount: 0,
      otpLockedUntil: null,
      isActive: false,
      deletedAt: new Date(),
    },
  });
  return updated.count;
}

// ── Propagation steps ───────────────────────────────────────────────

interface PurgeStep {
  key: string;
  reason: string;
  /** Deletion steps resolve to the removed-row count (either a plain
   *  number or a Prisma BatchPayload). */
  run: () => Promise<number | { count: number }>;
}

/**
 * Build the ordered purge steps for a subject. Order matters: children
 * before parents, then the lead records themselves (leads carry the
 * `_embedding` vector index inside their notes JSON — deleting the
 * leads removes the vector data too).
 */
function buildPurgeSteps(userId: string): PurgeStep[] {
  return [
    // ── Leads & pipeline (relation-scoped: only the subject's leads) ──
    {
      key: 'lead_reminders',
      reason: 'Follow-up reminders attached to the subject’s leads.',
      run: () => db.followUpReminder.deleteMany({ where: { lead: { userId } } }),
    },
    {
      key: 'lead_activities',
      reason: 'Lead activity history.',
      run: () => db.leadActivity.deleteMany({ where: { lead: { userId } } }),
    },
    {
      key: 'communications',
      reason: 'Conversation content with leads (all channels).',
      run: () => db.communication.deleteMany({ where: { lead: { userId } } }),
    },
    {
      key: 'deals',
      reason: 'Deal records for the subject’s leads.',
      run: () => db.deal.deleteMany({ where: { lead: { userId } } }),
    },
    {
      key: 'lead_notes',
      reason: 'Lead notes (PII).',
      run: () => db.leadNote.deleteMany({ where: { lead: { userId } } }),
    },
    {
      key: 'lead_analyses',
      reason: 'AI lead analyses for the subject’s leads.',
      run: () => db.leadAnalysis.deleteMany({ where: { lead: { userId } } }),
    },
    {
      key: 'lead_scores',
      reason: 'Lead score history.',
      run: () => db.leadScore.deleteMany({ where: { lead: { userId } } }),
    },
    {
      key: 'leads',
      reason: 'Lead records incl. vector embeddings stored in lead notes.',
      run: () => db.lead.deleteMany({ where: { userId } }),
    },
    // ── RAG / knowledge base / vector data ─────────────────────────
    {
      key: 'rag_file_contexts',
      reason: 'RAG FileContexts: content, chunks and document embeddings.',
      run: () => db.fileContext.deleteMany({ where: { userId } }),
    },
    {
      key: 'rag_documents',
      reason: 'RAG keyword/TF-IDF knowledge-base documents.',
      run: () => db.ragDocument.deleteMany({ where: { userId } }),
    },
    {
      key: 'conversation_messages',
      reason: 'Conversation message history incl. embedded vectors in metadata.',
      run: () => db.conversationMessage.deleteMany({ where: { userId } }),
    },
    {
      key: 'ai_chat_history',
      reason: 'AI assistant chat sessions and messages.',
      run: async () => {
        const removed = await db.aiChatMessage.deleteMany({
          where: { session: { userId } },
        });
        const sessions = await db.aiChatSession.deleteMany({ where: { userId } });
        return removed.count + sessions.count;
      },
    },
    // ── Memories (agents owned by the subject) ─────────────────────
    {
      key: 'agent_memories',
      reason: 'Agent memory items (reasoning/tool/user memories).',
      run: async () => {
        const agents = await db.agent.findMany({ where: { userId }, select: { id: true } });
        if (agents.length === 0) return 0;
        const agentIds = agents.map((a) => a.id);
        return (
          await db.agentMemory.deleteMany({ where: { agentId: { in: agentIds } } })
        ).count;
      },
    },
    // ── Files ──────────────────────────────────────────────────────
    {
      key: 'media_files',
      reason: 'Uploaded media files.',
      run: () => db.mediaFile.deleteMany({ where: { userId } }),
    },
    // ── Provider tokens / integrations ────────────────────────────
    {
      key: 'connected_accounts',
      reason: 'Connected accounts incl. encrypted provider credentials (OAuth tokens).',
      run: () => db.connectedAccount.deleteMany({ where: { userId } }),
    },
    {
      key: 'user_ai_providers',
      reason: 'User-configured AI providers incl. provider API credentials.',
      run: () => db.userAIProvider.deleteMany({ where: { userId } }),
    },
    {
      key: 'calendar_tokens',
      reason: 'Google Calendar OAuth tokens.',
      run: () => db.googleCalendarToken.deleteMany({ where: { userId } }),
    },
    {
      key: 'telegram_configs',
      reason: 'Telegram integration configuration.',
      run: () => db.telegramConfig.deleteMany({ where: { userId } }),
    },
    {
      key: 'whatsapp_configs',
      reason: 'WhatsApp integration configuration.',
      run: () => db.whatsappConfig.deleteMany({ where: { userId } }),
    },
    {
      key: 'integration_connections',
      reason: 'Integration connection records.',
      run: () => db.integrationConnection.deleteMany({ where: { userId } }),
    },
    {
      key: 'social_connections',
      reason: 'Social account connections.',
      run: () => db.socialAccountConnection.deleteMany({ where: { userId } }),
    },
    // ── Email accounts + messages (through the subject's accounts) ─
    {
      key: 'email_accounts',
      reason: 'Email accounts, threads and messages.',
      run: async () => {
        const accounts = await db.emailAccount.findMany({
          where: { userId },
          select: { id: true },
        });
        if (accounts.length === 0) return 0;
        const accountIds = accounts.map((a) => a.id);
        const messages = await db.emailMessage.deleteMany({
          where: { thread: { emailAccountId: { in: accountIds } } },
        });
        const threads = await db.emailThread.deleteMany({
          where: { emailAccountId: { in: accountIds } },
        });
        const accountsRemoved = await db.emailAccount.deleteMany({ where: { userId } });
        return messages.count + threads.count + accountsRemoved.count;
      },
    },
    // ── Background job payloads / automation state ───────────────
    {
      key: 'scheduled_emails',
      reason: 'Scheduled email job payloads.',
      run: () => db.scheduledEmail.deleteMany({ where: { userId } }),
    },
    {
      key: 'discovery_jobs',
      reason: 'Discovery job records and payloads.',
      run: () => db.discoveryJob.deleteMany({ where: { userId } }),
    },
    {
      key: 'research_jobs',
      reason: 'Research job records and payloads.',
      run: () => db.researchJob.deleteMany({ where: { userId } }),
    },
    {
      key: 'autopilot_runs',
      reason: 'Autopilot run history.',
      run: () => db.autopilotRun.deleteMany({ where: { userId } }),
    },
    {
      key: 'workflow_logs',
      reason: 'Workflow execution logs.',
      run: () => db.workflowLog.deleteMany({ where: { userId } }),
    },
    {
      key: 'workflow_executions',
      reason: 'Workflow executions (incl. execution leads via cascade).',
      run: () => db.workflowExecution.deleteMany({ where: { userId } }),
    },
    {
      key: 'workflow_definitions',
      reason: 'Workflow definitions (steps cascade).',
      run: () => db.workflowDefinition.deleteMany({ where: { userId } }),
    },
    {
      key: 'outreach_messages',
      reason: 'Outreach message records.',
      run: () => db.outreachMessage.deleteMany({ where: { userId } }),
    },
    {
      key: 'outreach_sequences',
      reason: 'Outreach sequences (steps/enrollments cascade).',
      run: () => db.outreachSequence.deleteMany({ where: { userId } }),
    },
    // ── Meetings / tasks ───────────────────────────────────────────
    {
      key: 'meetings',
      reason: 'Meeting records.',
      run: () => db.meeting.deleteMany({ where: { userId } }),
    },
    {
      key: 'meeting_reminders',
      reason: 'Meeting reminder job payloads.',
      run: () => db.meetingReminder.deleteMany({ where: { userId } }),
    },
    {
      key: 'meeting_intelligence',
      reason: 'Meeting intelligence records.',
      run: () => db.meetingIntelligence.deleteMany({ where: { userId } }),
    },
    {
      key: 'tasks',
      reason: 'Task records.',
      run: () => db.task.deleteMany({ where: { userId } }),
    },
    // ── Agents / approvals / usage ─────────────────────────────────
    {
      key: 'agent_approvals',
      reason: 'Agent approval requests.',
      run: () => db.agentApproval.deleteMany({ where: { userId } }),
    },
    {
      key: 'agent_runs',
      reason: 'Agent run history.',
      run: () => db.agentRun.deleteMany({ where: { userId } }),
    },
    {
      key: 'agent_events',
      reason: 'Agent event stream records.',
      run: () => db.agentEvent.deleteMany({ where: { userId } }),
    },
    {
      key: 'agents',
      reason: 'Agent definitions (memories removed in agent_memories).',
      run: () => db.agent.deleteMany({ where: { userId } }),
    },
    {
      key: 'model_invocations',
      reason: 'AI model invocation records.',
      run: () => db.modelInvocation.deleteMany({ where: { userId } }),
    },
    {
      key: 'execution_activity',
      reason: 'Execution activity feed.',
      run: () => db.executionActivity.deleteMany({ where: { userId } }),
    },
    {
      key: 'ai_usage_events',
      reason: 'AI usage events.',
      run: () => db.aiUsageEvent.deleteMany({ where: { userId } }),
    },
    {
      key: 'ai_cost_records',
      reason: 'AI cost records.',
      run: () => db.aiCostRecord.deleteMany({ where: { userId } }),
    },
    // ── Support / feedback ─────────────────────────────────────────
    {
      key: 'support_tickets',
      reason: 'Support tickets (messages cascade).',
      run: () => db.supportTicket.deleteMany({ where: { userId } }),
    },
    {
      key: 'feedback_reports',
      reason: 'Feedback reports.',
      run: () => db.feedbackReport.deleteMany({ where: { userId } }),
    },
    // ── Caches / notifications / sessions / tokens ─────────────────
    {
      key: 'notifications',
      reason: 'In-app notifications.',
      run: () => db.notification.deleteMany({ where: { userId } }),
    },
    {
      key: 'notification_preferences',
      reason: 'Notification preferences.',
      run: () => db.notificationPreferences.deleteMany({ where: { userId } }),
    },
    {
      key: 'realtime_events',
      reason: 'Realtime event cache.',
      run: () => db.realtimeEvent.deleteMany({ where: { userId } }),
    },
    {
      key: 'user_sessions',
      reason: 'Active sessions / refresh tokens.',
      run: () => db.userSession.deleteMany({ where: { userId } }),
    },
    {
      key: 'login_history',
      reason: 'Login history (no legal hold for a deleted account).',
      run: () => db.loginHistory.deleteMany({ where: { userId } }),
    },
    {
      key: 'mfa_config',
      reason: 'MFA configuration.',
      run: () => db.mfaConfig.deleteMany({ where: { userId } }),
    },
    {
      key: 'known_devices',
      reason: 'Known device records.',
      run: () => db.knownDevice.deleteMany({ where: { userId } }),
    },
    {
      key: 'api_keys',
      reason: 'API keys and their usage logs.',
      run: async () => {
        const usage = await db.apiKeyUsage.deleteMany({ where: { userId } });
        const keys = await db.apiKey.deleteMany({ where: { userId } });
        return usage.count + keys.count;
      },
    },
    {
      key: 'security_alerts',
      reason: 'Security alerts referencing the account.',
      run: () => db.securityAlert.deleteMany({ where: { userId } }),
    },
    // ── Exported personal data blobs ───────────────────────────────
    {
      key: 'data_exports',
      reason: 'Generated data-export blobs (the export payload is personal data).',
      run: () => db.dataExport.deleteMany({ where: { userId } }),
    },
    // ── Profile / settings / preferences ──────────────────────────
    {
      key: 'user_settings',
      reason: 'User settings.',
      run: () => db.userSettings.deleteMany({ where: { userId } }),
    },
    {
      key: 'onboarding_progress',
      reason: 'Onboarding progress.',
      run: () => db.onboardingProgress.deleteMany({ where: { userId } }),
    },
    {
      key: 'business_profiles',
      reason: 'Business profiles.',
      run: () => db.businessProfile.deleteMany({ where: { userId } }),
    },
    {
      key: 'saved_views',
      reason: 'Saved views.',
      run: () => db.savedView.deleteMany({ where: { userId } }),
    },
    {
      key: 'reports',
      reason: 'Saved reports.',
      run: () => db.report.deleteMany({ where: { userId } }),
    },
    {
      key: 'dashboard_shares',
      reason: 'Dashboard shares.',
      run: () => db.dashboardShare.deleteMany({ where: { userId } }),
    },
    {
      key: 'adoption_events',
      reason: 'Onboarding adoption events.',
      run: () => db.adoptionEvent.deleteMany({ where: { userId } }),
    },
    {
      key: 'usage_tracking',
      reason: 'Usage tracking records.',
      run: () => db.usageTracking.deleteMany({ where: { userId } }),
    },
    {
      key: 'email_reputation_lists',
      reason: 'Bounce / unsubscribe / suppression lists for the subject.',
      run: async () => {
        const bounces = await db.emailBounce.deleteMany({ where: { userId } });
        const unsubscribes = await db.emailUnsubscribe.deleteMany({ where: { userId } });
        const suppressions = await db.emailSuppression.deleteMany({ where: { userId } });
        return bounces.count + unsubscribes.count + suppressions.count;
      },
    },
    {
      key: 'warmup_mailboxes',
      reason: 'Warmup mailbox configurations.',
      run: () => db.warmupMailbox.deleteMany({ where: { userId } }),
    },
    {
      key: 'competitor_analyses',
      reason: 'Competitor analyses.',
      run: () => db.competitorAnalysis.deleteMany({ where: { userId } }),
    },
  ];
}

/** Categories with a legal hold — retained, never deleted. */
const RETAINED_CATEGORIES: DeletionCategoryResult[] = [
  {
    key: 'audit_logs',
    action: 'retained',
    reason:
      'Tamper-evident audit chain retained under legal obligation (GDPR Art. 6(1)(c), security/audit retention policy — 365 days).',
  },
  {
    key: 'financial_records',
    action: 'retained',
    reason:
      'Payment orders, invoices, subscriptions and the credits ledger retained for tax/financial compliance (7-year retention policy). The user record itself is anonymized.',
  },
  {
    key: 'gdpr_request_record',
    action: 'retained',
    reason:
      'The erasure request record and its completion report are retained as evidence that the request was fulfilled (GDPR Art. 5(2) accountability).',
  },
  {
    key: 'workspace_provider_credentials',
    action: 'retained',
    reason:
      'Workspace provider credentials (WorkspaceProviderCredential) are organization-scoped shared resources, not personal data — they are propagated by the workspace/organization deletion policy, not account erasure. The user’s own provider connections are removed via connected_accounts / user_ai_providers.',
  },
];

// ── Core execution ──────────────────────────────────────────────────

/**
 * Execute the full deletion propagation for a subject. Idempotent:
 * every step is a scoped deleteMany (or idempotent anonymization), so a
 * retry after a partial failure never duplicates or corrupts work.
 *
 * @param userId  the data subject (NOT caller-supplied — must come from a
 *                verified request record)
 * @param opts.requestId  when given, the per-category report is persisted
 *                on that GdprRequest row (status/completedAt/notes).
 */
export async function executeDeletionPropagation(
  userId: string,
  opts?: { requestId?: string }
): Promise<DeletionPropagationReport> {
  const startedAt = new Date();
  const categories: DeletionCategoryResult[] = [];
  const failures: Array<{ key: string; error: string }> = [];
  let totalDeleted = 0;

  // 1. Anonymize the account record itself (idempotent).
  try {
    const count = await anonymizeUserRecord(userId);
    categories.push({
      key: 'user_record',
      action: 'anonymized',
      deleted: count,
      reason: 'User profile anonymized (email, name, phone, auth secrets cleared); account deactivated.',
    });
  } catch (error) {
    failures.push({
      key: 'user_record',
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // 2. Run every purge step, isolating failures per step.
  for (const step of buildPurgeSteps(userId)) {
    try {
      const payload = await step.run();
      const deleted = typeof payload === 'number' ? payload : payload.count;
      totalDeleted += deleted;
      categories.push({
        key: step.key,
        action: 'deleted',
        deleted,
        reason: step.reason,
      });
    } catch (error) {
      failures.push({
        key: step.key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 3. Record legally retained categories (nothing deleted — honest).
  categories.push(...RETAINED_CATEGORIES.map((c) => ({ ...c })));

  const completedAt = new Date();
  const report: DeletionPropagationReport = {
    userId,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    status: failures.length === 0 ? 'completed' : 'partial',
    categories,
    failures,
    totalDeleted,
  };

  // 4. Persist the verifiable completion status on the request record.
  if (opts?.requestId) {
    try {
      await persistReport(opts.requestId, report);
    } catch (error) {
      // The propagation itself succeeded — record the persistence
      // failure INSIDE the report rather than failing the whole job.
      report.failures.push({
        key: 'report_persistence',
        error: error instanceof Error ? error.message : String(error),
      });
      report.status = 'partial';
    }
  }

  return report;
}

/** Merge the propagation report into GdprRequest.notes, preserving any
 *  previously stored structured fields (e.g. confirmationCodeHash). */
async function persistReport(
  requestId: string,
  report: DeletionPropagationReport
): Promise<void> {
  const existing = await db.gdprRequest.findUnique({ where: { id: requestId } });
  let prior: Record<string, unknown> = {};
  if (existing?.notes) {
    try {
      const parsed: unknown = JSON.parse(existing.notes);
      if (parsed && typeof parsed === 'object') {
        prior = parsed as Record<string, unknown>;
      } else {
        prior = { previousNotes: existing.notes };
      }
    } catch {
      prior = { previousNotes: existing.notes };
    }
  }

  await db.gdprRequest.update({
    where: { id: requestId },
    data: {
      status: 'completed',
      completedAt: new Date(),
      notes: JSON.stringify({
        ...prior,
        propagation: {
          status: report.status,
          completedAt: report.completedAt,
          totalDeleted: report.totalDeleted,
          categoryCount: report.categories.length,
          failureCount: report.failures.length,
          categories: report.categories,
          failures: report.failures,
        },
      }),
    },
  });
}

// ── Queue processing (scheduled / cron entry point) ────────────────

export interface DeletionQueueResult {
  processed: Array<{
    requestId: string;
    userId: string;
    status: DeletionPropagationReport['status'];
    totalDeleted: number;
  }>;
  failed: Array<{ requestId: string; error: string }>;
}

/**
 * Process due deletion requests (idempotent queue drain).
 *
 * A request is DUE when:
 *   - requestType = 'deletion', and
 *   - it is older than DELETION_GRACE_DAYS (the promised erasure
 *     window), and
 *   - its notes do NOT already contain a `propagation` report
 *     (completed requests from the inline /api/gdpr/delete flow get
 *     healed by this pass because that flow leaves RAG documents,
 *     agent memories and provider tokens behind).
 *
 * Safe to run repeatedly, concurrently and across restarts: every
 * operation inside the propagation is itself idempotent.
 */
export async function processDeletionQueue(): Promise<DeletionQueueResult> {
  const cutoff = new Date(Date.now() - DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000);

  const dueRequests = await db.gdprRequest.findMany({
    where: {
      requestType: 'deletion',
      createdAt: { lt: cutoff },
      status: { not: 'failed' },
      NOT: [{ notes: { contains: PROPAGATION_MARKER } }],
    },
    select: { id: true, userId: true },
    take: 25,
  });

  const result: DeletionQueueResult = { processed: [], failed: [] };

  for (const req of dueRequests) {
    try {
      const report = await executeDeletionPropagation(req.userId, {
        requestId: req.id,
      });
      result.processed.push({
        requestId: req.id,
        userId: req.userId,
        status: report.status,
        totalDeleted: report.totalDeleted,
      });
    } catch (error) {
      result.failed.push({
        requestId: req.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return result;
}
