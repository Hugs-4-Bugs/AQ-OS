// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Custom Object Workflow Rule Service (NEW-11 S2, #255)
//
// Enterprise workflow rules over admin-defined custom objects:
// - DDL (create/update/delete rule) is OWNER/ADMIN-ONLY (same gate as
//   the object-definition service); members/viewers may LIST rules and
//   runs (read-all workspace convention).
// - Rule apiName is IMMUTABLE after creation (stable key) and unique
//   per object; core-model reserved words are rejected.
// - conditionFilters reuse the SAFE filter vocabulary from query.ts
//   (buildRecordFilters) — validated at DDL time against the object's
//   REAL field definitions, evaluated in memory at run time. No raw
//   SQL is ever built.
// - Action vocabulary (v1) is exactly: task, notification, webhook,
//   approval_request, email_draft. Outbound-MESSAGE actions are limited
//   to email_draft, which parks the run in awaiting_approval per
//   platform approval policy — there is NO autonomous send, ever.
//
// ACTION IMPLEMENTATION NOTES (honest adaptations):
// - task → the core Task model has NO `description` column and uses
//   `dueAt` (not `dueDate`). The action therefore creates
//   { userId: <scope owner>, orgId, leadId: null, title, dueAt: now +
//   dueInHours } and preserves the configured description ONLY in the
//   run's output detail (it is never silently dropped, never mis-stored).
// - notification → reuses createNotificationOnce from
//   @/lib/notification-service (dedupe key = run id, so a replayed run
//   cannot double-notify).
// - webhook → NEW-07's publishEvent accepts only the closed
//   WEBHOOK_EVENT_TYPES registry (lead/deal events), which this task
//   must not edit. Per the integration contract, the action enqueues
//   signed deliveries DIRECTLY (same WebhookDelivery row shape and
//   processDueDeliveries pipeline as publishEvent) with event type
//   `custom_object.record.workflow`. Implemented by a small local
//   helper in THIS file; event-emitters.ts is untouched.
// - email_draft → there is NO clean reusable server-side draft API for
//   custom-object context: gmail-delivery-service.createDraft requires
//   a connected Gmail account + explicit recipient and performs Gmail
//   network I/O; api.createGmailDraft is a browser fetch wrapper; the
//   workflow-actions draft executor is private and lead-bound. The
//   action therefore parks the run as awaiting_approval with
//   { draft_prepared: false, reason: 'no autonomous send — approval
//   gate' } and records subject/body in the run output for a human to
//   act on. NO SEND EVER.
//
// Engine guarantees (runRulesForRecord):
// - NEVER throws to the caller; every internal failure degrades to a
//   best-effort result or a 'failed' run row.
// - Loop guard: a write performed BY a workflow run (triggeredByRunId
//   set) never re-triggers any rule.
// - Cross-tenant records are silently-safe no-ops (scope verified
//   before any rule loads).
// - Per-rule daily rate cap (maxRunsPerDay) skips the rule without
//   creating a run row (audited once per skip).
//
// Every DDL transition and every completed run writes a best-effort
// AuditLog row (custom_object_workflow_rule_created/updated/deleted,
// custom_object_workflow_run_completed, custom_object_workflow_run_rate_limited).
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import {
  buildRecordFilters,
  type RecordFilter,
  type FilterableFieldDef,
} from '@/lib/custom-objects/query';

// ── Vocabulary ──────────────────────────────────────────────────────

export const WORKFLOW_TRIGGER_TYPES = [
  'record_created',
  'field_changed',
  'filter_matched',
] as const;
export type WorkflowTriggerType = (typeof WORKFLOW_TRIGGER_TYPES)[number];

export const WORKFLOW_RULE_API_NAME_REGEX = /^[a-z][a-z0-9_]{1,39}$/;

/**
 * apiNames reserved by core CRM models — same rationale as object
 * apiNames: a rule key must never collide with a core entity name.
 */
export const RESERVED_RULE_API_NAMES = [
  'lead',
  'leads',
  'company',
  'companies',
  'deal',
  'deals',
  'task',
  'tasks',
  'user',
  'users',
  'meeting',
  'meetings',
] as const;

/** The exact allowed v1 action types. */
export const WORKFLOW_ACTION_TYPES = [
  'task',
  'notification',
  'webhook',
  'approval_request',
  'email_draft',
] as const;
export type WorkflowActionType = (typeof WORKFLOW_ACTION_TYPES)[number];

export const MIN_MAX_RUNS_PER_DAY = 1;
export const MAX_MAX_RUNS_PER_DAY = 10_000;
export const MAX_RULE_LIST_RUNS_LIMIT = 100;
export const DEFAULT_RULE_LIST_RUNS_LIMIT = 20;

/** Event type used for NEW-07 webhook deliveries enqueued by the engine. */
export const WORKFLOW_WEBHOOK_EVENT_TYPE = 'custom_object.record.workflow';

export type WorkflowRuleResultCode =
  | 'validation'
  | 'not_found'
  | 'conflict'
  | 'forbidden'
  | 'invalid_input'
  | 'rate_limited';

export type WorkflowRuleResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: WorkflowRuleResultCode };

// ── Types ───────────────────────────────────────────────────────────

export interface WorkflowRuleAction {
  type: string;
  config: Record<string, unknown>;
}

