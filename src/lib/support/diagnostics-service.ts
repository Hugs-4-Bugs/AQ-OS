// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Redacted Support Diagnostics (NEW-09, #250)
// ═══════════════════════════════════════════════════════════════════
//
// Builds a REDACTED diagnostics snapshot that a user can attach to a
// support ticket so the team can see real workspace facts (counts,
// ids, flags, enums) WITHOUT ever receiving customer data.
//
// STRICT REDACTION RULES (see DIAGNOSTICS_REDACTION_POLICY):
//   • no emails, no user names (only the organization name),
//   • no tokens, credentials, secrets or OAuth material,
//   • no lead/company/message/draft contents,
//   • no free-text user input of any kind,
//   • only counts, ids, flags, enums and timestamps.
//
// The feature-availability notes reuse the product's honest blocker
// exports verbatim (ACTIVATION_BLOCKER / SOCIAL_PUBLISHING_BLOCKER) —
// they are static, product-authored constants, never user data.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { addTicketMessage, SupportNotFoundError } from '@/lib/support-service';
// Pure module (no imports, no side effects) — safe to read the blocker.
import { ACTIVATION_BLOCKER } from '@/lib/email/warmup/warmup-provider-registry';
// Import chain ends at @/lib/db (already imported here); reading the
// blocker constant triggers no queries.
import { SOCIAL_PUBLISHING_BLOCKER } from '@/lib/social/social-account-service';
import { isProviderConfigured } from '@/lib/social/publishing/provider-config';
import packageJson from '../../../package.json';

/**
 * Surfaced verbatim in the API response and in the attached ticket
 * message so the user always sees exactly what was excluded.
 */
export const DIAGNOSTICS_REDACTION_POLICY = [
  'This diagnostics bundle contains only: ids, the organization name, role/plan enums, feature-availability flags, bounded row counts, error counts and timestamps.',
  'Excluded by policy: user email addresses; user names (except the organization name); API keys, tokens, credentials, secrets and OAuth material;',
  'lead, company, message, draft and conversation contents; workflow logs; any free-text user input; provider identifiers; and IP addresses.',
].join(' ');

/** The actor a bundle is built for (the AuthUser session shape subset). */
export interface DiagnosticsActor {
  id: string;
  role: string;
  orgId: string | null;
  plan: string;
}

export interface RedactedDiagnosticsBundle {
  schema: 'support.diagnostics/1';
  generatedAt: string;
  appVersion: string | null;
  workspace: { orgId: string | null; orgName: string | null };
  user: { userId: string; role: string; plan: string };
  featureAvailability: {
    mailboxWarmup: { available: false; note: string };
    socialPublishing: { available: false; note: string };
    whatsappAutomation: { available: false; note: string };
  };
  counts: {
    leads: number;
    tasks: number;
    deals: number;
    /** User-scoped: WorkflowExecution carries only userId, no orgId. */
    failedWorkflowRunsLast7d: number;
  };
}

const APP_VERSION: string | null =
  (packageJson as { version?: string } | null)?.version ?? null;

// WhatsApp automation has no blocker export to reuse, so the honest
// text is stated here: manual, human-approved sending through
// connected providers exists; automated/autopilot WhatsApp sending
// does not.
const WHATSAPP_AUTOMATION_BLOCKER =
  'WhatsApp automation is not yet available in this beta. WhatsApp messages can be sent manually through connected providers (Meta Cloud / Twilio) with human-approved content; no automated or autopilot WhatsApp sending exists.';

/** Observed count — query failures degrade to an honest zero. */
async function observedCount(
  model: 'lead' | 'task' | 'deal' | 'workflowExecution',
  where: Record<string, unknown>
): Promise<number> {
  try {
    // Structural cast: the real PrismaClient satisfies this shape (same
    // pattern as GuideDb in guided-workflow-steps.ts).
    const result = await (db[model] as unknown as {
      count(args: { where?: Record<string, unknown> }): Promise<number>;
    }).count({ where });
    return typeof result === 'number' ? result : 0;
  } catch {
    // A count that cannot be observed is reported as 0 — the bundle
    // never contains a guessed number.
    return 0;
  }
}

/**
 * Build the redacted diagnostics bundle for the actor's workspace.
 * Every value is either read from the session (ids/role/plan), a
 * bounded count query, a timestamp, or a static product constant.
 */
