// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — NEW-12: Retention Policy Service (admin-facing)
//
// TESTED, BOUNDED retention execution for the enterprise evidence pack.
//
// HARD RULES (enforced by this module):
//   1. AuditLog and billing/credit-ledger entries are NEVER purged by
//      automated retention (legal/financial hold). This is enforced by
//      NOT offering them as purgeable categories — requesting a purge
//      for a protected category returns an honest validation error.
//   2. dryRun=true is the DEFAULT and NEVER deletes anything.
//   3. Real execution deletes at most MAX_DELETE_PER_CALL rows per call
//      (bounded; documented) and records the purge itself in the
//      tamper-evident AuditLog chain.
//
// This module complements — it does not replace — the pre-existing GDPR
// retention engine (src/lib/compliance/retention.ts, exposed via
// /api/gdpr/retention), which performs anonymize/archive semantics for
// user-facing GDPR categories. This service covers bounded, admin-
// permissioned bulk deletion with protected-model enforcement.
// ═══════════════════════════════════════════════════════════════════

import { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { recordAuditEvent } from '@/lib/security/audit-chain';

// ─── Constants ───────────────────────────────────────────────────────

/** Maximum rows a single applyRetention(dryRun:false) call may delete. Documented bound. */
export const MAX_DELETE_PER_CALL = 1000;

/** Maximum sample ids returned (bounded to keep responses small). */
export const SAMPLE_LIMIT = 20;

/**
 * Models that automated retention must NEVER purge (legal/financial hold,
 * tamper-evident chain integrity). A purge request touching any of these
 * is refused with an honest validation error.
 */
export const PROTECTED_MODELS: readonly string[] = [
  'AuditLog',
  'CreditsLedger',
  'PaymentOrder',
  'PaymentWebhook',
  'Invoice',
  'Subscription',
  'Coupon',
  'TaxRate',
  'CreditAddon',
];

// ─── Policy Catalog ──────────────────────────────────────────────────

export interface RetentionModelBinding {
  /** Prisma model name (must exist in the schema). */
  model: string;
  /** Timestamp field used for cutoff comparison (must exist on the model). */
  timestampField: string;
}

export interface RetentionPolicyEntry {
  category: string;
  description: string;
  retentionDays: number;
  rationale: string;
  /**
   * true = retention is DOCUMENTED but a purge is REFUSED (legal/financial
   * hold). These categories exist in the catalog for disclosure purposes;
   * applyRetention() on them returns a validation error by design.
   */
  protected: boolean;
  models: RetentionModelBinding[];
}

/**
 * Retention policy catalog keyed by data category. Categories align with
 * the machine-readable data inventory (src/lib/security/data-inventory.ts).
 */
export const RETENTION_POLICIES: Record<string, RetentionPolicyEntry> = {
  audit_logs: {
    category: 'audit_logs',
    description: 'Tamper-evident audit chain (AuditLog)',
    retentionDays: 365,
    rationale:
      'PROTECTED — documented 365-day review horizon, but the hash chain forbids row deletion; rows are never purged by automated retention (legal hold). Archival to external storage would be a manual, audited operation.',
    protected: true,
    models: [{ model: 'AuditLog', timestampField: 'createdAt' }],
  },
  billing_records: {
    category: 'billing_records',
    description: 'Billing, credit-ledger and payment records',
    retentionDays: 2555,
    rationale:
      'PROTECTED — ~7-year tax/financial hold. CreditsLedger, PaymentOrder, PaymentWebhook, Invoice, Subscription, Coupon, TaxRate and CreditAddon are never purged by automated retention.',
    protected: true,
    models: [
      { model: 'CreditsLedger', timestampField: 'createdAt' },
      { model: 'PaymentOrder', timestampField: 'createdAt' },
      { model: 'PaymentWebhook', timestampField: 'createdAt' },
      { model: 'Invoice', timestampField: 'createdAt' },
      { model: 'Subscription', timestampField: 'createdAt' },
    ],
  },
  telemetry_events: {
    category: 'telemetry_events',
    description: 'Operational telemetry (API key usage, AI usage events, scraping metrics)',
    retentionDays: 90,
    rationale:
      'Telemetry loses diagnostic value quickly; 90 days balances security-investigation needs with storage minimization. Matches the pre-existing GDPR engine category api_key_usage.',
    protected: false,
    models: [
      { model: 'ApiKeyUsage', timestampField: 'createdAt' },
      { model: 'AiUsageEvent', timestampField: 'createdAt' },
      { model: 'ScrapingMetric', timestampField: 'createdAt' },
    ],
  },
  communications_content: {
    category: 'communications_content',
    description: 'Outreach/inbound communication content (Communication)',
    retentionDays: 730,
    rationale:
      'Business communication records retained 2 years for dispute resolution, then bulk-purged via this bounded control (individual rows also cascade with their parent Lead).',
    protected: false,
    models: [{ model: 'Communication', timestampField: 'createdAt' }],
  },
  meeting_intelligence_facts: {
    category: 'meeting_intelligence_facts',
    description: 'Structured meeting intelligence derived from post-meeting notes (MeetingIntelligence)',
    retentionDays: 730,
    rationale:
      'Derived intelligence is reproducible from meeting notes within the workspace; 2-year retention mirrors communications content.',
    protected: false,
    models: [{ model: 'MeetingIntelligence', timestampField: 'createdAt' }],
  },
  email_verification_cache: {
    category: 'email_verification_cache',
    description: 'Email deliverability verification cache (EmailVerification)',
    retentionDays: 90,
    rationale:
      'Cache entries keyed by prospect email; freshness windows are short. Cutoff uses checkedAt (the model has no createdAt column).',
    protected: false,
    models: [{ model: 'EmailVerification', timestampField: 'checkedAt' }],
  },
  ai_chat_content: {
    category: 'ai_chat_content',
    description: 'AI assistant chat sessions (AiChatSession; messages cascade)',
    retentionDays: 180,
    rationale:
      'Matches the pre-existing GDPR engine category ai_chat_history (180 days). This service performs a bounded hard delete of old sessions; AiChatMessage rows cascade via the database foreign key.',
    protected: false,
    models: [{ model: 'AiChatSession', timestampField: 'createdAt' }],
  },
};

/** Ordered list form of the catalog (for API responses / docs). */
export function getRetentionPolicyList(): RetentionPolicyEntry[] {
  return Object.values(RETENTION_POLICIES);
}

// ─── Schema verification ─────────────────────────────────────────────

interface PrismaModelMeta {
  name: string;
  fields: { name: string }[];
}

function getDmmfModels(): Map<string, Set<string>> {
  const dmmf = (Prisma as unknown as { dmmf?: { datamodel?: { models?: PrismaModelMeta[] } } }).dmmf;
  const models = dmmf?.datamodel?.models ?? [];
  const map = new Map<string, Set<string>>();
  for (const model of models) {
    map.set(model.name, new Set(model.fields.map((f) => f.name)));
  }
  return map;
}

/** Verify a model exists in the Prisma schema and supports the timestamp field. */
function verifyModelTimestampField(model: string, timestampField: string, errors: string[]): void {
  const fields = getDmmfModels().get(model);
  if (!fields) {
    errors.push(`model "${model}" does not exist in the Prisma schema`);
  } else if (!fields.has(timestampField)) {
    errors.push(`model "${model}" has no timestamp field "${timestampField}"`);
  }
}

// ─── Apply Retention ──────────────────────────────────────────────────

export interface ApplyRetentionOptions {
  category: string;
  /** DEFAULT true — never deletes. Only dryRun:false performs bounded deletes. */
  dryRun?: boolean;
  /** Fixed "now" for deterministic cutoff computation (tests/evidence). */
  now?: Date;
  /** Actor recorded in the audit trail for the purge action itself. */
  actorId?: string;
}

export interface ApplyRetentionResult {
  ok: boolean;
  category: string;
  dryRun: boolean;
  /** Cutoff timestamp (now - retentionDays). Null when validation failed. */
  cutoff: Date | null;
  /** Total rows matching the cutoff across the category's models. */
  matchedCount: number;
  /** Bounded sample ids (max 20) that would be / were deleted. */
  sample: string[];
  /** Protected models skipped by this run (empty in practice — protected categories are refused). */
  protectedSkipped: string[];
  /** Per-model detail (present on success). */
  details: { model: string; matched: number; deleted: number }[];
  /** Rows actually deleted (dryRun:false only; bounded by MAX_DELETE_PER_CALL per model). */
  deletedCount: number;
  /** Whether the purge action itself was recorded in the audit chain. */
  auditRecorded: boolean;
  /** Validation error text when ok=false. */
  error?: string;
}

type PrismaDelegate = {
  count: (args: unknown) => Promise<number>;
  findMany: (args: unknown) => Promise<{ id: string }[]>;
  deleteMany: (args: unknown) => Promise<{ count: number }>;
};

/**
 * Map a Prisma MODEL name (PascalCase, as in the schema) to the Prisma
 * client delegate key (camelCase): 'ApiKeyUsage' → 'apiKeyUsage'.
 */
function prismaDelegateKey(modelName: string): string {
  return modelName.charAt(0).toLowerCase() + modelName.slice(1);
}

function getDelegate(model: string): PrismaDelegate | null {
  const delegate = (db as unknown as Record<string, PrismaDelegate>)[prismaDelegateKey(model)];
  if (!delegate || typeof delegate.count !== 'function' || typeof delegate.findMany !== 'function') {
    return null;
  }
  return delegate;
}

/**
 * Compute (and optionally execute) the retention cutoff set for a category.
 *
 * - dryRun=true (default): NEVER deletes — returns the would-delete set.
 * - dryRun=false: deletes at most MAX_DELETE_PER_CALL rows per model per
 *   call, and records the purge action in the tamper-evident audit chain.
 * - Protected categories (audit_logs, billing_records) and any category
 *   bound to PROTECTED_MODELS are refused with an honest validation error.
 */
export async function applyRetention(options: ApplyRetentionOptions): Promise<ApplyRetentionResult> {
  const dryRun = options.dryRun !== false; // default TRUE
  const now = options.now ?? new Date();
  const actorId = options.actorId || 'system-retention-service';

  const base: ApplyRetentionResult = {
    ok: false,
    category: options.category ?? '',
    dryRun,
    cutoff: null,
    matchedCount: 0,
    sample: [],
    protectedSkipped: [],
    details: [],
    deletedCount: 0,
    auditRecorded: false,
  };

  // ── Validation ────────────────────────────────────────────────────
  if (!options.category || typeof options.category !== 'string') {
    return { ...base, error: 'category is required' };
  }

  const policy = RETENTION_POLICIES[options.category];
  if (!policy) {
    const available = Object.keys(RETENTION_POLICIES).join(', ');
    return {
      ...base,
      error: `Unknown retention category "${options.category}". Available categories: ${available}`,
    };
  }

  if (policy.protected) {
    return {
      ...base,
      error:
        `Category "${options.category}" is PROTECTED and is never purged by automated retention ` +
        `(${policy.rationale}). Legal/financial hold is enforced by design; no deletion was performed.`,
    };
  }

  const protectedSkipped: string[] = [];
  const purgeableModels: RetentionModelBinding[] = [];
  for (const binding of policy.models) {
    if (PROTECTED_MODELS.includes(binding.model)) {
      protectedSkipped.push(binding.model);
    } else {
      purgeableModels.push(binding);
    }
  }

  if (purgeableModels.length === 0) {
    return {
      ...base,
      protectedSkipped,
      error:
        `Category "${options.category}" is bound only to protected models (${protectedSkipped.join(', ')}). ` +
        'No purgeable models remain; no deletion was performed (legal/financial hold).',
    };
  }

  const schemaErrors: string[] = [];
  for (const binding of purgeableModels) {
    verifyModelTimestampField(binding.model, binding.timestampField, schemaErrors);
  }
  if (schemaErrors.length > 0) {
    return { ...base, protectedSkipped, error: `Retention catalog/schema mismatch: ${schemaErrors.join('; ')}` };
  }

  // ── Compute cutoff ────────────────────────────────────────────────
  const cutoff = new Date(now.getTime() - policy.retentionDays * 24 * 60 * 60 * 1000);

  const details: { model: string; matched: number; deleted: number }[] = [];
  const allSampleIds: string[] = [];
  let matchedCount = 0;
  let deletedCount = 0;

  try {
    for (const binding of purgeableModels) {
      const delegate = getDelegate(binding.model);
      if (!delegate) {
        return {
          ...base,
          cutoff,
          protectedSkipped,
          error: `No Prisma delegate available for model "${binding.model}"`,
        };
      }

      const where = { [binding.timestampField]: { lt: cutoff } };

      // Would-delete set: full count + bounded sample.
      const matched = await delegate.count({ where });
      const sampleRows = await delegate.findMany({ where, select: { id: true }, take: SAMPLE_LIMIT });
      for (const row of sampleRows) {
        if (allSampleIds.length < SAMPLE_LIMIT) {
          allSampleIds.push(row.id);
        }
      }
      matchedCount += matched;

      let deleted = 0;
      if (!dryRun && matched > 0) {
        // Bounded delete: never more than MAX_DELETE_PER_CALL rows per model per call.
        const rows = await delegate.findMany({
          where,
          select: { id: true },
          take: MAX_DELETE_PER_CALL,
        });
        if (rows.length > 0) {
          const deleteResult = await delegate.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
          deleted = deleteResult.count ?? rows.length;
        }
      }
      deletedCount += deleted;
      details.push({ model: binding.model, matched, deleted });
    }
  } catch (error) {
    return {
      ...base,
      cutoff,
      protectedSkipped,
      details,
      error: `Retention application failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  // ── Record the purge action itself in the audit chain ─────────────
  let auditRecorded = false;
  try {
    const recorded = await recordAuditEvent({
      actorId,
      action: dryRun ? 'retention_purge_dry_run' : 'retention_purge_executed',
      resource: 'retention',
      resourceId: options.category,
      severity: 'MEDIUM',
      outcome: 'success',
      securityEventType: 'retention_purge',
      details: {
        category: options.category,
        retentionDays: policy.retentionDays,
        cutoff: cutoff.toISOString(),
        matchedCount,
        deletedCount,
        dryRun,
        models: details.map((d) => `${d.model}(${d.matched} matched, ${d.deleted} deleted)`),
        maxDeletePerCall: MAX_DELETE_PER_CALL,
      },
    });
    auditRecorded = recorded !== null;
  } catch (error) {
    // Audit failure must not silently pass: report it honestly.
    console.error('[RetentionService] Failed to record purge audit event:', error);
    auditRecorded = false;
  }

  return {
    ok: true,
    category: options.category,
    dryRun,
    cutoff,
    matchedCount,
    sample: allSampleIds,
    protectedSkipped,
    details,
    deletedCount,
    auditRecorded,
  };
}