export interface CreateWorkflowRuleInput {
  objectId: string;
  /** Workspace scope owner id (org owner for enterprise, the user for personal). */
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
  apiName: string;
  label: string;
  triggerType: string;
  /** JSON object or parsed object; for field_changed: { fieldApiName }. */
  triggerConfig?: unknown;
  /** JSON array string or parsed array of { field, op, value } (query.ts shape). */
  conditionFilters?: unknown;
  /** Ordered array of { type, config }. */
  actions?: unknown;
  isActive?: boolean;
  maxRunsPerDay?: number;
}

export interface UpdateWorkflowRuleInput {
  objectId: string;
  ruleId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
  label?: string;
  triggerType?: string;
  triggerConfig?: unknown;
  conditionFilters?: unknown;
  actions?: unknown;
  isActive?: boolean;
  maxRunsPerDay?: number;
  /** Never updatable — included so we can reject it honestly. */
  apiName?: string;
}

export interface ListWorkflowRunsInput {
  objectId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  ruleId?: string;
  limit?: number | string;
  offset?: number | string;
}

/** Parsed rule shape returned by every read path. */
export interface ParsedWorkflowRule {
  id: string;
  objectId: string;
  apiName: string;
  label: string;
  triggerType: string;
  triggerConfig: Record<string, unknown>;
  conditionFilters: RecordFilter[];
  actions: WorkflowRuleAction[];
  isActive: boolean;
  maxRunsPerDay: number;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface RunRulesForRecordInput {
  objectId: string;
  recordId: string;
  event: 'record_created' | 'record_updated';
  changedFields?: string[];
  /** Scope (not raw user): the workspace the write happened in. */
  actorScope: { userId: string; orgId: string | null };
  /** Loop guard: set when the write came from a workflow run. */
  triggeredByRunId?: string;
}

export interface WorkflowRunSummary {
  ruleId: string;
  status: string;
  runId: string;
}

export interface RunRulesForRecordResult {
  rulesEvaluated: number;
  runs: WorkflowRunSummary[];
  /** Rules that matched but were skipped (rate cap) — no run row exists. */
  skipped: Array<{ ruleId: string; reason: 'skipped_rate_cap' }>;
}

// ── Small helpers ───────────────────────────────────────────────────

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonArray(raw: string | null | undefined): unknown[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Parse a rule row's JSON string columns into the public shape. */
function parseRuleRow(rule: Record<string, unknown>): ParsedWorkflowRule {
  return {
    id: rule.id as string,
    objectId: rule.objectId as string,
    apiName: rule.apiName as string,
    label: rule.label as string,
    triggerType: rule.triggerType as string,
    triggerConfig: parseJsonObject(rule.triggerConfig as string | undefined),
    conditionFilters: parseJsonArray(rule.conditionFilters as string | undefined) as RecordFilter[],
    actions: parseJsonArray(rule.actions as string | undefined) as WorkflowRuleAction[],
    isActive: rule.isActive === true,
    maxRunsPerDay: rule.maxRunsPerDay as number,
    createdBy: rule.createdBy as string,
    createdAt: rule.createdAt as Date,
    updatedAt: rule.updatedAt as Date,
  };
}

/** Best-effort audit write (house convention: failures never block). */
async function writeAudit(entry: {
  userId: string;
  action: string;
  resource: string;
  resourceId?: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    await db.auditLog.create({
      data: {
        userId: entry.userId,
        action: entry.action,
        resource: entry.resource,
        resourceId: entry.resourceId ?? null,
        details: entry.details ? JSON.stringify(entry.details) : null,
      },
    });
  } catch {
    // Best-effort audit.
  }
}

/**
 * Rule-DLL permission gate — mirrors the object DDL gate:
 * enterprise scope → workspace owner/admin only; personal scope →
 * only the user themself (implicit owner).
 */
function assertRuleDdlPermission(input: {
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
}): { ok: true } | { ok: false; error: string; code: 'forbidden' } {
  if (input.orgId) {
    if (input.actorRole !== 'owner' && input.actorRole !== 'admin') {
      return {
        ok: false,
        error: 'Workflow rules can only be managed by workspace owners and admins.',
        code: 'forbidden',
      };
    }
    return { ok: true };
  }
  if (input.actorId !== input.userId) {
    return {
      ok: false,
      error: 'Personal workflow rules can only be managed by their owner.',
      code: 'forbidden',
    };
  }
  return { ok: true };
}

/** Tenant-scoped object + field-defs load (same pattern as record-service). */
async function loadObjectWithFields(params: {
  objectId: string;
  userId: string;
  orgId?: string | null;
}): Promise<
  | {
      ok: true;
      object: Record<string, unknown> & { id: string; isActive: boolean; apiName: string };
      fields: FilterableFieldDef[];
    }
  | { ok: false; error: string; code: 'not_found' }
> {
  const object = await db.customObject.findFirst({
    where: {
      id: params.objectId,
      userId: params.userId,
      orgId: params.orgId ?? null,
    },
  });
  if (!object) {
    return { ok: false, error: 'Custom object not found in this workspace.', code: 'not_found' };
  }
  const rawFields = await db.customObjectField.findMany({
    where: { objectId: (object as { id: string }).id },
    orderBy: { createdAt: 'asc' },
  });
  const fields: FilterableFieldDef[] = rawFields.map((f) => ({
    apiName: (f as { apiName: string }).apiName,
    fieldType: (f as { fieldType: string }).fieldType,
  }));
  return {
    ok: true,
    object: object as Record<string, unknown> & { id: string; isActive: boolean; apiName: string },
    fields,
  };
}

// ── Validation ───────────────────────────────────────────────────────

function asRecordFilterArray(raw: unknown): { ok: true; filters: RecordFilter[] } | { ok: false; error: string } {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'conditionFilters must be a JSON array of { field, op, value }.' };
    }
  }
  if (list === undefined || list === null) return { ok: true, filters: [] };
  if (!Array.isArray(list)) {
    return { ok: false, error: 'conditionFilters must be an array of { field, op, value }.' };
  }
  const filters: RecordFilter[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') {
      return { ok: false, error: 'Each condition filter must be an object with field, op and value.' };
    }
    const { field, op } = item as { field?: unknown; op?: unknown };
    if (typeof field !== 'string' || field.trim() === '') {
      return { ok: false, error: 'Each condition filter needs a field name.' };
    }
    if (typeof op !== 'string') {
      return { ok: false, error: 'Each condition filter needs an op.' };
    }
    filters.push(item as RecordFilter);
  }
  return { ok: true, filters };
}