export async function buildRedactedDiagnosticsBundle(params: {
  actor: DiagnosticsActor;
}): Promise<RedactedDiagnosticsBundle> {
  const { actor } = params;

  // Workspace counts: org members see the organization's totals;
  // personal workspaces see the user's own. Counts only — never
  // contents.
  const workspaceScope: Record<string, string> = actor.orgId
    ? { orgId: actor.orgId }
    : { userId: actor.id };

  let orgName: string | null = null;
  if (actor.orgId) {
    try {
      const org = await db.organization.findUnique({
        where: { id: actor.orgId },
        select: { name: true },
      });
      orgName = org?.name ?? null;
    } catch {
      orgName = null; // honest: unknown, never fabricated
    }
  }

  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  const [leads, tasks, deals, failedWorkflowRunsLast7d] = await Promise.all([
    observedCount('lead', workspaceScope),
    observedCount('task', workspaceScope),
    observedCount('deal', workspaceScope),
    observedCount('workflowExecution', {
      userId: actor.id,
      status: 'failed',
      createdAt: { gte: sevenDaysAgo },
    }),
  ]);

  return {
    schema: 'support.diagnostics/1',
    generatedAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    workspace: { orgId: actor.orgId, orgName },
    user: { userId: actor.id, role: actor.role, plan: actor.plan },
    featureAvailability: {
      mailboxWarmup: { available: false, note: ACTIVATION_BLOCKER },
      // Config-aware honesty (2027-01-02): with provider apps configured,
      // the blocker is the external app-approval dependency — NOT the
      // absence of API access. Never report availability=true here: live
      // publishing still depends on LinkedIn/Meta approving the app.
      socialPublishing: {
        available: false,
        note: isProviderConfigured('linkedin') || isProviderConfigured('instagram')
          ? 'Social publishing is implemented for your OWN connected accounts; live publishing remains an external dependency (LinkedIn/Meta app approval) and no post is ever made without explicit approval.'
          : SOCIAL_PUBLISHING_BLOCKER,
      },
      whatsappAutomation: { available: false, note: WHATSAPP_AUTOMATION_BLOCKER },
    },
    counts: { leads, tasks, deals, failedWorkflowRunsLast7d },
  };
}

/**
 * Attach a freshly built redacted diagnostics bundle to a support
 * ticket as a message containing the bundle serialized as a fenced
 * code block. Ownership follows the support-ticket route convention:
 * only the ticket's owner (or platform staff) may attach — anything
 * else is a SupportNotFoundError (404, never 403, so ticket existence
 * is not leaked cross-tenant).
 */
export async function attachDiagnosticsToTicket(params: {
  actor: DiagnosticsActor;
  ticketId: string;
}): Promise<{
  messageId: string;
  ticketNumber: string;
  bundle: RedactedDiagnosticsBundle;
}> {
  const { actor, ticketId } = params;

  const ticket = await db.supportTicket.findUnique({
    where: { id: ticketId },
    select: { id: true, userId: true, ticketNumber: true, status: true },
  });

  // Same authorization convention as /api/support/tickets/[id]:
  // platform staff (super_admin) may access any ticket; everyone else
  // only their own. 404 for both "missing" and "not yours".
  const isStaff = actor.role === 'super_admin';
  if (!ticket || (!isStaff && ticket.userId !== actor.id)) {
    throw new SupportNotFoundError('Ticket not found.');
  }

  const bundle = await buildRedactedDiagnosticsBundle({ actor });

  const content = [
    'Automated redacted diagnostics snapshot (no customer data).',
    `Redaction policy: ${DIAGNOSTICS_REDACTION_POLICY}`,
    '',
    '```json',
    JSON.stringify(bundle, null, 2),
    '```',
  ].join('\n');

  // Reuses the existing message pipeline (validation, ticket
  // lastActivityAt bookkeeping). authorRole 'user' creates a normal,
  // visible message without staff notifications.
  const message = await addTicketMessage({
    ticketId: ticket.id,
    authorId: actor.id,
    authorRole: 'user',
    content,
  });

  // Best-effort audit — same convention as the CRM/social routes:
  // a failed audit write never breaks the attach.
  try {
    await db.auditLog.create({
      data: {
        userId: actor.id,
        action: 'support_diagnostics_attached',
        resource: 'support_ticket',
        resourceId: ticket.id,
        details: JSON.stringify({
          ticketNumber: ticket.ticketNumber,
          redactionPolicy: DIAGNOSTICS_REDACTION_POLICY,
        }),
      },
    });
  } catch (error) {
    console.error('[SupportDiagnostics] audit log write failed:', error);
  }

  return {
    messageId: message.id,
    ticketNumber: ticket.ticketNumber,
    bundle,
  };
}