function asTriggerConfig(raw: unknown): { ok: true; config: Record<string, unknown> } | { ok: false; error: string } {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'triggerConfig must be a JSON object.' };
    }
  }
  if (value === undefined || value === null) return { ok: true, config: {} };
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'triggerConfig must be a JSON object.' };
  }
  return { ok: true, config: value as Record<string, unknown> };
}

function asActionArray(raw: unknown): { ok: true; actions: WorkflowRuleAction[] } | { ok: false; error: string } {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'actions must be a JSON array of { type, config }.' };
    }
  }
  if (list === undefined || list === null) return { ok: true, actions: [] };
  if (!Array.isArray(list)) {
    return { ok: false, error: 'actions must be an ordered array of { type, config }.' };
  }
  const actions: WorkflowRuleAction[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') {
      return { ok: false, error: 'Each action must be an object with type and config.' };
    }
    const { type, config } = item as { type?: unknown; config?: unknown };
    if (typeof type !== 'string' || type.trim() === '') {
      return { ok: false, error: 'Each action needs a non-empty type.' };
    }
    actions.push({
      type,
      config: config && typeof config === 'object' && !Array.isArray(config)
        ? (config as Record<string, unknown>)
        : {},
    });
  }
  return { ok: true, actions };
}

function requireNonEmptyString(config: Record<string, unknown>, key: string, type: string): string | null {
  const value = config[key];
  if (typeof value !== 'string' || value.trim() === '') {
    return `Action "${type}" config requires a non-empty string "${key}".`;
  }
  return null;
}

/**
 * Validate the action list against the v1 vocabulary. Outbound-message
 * types beyond email_draft are rejected with the approval-policy
 * wording — that is a PRODUCT constraint, not an accident.
 */
function validateActions(actions: WorkflowRuleAction[]): string | null {
  for (const action of actions) {
    switch (action.type) {
      case 'task': {
        const titleError = requireNonEmptyString(action.config, 'title', 'task');
        if (titleError) return titleError;
        if (
          action.config.description !== undefined &&
          typeof action.config.description !== 'string'
        ) {
          return 'Action "task" config "description" must be a string.';
        }
        if (action.config.dueInHours !== undefined) {
          const n = Number(action.config.dueInHours);
          if (!Number.isFinite(n) || n < 0) {
            return 'Action "task" config "dueInHours" must be a non-negative finite number.';
          }
        }
        break;
      }
      case 'notification': {
        const titleError = requireNonEmptyString(action.config, 'title', 'notification');
        if (titleError) return titleError;
        const messageError = requireNonEmptyString(action.config, 'message', 'notification');
        if (messageError) return messageError;
        break;
      }
      case 'webhook': {
        const eventError = requireNonEmptyString(action.config, 'event', 'webhook');
        if (eventError) return eventError;
        break;
      }
      case 'approval_request': {
        const titleError = requireNonEmptyString(action.config, 'title', 'approval_request');
        if (titleError) return titleError;
        const messageError = requireNonEmptyString(action.config, 'message', 'approval_request');
        if (messageError) return messageError;
        break;
      }
      case 'email_draft': {
        const subjectError = requireNonEmptyString(action.config, 'subject', 'email_draft');
        if (subjectError) return subjectError;
        const bodyError = requireNonEmptyString(action.config, 'body', 'email_draft');
        if (bodyError) return bodyError;
        break;
      }
      default:
        return (
          `Unsupported action type "${action.type}". Allowed v1 action types are: ` +
          `${WORKFLOW_ACTION_TYPES.join(', ')}. Outbound-message actions are limited to ` +
          `"email_draft", which parks the run in awaiting_approval per platform ` +
          `approval policy — there is no autonomous send.`
        );
    }
  }
  return null;
}

/**
 * Full revalidation of one rule's trigger + conditions + actions
 * against the object's CURRENT field definitions. Used by createRule
 * AND updateRule (the merged effective rule), so a stored rule whose
 * field was removed is caught honestly on edit.
 */
function validateRuleSemantics(params: {
  fields: FilterableFieldDef[];
  triggerType: string;
  triggerConfig: Record<string, unknown>;
  conditionFilters: RecordFilter[];
  actions: WorkflowRuleAction[];
}): string | null {
  if (!(WORKFLOW_TRIGGER_TYPES as readonly string[]).includes(params.triggerType)) {
    return `triggerType must be one of ${WORKFLOW_TRIGGER_TYPES.join(', ')}.`;
  }

  if (params.triggerType === 'field_changed') {
    const fieldApiName = params.triggerConfig.fieldApiName;
    if (typeof fieldApiName !== 'string' || fieldApiName.trim() === '') {
      return 'triggerConfig.fieldApiName is required for field_changed rules.';
    }
    if (!params.fields.some((f) => f.apiName === fieldApiName)) {
      return (
        `triggerConfig.fieldApiName "${fieldApiName}" is not a defined field of this object. ` +
        `Defined fields: ${params.fields.map((f) => f.apiName).join(', ') || '(none)'}.`
      );
    }
  }

  if (params.conditionFilters.length > 0) {
    const built = buildRecordFilters(params.fields, params.conditionFilters);
    if (!built.ok) return built.error;
  }

  return validateActions(params.actions);
}

// ── Rule DDL ─────────────────────────────────────────────────────────

export async function createRule(
  input: CreateWorkflowRuleInput
): Promise<WorkflowRuleResult<{ rule: ParsedWorkflowRule }>> {
  const permission = assertRuleDdlPermission(input);
  if (!permission.ok) return permission;

  const loaded = await loadObjectWithFields(input);
  if (!loaded.ok) return loaded;
  if (!loaded.object.isActive) {
    return {
      ok: false,
      error: `Object "${loaded.object.apiName}" is archived — its workflow rules are read-only.`,
      code: 'validation',
    };
  }

  const label = (input.label ?? '').trim();
  if (!label) return { ok: false, error: 'label is required.', code: 'validation' };

  const apiName = (input.apiName ?? '').trim();
  if (!WORKFLOW_RULE_API_NAME_REGEX.test(apiName)) {
    return {
      ok: false,
      error: 'Rule apiName must match ^[a-z][a-z0-9_]{1,39}$ (lowercase letter first, then letters/digits/underscore, 2-40 chars).',
      code: 'validation',
    };
  }
  if ((RESERVED_RULE_API_NAMES as readonly string[]).includes(apiName)) {
    return {
      ok: false,
      error: `apiName "${apiName}" is reserved by a core CRM model. Choose a different key.`,
      code: 'validation',
    };
  }

  const existing = await db.customObjectWorkflowRule.findFirst({
    where: { objectId: loaded.object.id, apiName },
    select: { id: true },
  });
  if (existing) {
    return {
      ok: false,
      error: `A workflow rule with apiName "${apiName}" already exists for this object.`,
      code: 'conflict',
    };
  }

  const triggerConfig = asTriggerConfig(input.triggerConfig);
  if (!triggerConfig.ok) return { ok: false, error: triggerConfig.error, code: 'validation' };
  const conditionFilters = asRecordFilterArray(input.conditionFilters);
  if (!conditionFilters.ok) return { ok: false, error: conditionFilters.error, code: 'validation' };
  const actions = asActionArray(input.actions);
  if (!actions.ok) return { ok: false, error: actions.error, code: 'validation' };

  const semanticError = validateRuleSemantics({
    fields: loaded.fields,
    triggerType: input.triggerType,
    triggerConfig: triggerConfig.config,
    conditionFilters: conditionFilters.filters,
    actions: actions.actions,
  });
  if (semanticError) return { ok: false, error: semanticError, code: 'validation' };

  const maxRunsPerDay =
    input.maxRunsPerDay === undefined ? 100 : input.maxRunsPerDay;
  if (!Number.isInteger(maxRunsPerDay) || maxRunsPerDay < MIN_MAX_RUNS_PER_DAY || maxRunsPerDay > MAX_MAX_RUNS_PER_DAY) {
    return {
      ok: false,
      error: `maxRunsPerDay must be an integer between ${MIN_MAX_RUNS_PER_DAY} and ${MAX_MAX_RUNS_PER_DAY}.`,
      code: 'validation',
    };
  }

  const isActive = input.isActive === undefined ? true : input.isActive === true;

  const rule = await db.customObjectWorkflowRule.create({
    data: {
      objectId: loaded.object.id,
      apiName,
      label,
      triggerType: input.triggerType,
      triggerConfig: JSON.stringify(triggerConfig.config),
      conditionFilters: JSON.stringify(conditionFilters.filters),
      actions: JSON.stringify(actions.actions),
      isActive,
      maxRunsPerDay,
      createdBy: input.actorId,
    },
  });

  await writeAudit({
    userId: input.actorId,
    action: 'custom_object_workflow_rule_created',
    resource: 'custom_object_workflow_rule',
    resourceId: (rule as { id: string }).id,
    details: {
      objectId: loaded.object.id,
      orgId: input.orgId ?? null,
      apiName,
      triggerType: input.triggerType,
      actionCount: actions.actions.length,
      maxRunsPerDay,
      isActive,
    },
  });

  return { ok: true, rule: parseRuleRow(rule) };
}

export async function updateRule(
  input: UpdateWorkflowRuleInput
): Promise<WorkflowRuleResult<{ rule: ParsedWorkflowRule }>> {
  const permission = assertRuleDdlPermission(input);
  if (!permission.ok) return permission;

  const loaded = await loadObjectWithFields(input);
  if (!loaded.ok) return loaded;
  if (!loaded.object.isActive) {
    return {
      ok: false,
      error: `Object "${loaded.object.apiName}" is archived — its workflow rules are read-only.`,
      code: 'validation',
    };
  }

  const existing = await db.customObjectWorkflowRule.findFirst({
    where: { id: input.ruleId, objectId: loaded.object.id },
  });
  if (!existing) {
    return { ok: false, error: 'Workflow rule not found for this object.', code: 'not_found' };
  }

  if (input.apiName !== undefined && input.apiName !== (existing as { apiName: string }).apiName) {
    return {
      ok: false,
      error: 'Rule apiName is immutable after creation (it is the stable key). Update the label instead.',
      code: 'validation',
    };
  }

  // Merge the patch onto the stored rule, then re-validate the FULL
  // effective trigger/conditions/actions against current fields.
  const effective = {
    label:
      input.label !== undefined
        ? input.label.trim()
        : ((existing as { label: string }).label || ''),
    triggerType:
      input.triggerType !== undefined
        ? input.triggerType
        : (existing as { triggerType: string }).triggerType,
    triggerConfig:
      input.triggerConfig !== undefined
        ? asTriggerConfig(input.triggerConfig)
        : asTriggerConfig((existing as { triggerConfig: string }).triggerConfig),
    conditionFilters:
      input.conditionFilters !== undefined
        ? asRecordFilterArray(input.conditionFilters)
        : asRecordFilterArray((existing as { conditionFilters: string }).conditionFilters),
    actions:
      input.actions !== undefined
        ? asActionArray(input.actions)
        : asActionArray((existing as { actions: string }).actions),
    isActive:
      input.isActive !== undefined
        ? input.isActive === true
        : (existing as { isActive: boolean }).isActive === true,
    maxRunsPerDay:
      input.maxRunsPerDay !== undefined
        ? input.maxRunsPerDay
        : (existing as { maxRunsPerDay: number }).maxRunsPerDay,
  };

  if (!effective.label) {
    return { ok: false, error: 'label is required.', code: 'validation' };
  }
  if (!effective.triggerConfig.ok) return { ok: false, error: effective.triggerConfig.error, code: 'validation' };
  if (!effective.conditionFilters.ok) return { ok: false, error: effective.conditionFilters.error, code: 'validation' };
  if (!effective.actions.ok) return { ok: false, error: effective.actions.error, code: 'validation' };

  const semanticError = validateRuleSemantics({
    fields: loaded.fields,
    triggerType: effective.triggerType,
    triggerConfig: effective.triggerConfig.config,
    conditionFilters: effective.conditionFilters.filters,
    actions: effective.actions.actions,
  });
  if (semanticError) return { ok: false, error: semanticError, code: 'validation' };

  if (
    !Number.isInteger(effective.maxRunsPerDay) ||
    effective.maxRunsPerDay < MIN_MAX_RUNS_PER_DAY ||
    effective.maxRunsPerDay > MAX_MAX_RUNS_PER_DAY
  ) {
    return {
      ok: false,
      error: `maxRunsPerDay must be an integer between ${MIN_MAX_RUNS_PER_DAY} and ${MAX_MAX_RUNS_PER_DAY}.`,
      code: 'validation',
    };
  }

  const rule = await db.customObjectWorkflowRule.update({
    where: { id: (existing as { id: string }).id },
    data: {
      label: effective.label,
      triggerType: effective.triggerType,
      triggerConfig: JSON.stringify(effective.triggerConfig.config),
      conditionFilters: JSON.stringify(effective.conditionFilters.filters),
      actions: JSON.stringify(effective.actions.actions),
      isActive: effective.isActive,
      maxRunsPerDay: effective.maxRunsPerDay,
    },
  });

  await writeAudit({
    userId: input.actorId,
    action: 'custom_object_workflow_rule_updated',
    resource: 'custom_object_workflow_rule',
    resourceId: (existing as { id: string }).id,
    details: {
      objectId: loaded.object.id,
      apiName: (existing as { apiName: string }).apiName,
      isActive: effective.isActive,
      maxRunsPerDay: effective.maxRunsPerDay,
    },
  });

  return { ok: true, rule: parseRuleRow(rule) };
}

export async function deleteRule(input: {
  objectId: string;
  ruleId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
}): Promise<WorkflowRuleResult<{ deleted: true }>> {
  const permission = assertRuleDdlPermission(input);
  if (!permission.ok) return permission;

  const loaded = await loadObjectWithFields(input);
  if (!loaded.ok) return loaded;

  const existing = await db.customObjectWorkflowRule.findFirst({
    where: { id: input.ruleId, objectId: loaded.object.id },
  });
  if (!existing) {
    return { ok: false, error: 'Workflow rule not found for this object.', code: 'not_found' };
  }

  await db.customObjectWorkflowRule.delete({
    where: { id: (existing as { id: string }).id },
  });

  await writeAudit({
    userId: input.actorId,
    action: 'custom_object_workflow_rule_deleted',
    resource: 'custom_object_workflow_rule',
    resourceId: (existing as { id: string }).id,
    details: {
      objectId: loaded.object.id,
      apiName: (existing as { apiName: string }).apiName,
      // Historical run rows are PRESERVED (audit trail); they simply no
      // longer appear in per-object listings after the rule is gone.
    },
  });

  return { ok: true, deleted: true };
}

// ── Rule reads (workspace members) ───────────────────────────────────

export async function listRules(input: {
  objectId: string;
  userId: string;
  orgId?: string | null;
}): Promise<WorkflowRuleResult<{ rules: ParsedWorkflowRule[] }>> {
  const loaded = await loadObjectWithFields(input);
  if (!loaded.ok) return loaded;

  const rows = await db.customObjectWorkflowRule.findMany({
    where: { objectId: loaded.object.id },
    orderBy: { createdAt: 'asc' },
  });
  return { ok: true, rules: rows.map((r) => parseRuleRow(r)) };
}

export async function getRule(input: {
  objectId: string;
  ruleId: string;
  userId: string;
  orgId?: string | null;
}): Promise<WorkflowRuleResult<{ rule: ParsedWorkflowRule }>> {
  const loaded = await loadObjectWithFields(input);
  if (!loaded.ok) return loaded;

  const rule = await db.customObjectWorkflowRule.findFirst({
    where: { id: input.ruleId, objectId: loaded.object.id },
  });
  if (!rule) {
    return { ok: false, error: 'Workflow rule not found for this object.', code: 'not_found' };
  }
  return { ok: true, rule: parseRuleRow(rule) };
}

export async function listRuns(
  input: ListWorkflowRunsInput
): Promise<WorkflowRuleResult<{ runs: Record<string, unknown>[]; total: number; limit: number; offset: number }>> {
  const loaded = await loadObjectWithFields(input);
  if (!loaded.ok) return loaded;

  // Runs carry only ruleId — the object's rules define the visible set.
  const rules = await db.customObjectWorkflowRule.findMany({
    where: { objectId: loaded.object.id },
    select: { id: true },
  });
  const ruleIds = rules.map((r) => (r as { id: string }).id);

  const limit = clampLimit(input.limit, MAX_RULE_LIST_RUNS_LIMIT, DEFAULT_RULE_LIST_RUNS_LIMIT);
  const offset = clampOffset(input.offset);

  // A ruleId filter must belong to THIS object (no cross-object reads).
  if (input.ruleId && !ruleIds.includes(input.ruleId)) {
    return { ok: false, error: 'Workflow rule not found for this object.', code: 'not_found' };
  }

  const where = input.ruleId
    ? { ruleId: input.ruleId }
    : { ruleId: { in: ruleIds } }; // empty `in` matches nothing — correct

  const [rows, total] = await Promise.all([
    db.customObjectWorkflowRun.findMany({
      where,
      orderBy: { startedAt: 'desc' },
      skip: offset,
      take: limit,
    }),
    db.customObjectWorkflowRun.count({ where }),
  ]);

  const runs = rows.map((row) => ({
    ...(row as Record<string, unknown>),
    output: parseRunOutput((row as { output?: string | null }).output),
  }));

  return { ok: true, runs, total, limit, offset };
}

function clampLimit(raw: unknown, max: number, fallback: number): number {
  const parsed = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(parsed)));
}

function clampOffset(raw: unknown): number {
  const parsed = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.floor(parsed);
}

function parseRunOutput(raw: string | null | undefined): unknown[] {
  const parsed = parseJsonArray(raw);
  return parsed;
}

// ── NEW-07 webhook enqueue (local helper) ─────────────────────────────

/**
 * Enqueue signed webhook deliveries for the workflow event, mirroring
 * publishEvent's lower-level enqueue (active endpoints of the scope
 * owner that subscribe to the event type; per-endpoint monotonic
 * sequence; duplicate (endpointId, eventId) inserts skipped). The
 * NEW-07 WEBHOOK_EVENT_TYPES registry is closed and owned by
 * outbound-webhook-service (not edited here), so this helper enqueues
 * WebhookDelivery rows directly with event type
 * `custom_object.record.workflow` — the same rows the existing
 * processDueDeliveries pipeline signs and ships. Never throws.
 */
async function enqueueWorkflowWebhookDeliveries(params: {
  scopeUserId: string;
  runId: string;
  ruleId: string;
  ruleApiName: string;
  objectId: string;
  recordId: string;
  event: string;
}): Promise<void> {
  try {
    const endpoints = await db.webhookEndpoint.findMany({
      where: {
        userId: params.scopeUserId,
        status: 'active',
        events: { contains: `"${WORKFLOW_WEBHOOK_EVENT_TYPE}"` },
      },
      select: { id: true, events: true },
    });

    for (const endpoint of endpoints) {
      try {
        const eventsJson = (endpoint as { events: string }).events;
        let subscribed = false;
        try {
          const parsed = JSON.parse(eventsJson || '[]');
          subscribed = Array.isArray(parsed) && parsed.includes(WORKFLOW_WEBHOOK_EVENT_TYPE);
        } catch {
          subscribed = false;
        }
        if (!subscribed) continue;

        const last = await db.webhookDelivery.findFirst({
          where: { endpointId: (endpoint as { id: string }).id },
          orderBy: { sequence: 'desc' },
          select: { sequence: true },
        });
        const sequence = ((last as { sequence?: number } | null)?.sequence ?? 0) + 1;
        const eventId = `${WORKFLOW_WEBHOOK_EVENT_TYPE}:${params.runId}`;

        await db.webhookDelivery.create({
          data: {
            endpointId: (endpoint as { id: string }).id,
            eventId,
            eventType: WORKFLOW_WEBHOOK_EVENT_TYPE,
            payload: JSON.stringify({
              event: params.event,
              ruleId: params.ruleId,
              ruleApiName: params.ruleApiName,
              objectId: params.objectId,
              recordId: params.recordId,
              triggeredAt: new Date().toISOString(),
            }),
            sequence,
            status: 'pending',
            attempts: 0,
            nextAttemptAt: new Date(),
          },
        });
      } catch {
        // Duplicate (endpointId, eventId) → already queued; other
        // failures are skipped, never thrown (same contract as
        // publishEvent).
      }
    }
  } catch {
    // NEVER propagate — the workflow run must not fail on webhooks.
  }
}

// ── Action executors ─────────────────────────────────────────────────

export type ActionOutcome = {
  type: string;
  outcome: 'succeeded' | 'awaiting_approval' | 'failed';
  detail?: Record<string, unknown>;
};

async function executeAction(params: {
  action: WorkflowRuleAction;
  scope: { userId: string; orgId: string | null };
  rule: { id: string; apiName: string };
  runId: string;
  objectId: string;
  recordId: string;
}): Promise<ActionOutcome> {
  const { action, scope } = params;
  switch (action.type) {
    case 'task': {
      const config = action.config as { title: string; description?: string; dueInHours?: number };
      const dueInHours = Number.isFinite(Number(config.dueInHours)) ? Number(config.dueInHours) : null;
      const dueAt = dueInHours !== null ? new Date(Date.now() + dueInHours * 60 * 60 * 1000) : null;
      // Task model mapping (see header): required { userId, title };
      // `dueAt` (not `dueDate`); NO description column — the configured
      // description is preserved in this action's outcome only.
      const task = await db.task.create({
        data: {
          userId: scope.userId,
          orgId: scope.orgId,
          leadId: null,
          title: config.title,
          ...(dueAt ? { dueAt } : {}),
        },
      });
      return {
        type: 'task',
        outcome: 'succeeded',
        detail: {
          taskId: (task as { id: string }).id,
          dueAt: dueAt ? dueAt.toISOString() : null,
          descriptionPreservedInOutputOnly: config.description ?? null,
        },
      };
    }

    case 'notification': {
      const config = action.config as { title: string; message: string };
      // Reuse the deduplicating notification service (lazy import keeps
      // this off the record-service critical module graph).
      const { createNotificationOnce } = await import('@/lib/notification-service');
      const created = await createNotificationOnce({
        userId: scope.userId,
        type: 'workflow_completed',
        title: config.title,
        message: config.message,
        metadata: {
          ruleId: params.rule.id,
          ruleApiName: params.rule.apiName,
          objectId: params.objectId,
          recordId: params.recordId,
        },
        dedupeKey: `custom_object_workflow:${params.runId}`,
      });
      return {
        type: 'notification',
        outcome: 'succeeded',
        detail: { notificationId: created.id, duplicate: created.duplicate },
      };
    }

    case 'webhook': {
      const config = action.config as { event: string };
      await enqueueWorkflowWebhookDeliveries({
        scopeUserId: scope.userId,
        runId: params.runId,
        ruleId: params.rule.id,
        ruleApiName: params.rule.apiName,
        objectId: params.objectId,
        recordId: params.recordId,
        event: config.event,
      });
      return {
        type: 'webhook',
        outcome: 'succeeded',
        detail: {
          eventType: WORKFLOW_WEBHOOK_EVENT_TYPE,
          event: config.event,
        },
      };
    }

    case 'approval_request': {
      // Parked by design: no autonomous effect until a human approves.
      return {
        type: 'approval_request',
        outcome: 'awaiting_approval',
        detail: {
          title: action.config.title,
          message: action.config.message,
        },
      };
    }

    case 'email_draft': {
      // No clean reusable draft API for this context (see header) —
      // park for human action. NO SEND EVER.
      return {
        type: 'email_draft',
        outcome: 'awaiting_approval',
        detail: {
          subject: action.config.subject,
          body: action.config.body,
          draft_prepared: false,
          reason: 'no autonomous send — approval gate',
        },
      };
    }

    default:
      // DDL-time validation makes this unreachable for stored rules;
      // kept honest for defensive callers.
      throw new Error(`Unsupported action type "${action.type}".`);
  }
}

// ── Rule engine ──────────────────────────────────────────────────────

function recordScope(userId: string, orgId: string | null): Record<string, unknown> {
  return orgId ? { orgId } : { userId };
}

function startOfToday(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
}

/**
 * Does this rule fire for this event? Trigger semantics:
 * - record_created → only on 'record_created' events;
 * - field_changed  → only when changedFields includes the configured
 *                    fieldApiName;
 * - filter_matched → only when the record's dataValues satisfy the
 *                    rule's conditionFilters (same safe in-memory
 *                    predicate builder as the records browser).
 */
function ruleMatches(rule: ParsedWorkflowRule, params: {
  event: 'record_created' | 'record_updated';
  changedFields?: string[];
  dataValues: Record<string, unknown>;
  fields: FilterableFieldDef[];
}): boolean {
  switch (rule.triggerType) {
    case 'record_created':
      return params.event === 'record_created';
    case 'field_changed': {
      const fieldApiName = rule.triggerConfig.fieldApiName;
      if (typeof fieldApiName !== 'string') return false;
      return Array.isArray(params.changedFields) && params.changedFields.includes(fieldApiName);
    }
    case 'filter_matched': {
      if (rule.conditionFilters.length === 0) return false;
      const built = buildRecordFilters(params.fields, rule.conditionFilters);
      if (!built.ok) return false; // stale rule (field removed) → never fires
      return built.predicate(params.dataValues);
    }
    default:
      return false;
  }
}

/**
 * Evaluate the object's ACTIVE workflow rules for one record write.
 *
 * NEVER throws: cross-tenant/no-scope resolutions and internal errors
 * all degrade to a silent-safe result. A write performed BY a workflow
 * run (triggeredByRunId) never re-triggers any rule (loop guard).
 */
export async function runRulesForRecord(input: RunRulesForRecordInput): Promise<RunRulesForRecordResult> {
  const silent: RunRulesForRecordResult = { rulesEvaluated: 0, runs: [], skipped: [] };
  try {
    // Loop guard: the write came from a workflow run — rules must not
    // re-trigger, period. Nothing is loaded, nothing runs.
    if (input.triggeredByRunId) {
      return { rulesEvaluated: 0, runs: [], skipped: [] };
    }

    // Tenant check FIRST: object + record must be in the actor scope.
    const object = await db.customObject.findFirst({
      where: {
        id: input.objectId,
        userId: input.actorScope.userId,
        orgId: input.actorScope.orgId,
      },
    });
    if (!object) return silent;

    const record = await db.customObjectRecord.findFirst({
      where: {
        id: input.recordId,
        objectId: (object as { id: string }).id,
        ...recordScope(input.actorScope.userId, input.actorScope.orgId),
      },
    });
    if (!record) return silent;

    const rawFields = await db.customObjectField.findMany({
      where: { objectId: (object as { id: string }).id },
      orderBy: { createdAt: 'asc' },
    });
    const fields: FilterableFieldDef[] = rawFields.map((f) => ({
      apiName: (f as { apiName: string }).apiName,
      fieldType: (f as { fieldType: string }).fieldType,
    }));

    const rules = await db.customObjectWorkflowRule.findMany({
      where: { objectId: (object as { id: string }).id, isActive: true },
      orderBy: { createdAt: 'asc' },
    });
    if (rules.length === 0) return silent;

    const dataValues = parseJsonObject((record as { dataValues?: string }).dataValues);
    const runs: WorkflowRunSummary[] = [];
    const skipped: Array<{ ruleId: string; reason: 'skipped_rate_cap' }> = [];

    for (const rawRule of rules) {
      const rule = parseRuleRow(rawRule);
      let createdRunId: string | null = null;
      try {
        // Defense-in-depth: the query already filters isActive, but the
        // engine never executes a rule it can see is inactive.
        if (!rule.isActive) continue;

        if (
          !ruleMatches(rule, {
            event: input.event,
            changedFields: input.changedFields,
            dataValues,
            fields,
          })
        ) {
          continue;
        }

        // Per-rule daily rate cap — no run row, one audit write.
        const todaysRuns = await db.customObjectWorkflowRun.count({
          where: { ruleId: rule.id, startedAt: { gte: startOfToday() } },
        });
        if (todaysRuns >= rule.maxRunsPerDay) {
          skipped.push({ ruleId: rule.id, reason: 'skipped_rate_cap' });
          await writeAudit({
            userId: input.actorScope.userId,
            action: 'custom_object_workflow_run_rate_limited',
            resource: 'custom_object_workflow_rule',
            resourceId: rule.id,
            details: {
              ruleId: rule.id,
              ruleApiName: rule.apiName,
              recordId: input.recordId,
              maxRunsPerDay: rule.maxRunsPerDay,
              reason: 'skipped_rate_cap',
            },
          });
          continue;
        }

        const run = await db.customObjectWorkflowRun.create({
          data: {
            ruleId: rule.id,
            recordId: (record as { id: string }).id,
            status: 'succeeded',
            triggeredByRunId: null,
            startedAt: new Date(),
          },
        });
        const runId = (run as { id: string }).id;
        createdRunId = runId;

        const outcomes: ActionOutcome[] = [];
        let runStatus: 'succeeded' | 'awaiting_approval' | 'failed' = 'succeeded';
        let runError: string | null = null;

        for (const action of rule.actions) {
          try {
            const outcome = await executeAction({
              action,
              scope: input.actorScope,
              rule: { id: rule.id, apiName: rule.apiName },
              runId,
              objectId: (object as { id: string }).id,
              recordId: (record as { id: string }).id,
            });
            outcomes.push(outcome);
            if (outcome.outcome === 'awaiting_approval') {
              runStatus = 'awaiting_approval';
            }
          } catch (actionError) {
            // First internal throw aborts the remaining actions (no
            // further side effects after a failure) and fails the run.
            runStatus = 'failed';
            runError =
              actionError instanceof Error
                ? actionError.message
                : `Action "${action.type}" failed.`;
            outcomes.push({
              type: action.type,
              outcome: 'failed',
              detail: { error: runError },
            });
            break;
          }
        }

        await db.customObjectWorkflowRun.update({
          where: { id: runId },
          data: {
            status: runStatus,
            output: JSON.stringify(outcomes),
            error: runError,
            finishedAt: new Date(),
          },
        });

        await writeAudit({
          userId: input.actorScope.userId,
          action: 'custom_object_workflow_run_completed',
          resource: 'custom_object_workflow_run',
          resourceId: runId,
          details: {
            status: runStatus,
            ruleId: rule.id,
            ruleApiName: rule.apiName,
            recordId: (record as { id: string }).id,
            objectId: (object as { id: string }).id,
            actionOutcomes: outcomes.map((o) => ({ type: o.type, outcome: o.outcome })),
          },
        });

        runs.push({ ruleId: rule.id, status: runStatus, runId });
      } catch (ruleError) {
        // Per-rule errors are caught INTO the run row when one exists
        // (failure honesty); they never break the engine or the caller.
        if (createdRunId) {
          try {
            await db.customObjectWorkflowRun.update({
              where: { id: createdRunId },
              data: {
                status: 'failed',
                error:
                  ruleError instanceof Error
                    ? ruleError.message
                    : 'Workflow rule evaluation failed.',
                finishedAt: new Date(),
              },
            });
          } catch {
            // Best-effort failure recording.
          }
        }
      }
    }

    return { rulesEvaluated: rules.length, runs, skipped };
  } catch {
    // NEVER throw to the caller — the triggering write already
    // succeeded and must not be rolled back by workflow internals.
    return { rulesEvaluated: 0, runs: [], skipped: [] };
  }
}
