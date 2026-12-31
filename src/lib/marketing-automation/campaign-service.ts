// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Campaign Service / Journey Engine (NEW-11 S4, #256)
//
// Marketing-automation campaigns: an entry SEGMENT (a CustomObjectSegment
// row loaded directly — this service deliberately does NOT import the
// segment service, which may be under concurrent development) plus an
// ordered journey of steps executed by advanceCampaign().
//
// HONEST v1 BOUNDARIES (each is deliberate and documented):
// - There is NO background scheduler. advanceCampaign() is an EXPLICIT
//   API call (owner/admin) — the route says so too. Waits therefore
//   only advance when someone runs the engine after the wait elapsed.
// - email_draft / social_draft steps NEVER send and never create ANY
//   draft: the engine records the outbound event (which the frequency
//   cap counts), parks the membership in 'awaiting_approval' with a
//   pendingHumanAction note, and a HUMAN prepares the content
//   manually (social content belongs to the NEW-03 draft library,
//   which is draft-only — no publishing, platform policy).
// - approval gates park the membership in 'awaiting_approval' until
//   an owner/admin calls approveStep(); the approver identity ALWAYS
//   comes from the session actor, never from the request body.
// - Suppression is evaluated BEFORE any step executes; the frequency
//   cap is evaluated before OUTBOUND steps only and is ENGINE-LEVEL
//   (shared across all campaigns of the workspace, audit-log-backed —
//   see frequency-cap-service.ts for the honest limits).
// - The cap is contact-keyed: memberships without an email-shaped
//   contactRef cannot be capped in v1 (documented limitation).
// - task steps create a REAL Task row (title only — the Task model
//   has no description column; the validated description is carried
//   in the engine report, never fabricated into the title).
// - webhook steps reuse the existing outbound-webhook enqueue with
//   its EXISTING event vocabulary (lead.created / lead.stage_changed
//   / deal.won / deal.lost). A dedicated 'campaign.step.webhook'
//   event type would require editing WEBHOOK_EVENT_TYPES in a file
//   this task must not touch, so the nearest existing convention is
//   enforced at step validation instead; publishEvent ignores unknown
//   event types, so an unvalidated event would silently no-op.
// - Enrollment evaluates the entry segment with the same bounded
//   in-memory scan used by record listing (10,000 record cap) and is
//   IDEMPOTENT per (campaignId, recordId). contactRef is derived
//   ONLY from the object's primaryField when it is an email-shaped
//   field — otherwise null, never fabricated.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import {
  buildRecordFilters,
  type RecordFilter,
  type FilterableFieldDef,
} from '@/lib/custom-objects/query';
import { PLATFORM_LIMITS, type SocialPlatform } from '@/lib/social/social-draft-service';
import { publishEvent, WEBHOOK_EVENT_TYPES, type WebhookEventType } from '@/lib/webhooks/outbound-webhook-service';
import {
  checkFrequencyCap,
  recordOutboundStepEvent,
  CAMPAIGN_OUTBOUND_STEP_BLOCKED_ACTION,
  WORKSPACE_FREQUENCY_CAP_DEFAULTS,
} from '@/lib/marketing-automation/frequency-cap-service';
import { isSuppressed, normalizeContactRef, SAFE_EMAIL_REGEX } from '@/lib/marketing-automation/suppression-service';

// ── Vocabulary ──────────────────────────────────────────────────────

export const CAMPAIGN_STATUSES = ['draft', 'active', 'paused', 'archived'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const CAMPAIGN_STEP_TYPES = [
  'wait',
  'approval_gate',
  'email_draft',
  'social_draft',
  'task',
  'webhook',
] as const;
export type CampaignStepType = (typeof CAMPAIGN_STEP_TYPES)[number];

export const OUTBOUND_STEP_TYPES: readonly CampaignStepType[] = ['email_draft', 'social_draft'];

export const MEMBERSHIP_OUTCOMES = [
  'suppressed',
  'frequency_capped',
  'waiting',
  'awaiting_approval',
  'awaiting_outbound_approval',
  'advanced',
  'task_created',
  'webhook_enqueued',
  'completed',
  'skipped_campaign_paused',
  'skipped_campaign_not_active',
  'error',
] as const;
export type MembershipOutcome = (typeof MEMBERSHIP_OUTCOMES)[number];

export const MAX_CAMPAIGN_NAME_LENGTH = 100;
export const MAX_STEPS_PER_CAMPAIGN = 50;
export const MAX_WAIT_HOURS = 720;
export const MAX_EMAIL_SUBJECT = 200;
export const MAX_EMAIL_BODY = 20_000;
export const MAX_CAMPAIGN_TEXT = 3_000;
export const MAX_STEP_TITLE = 200;
export const MAX_STEP_MESSAGE = 2_000;
export const MAX_FREQUENCY_CAP_KEY = 100;

/** Bounded enrollment scan: entry-segment evaluation cap (in-memory). */
export const MAX_ENROLL_SCAN = 10_000;

/** Page cap for membership listing. */
export const MAX_MEMBERSHIP_PAGE = 100;
export const DEFAULT_MEMBERSHIP_PAGE = 20;

export type CampaignResultCode =
  | 'validation'
  | 'not_found'
  | 'conflict'
  | 'forbidden'
  | 'invalid_input'
  | 'too_large';

export type CampaignResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: CampaignResultCode };

// ── Types ───────────────────────────────────────────────────────────

export interface CampaignStepInput {
  stepType: string;
  config?: unknown;
  suppressionEnforced?: boolean;
  frequencyCapKey?: string | null;
  position?: number;
}

export interface ValidatedCampaignStep {
  position: number;
  stepType: CampaignStepType;
  config: Record<string, unknown>;
  suppressionEnforced: boolean;
  frequencyCapKey: string | null;
}

export interface AdvanceCampaignOpts {
  maxOutboundStepsPerContactPerWindow?: number;
  windowDays?: number;
  /** Injectable clock (tests); defaults to now. */
  now?: Date;
}

export interface AdvanceOutcomeEntry {
  membershipId: string;
  recordId: string;
  contactRef: string | null;
  outcome: MembershipOutcome;
  detail: Record<string, unknown>;
}

export interface AdvanceReport {
  campaignId: string;
  campaignStatus: string;
  processed: number;
  mutated: number;
  outcomes: Record<string, number>;
  memberships: AdvanceOutcomeEntry[];
  /** Memberships untouched because the campaign is paused. */
  skippedCampaignPaused: string[];
  frequencyCapDefaults: {
    maxOutboundStepsPerContactPerWindow: number;
    windowDays: number;
  };
  pendingOwnerDecision: string;
  /** Honest disclosure — see the header comment. */
  scheduler: 'none — advanceCampaign is an explicit API call in v1';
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

/** DDL permission gate (same model as custom-object-service). */
function assertCampaignAdmin(input: {
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
}): { ok: true } | { ok: false; error: string; code: 'forbidden' } {
  if (input.orgId) {
    if (input.actorRole !== 'owner' && input.actorRole !== 'admin') {
      return {
        ok: false,
        error: 'Campaigns can only be managed by workspace owners and admins.',
        code: 'forbidden',
      };
    }
    return { ok: true };
  }
  if (input.actorId !== input.userId) {
    return {
      ok: false,
      error: 'Personal campaigns can only be managed by their owner.',
      code: 'forbidden',
    };
  }
  return { ok: true };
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

/** Record-scope filter: org scope → orgId, personal scope → userId. */
function recordScope(userId: string, orgId?: string | null): Record<string, unknown> {
  return orgId ? { orgId } : { userId };
}

function platformMaxChars(platform: SocialPlatform): number {
  const limits = PLATFORM_LIMITS[platform];
  // Widest limit the platform allows for any content type.
  return Math.max(...Object.values(limits).map((l) => l.maxChars));
}

// ── Step config validation ─────────────────────────────────────────

type ConfigValidation =
  | { ok: true; config: Record<string, unknown> }
  | { ok: false; error: string };

function requireString(config: Record<string, unknown>, key: string, min: number, max: number): { ok: true; value: string } | { ok: false; error: string } {
  const raw = config[key];
  if (typeof raw !== 'string' || raw.trim().length < min) {
    return { ok: false, error: `Step config "${key}" is required (${min}-${max} characters).` };
  }
  if (raw.trim().length > max) {
    return { ok: false, error: `Step config "${key}" must be at most ${max} characters.` };
  }
  return { ok: true, value: raw.trim() };
}

/** Per-type config validation. Unknown keys are rejected honestly. */
function validateStepConfig(stepType: CampaignStepType, rawConfig: unknown): ConfigValidation {
  const allowed = new Set<string>(
    stepType === 'wait'
      ? ['hours']
      : stepType === 'approval_gate'
        ? ['title', 'message']
        : stepType === 'email_draft'
          ? ['subject', 'body']
          : stepType === 'social_draft'
            ? ['platform', 'content']
            : stepType === 'task'
              ? ['title', 'description']
              : ['event']
  );

  if (rawConfig === undefined || rawConfig === null) {
    return { ok: false, error: `Step config for "${stepType}" is required.` };
  }
  if (typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    return { ok: false, error: `Step config for "${stepType}" must be an object.` };
  }
  const config = rawConfig as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        error: `Unknown step config key "${key}" for "${stepType}". Allowed: ${[...allowed].join(', ')}.`,
      };
    }
  }

  switch (stepType) {
    case 'wait': {
      const hours = config.hours;
      if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > MAX_WAIT_HOURS) {
        return { ok: false, error: `wait step "hours" must be an integer between 1 and ${MAX_WAIT_HOURS}.` };
      }
      return { ok: true, config: { hours } };
    }
    case 'approval_gate': {
      const title = requireString(config, 'title', 1, MAX_STEP_TITLE);
      if (!title.ok) return title;
      const clean: Record<string, unknown> = { title: title.value };
      if (config.message !== undefined && config.message !== null) {
        const message = requireString(config, 'message', 1, MAX_STEP_MESSAGE);
        if (!message.ok) return message;
        clean.message = message.value;
      }
      return { ok: true, config: clean };
    }
    case 'email_draft': {
      const subject = requireString(config, 'subject', 1, MAX_EMAIL_SUBJECT);
      if (!subject.ok) return subject;
      const body = requireString(config, 'body', 1, MAX_EMAIL_BODY);
      if (!body.ok) return body;
      return { ok: true, config: { subject: subject.value, body: body.value } };
    }
    case 'social_draft': {
      const platform = config.platform;
      if (platform !== 'linkedin' && platform !== 'instagram') {
        return { ok: false, error: 'social_draft step "platform" must be "linkedin" or "instagram".' };
      }
      const content = requireString(config, 'content', 1, MAX_CAMPAIGN_TEXT);
      if (!content.ok) return content;
      // Platform limits come from the NEW-03 draft library (PLATFORM_LIMITS):
      // the widest content-type limit the platform allows caps the step.
      const platformCap = Math.min(MAX_CAMPAIGN_TEXT, platformMaxChars(platform));
      if (content.value.length > platformCap) {
        return {
          ok: false,
          error: `social_draft content is ${content.value.length} characters — ${platform} allows at most ${platformCap} (platform limit from the NEW-03 draft library).`,
        };
      }
      return { ok: true, config: { platform, content: content.value } };
    }
    case 'task': {
      const title = requireString(config, 'title', 1, MAX_STEP_TITLE);
      if (!title.ok) return title;
      const clean: Record<string, unknown> = { title: title.value };
      if (config.description !== undefined && config.description !== null) {
        const description = requireString(config, 'description', 1, MAX_STEP_MESSAGE);
        if (!description.ok) return description;
        clean.description = description.value;
      }
      return { ok: true, config: clean };
    }
    case 'webhook': {
      const event = config.event;
      if (typeof event !== 'string' || !WEBHOOK_EVENT_TYPES.includes(event as never)) {
        return {
          ok: false,
          error: `webhook step "event" must be one of the existing outbound webhook events: ${WEBHOOK_EVENT_TYPES.join(', ')} (v1 reuses the existing event vocabulary — see the service header).`,
        };
      }
      return { ok: true, config: { event } };
    }
  }
}

/**
 * Validate an ordered step list:
 * - 0..MAX_STEPS_PER_CAMPAIGN steps;
 * - stepType in the enum, per-type config validated;
 * - positions: if ANY step carries a position, ALL must, and the set
 *   must be exactly 0..n-1 (no gaps, no duplicates); otherwise
 *   positions are auto-assigned by array order.
 */
export function validateCampaignSteps(
  steps: CampaignStepInput[]
): { ok: true; steps: ValidatedCampaignStep[] } | { ok: false; error: string } {
  if (!Array.isArray(steps)) {
    return { ok: false, error: 'steps must be an array.' };
  }
  if (steps.length > MAX_STEPS_PER_CAMPAIGN) {
    return { ok: false, error: `A campaign can have at most ${MAX_STEPS_PER_CAMPAIGN} steps.` };
  }

  const hasAnyPosition = steps.some((s) => s && s.position !== undefined && s.position !== null);
  if (hasAnyPosition) {
    const allHavePositions = steps.every(
      (s) => s && typeof s.position === 'number' && Number.isInteger(s.position) && s.position >= 0
    );
    if (!allHavePositions) {
      return {
        ok: false,
        error: 'When any step carries a position, every step must carry an integer position >= 0.',
      };
    }
    const positions = steps.map((s) => s.position as number);
    const unique = new Set(positions);
    if (unique.size !== positions.length) {
      return { ok: false, error: 'Step positions must not contain duplicates.' };
    }
    const sorted = [...positions].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i += 1) {
      if (sorted[i] !== i) {
        return {
          ok: false,
          error: `Step positions must be 0..${steps.length - 1} with no gaps (found gap before position ${sorted[i]}).`,
        };
      }
    }
  }

  const indexed = steps.map((step, index) => ({ step, index }));
  if (hasAnyPosition) {
    indexed.sort((a, b) => (a.step.position as number) - (b.step.position as number));
  }

  const validated: ValidatedCampaignStep[] = [];
  for (const { step, index } of indexed) {
    if (!step || typeof step !== 'object') {
      return { ok: false, error: 'Each step must be an object with stepType and config.' };
    }
    if (!CAMPAIGN_STEP_TYPES.includes(step.stepType as CampaignStepType)) {
      return {
        ok: false,
        error: `Unknown stepType "${String(step.stepType)}". Allowed: ${CAMPAIGN_STEP_TYPES.join(', ')}.`,
      };
    }
    const config = validateStepConfig(step.stepType as CampaignStepType, step.config);
    if (!config.ok) return config;

    const suppressionEnforced = step.suppressionEnforced === undefined ? true : step.suppressionEnforced;
    if (typeof suppressionEnforced !== 'boolean') {
      return { ok: false, error: 'suppressionEnforced must be a boolean (defaults to true).' };
    }

    let frequencyCapKey: string | null = null;
    if (step.frequencyCapKey !== undefined && step.frequencyCapKey !== null) {
      if (typeof step.frequencyCapKey !== 'string' || step.frequencyCapKey.trim() === '') {
        return { ok: false, error: 'frequencyCapKey must be a non-empty string or null.' };
      }
      const trimmed = step.frequencyCapKey.trim();
      if (trimmed.length > MAX_FREQUENCY_CAP_KEY) {
        return { ok: false, error: `frequencyCapKey must be at most ${MAX_FREQUENCY_CAP_KEY} characters.` };
      }
      frequencyCapKey = trimmed;
    }

    validated.push({
      position: hasAnyPosition ? (step.position as number) : index,
      stepType: step.stepType as CampaignStepType,
      config: config.config,
      suppressionEnforced,
      frequencyCapKey,
    });
  }

  return { ok: true, steps: validated };
}

/** Tenant-scoped campaign load. */
async function loadCampaign(params: { campaignId: string; userId: string; orgId?: string | null }) {
  return db.campaign.findFirst({
    where: { id: params.campaignId, userId: params.userId, orgId: params.orgId ?? null },
  });
}

async function loadSteps(campaignId: string) {
  const rows = await db.campaignStep.findMany({
    where: { campaignId },
    orderBy: { position: 'asc' },
  });
  return rows.map((row) => {
    const step = row as Record<string, unknown>;
    return {
      ...step,
      config: parseJsonObject(step.config as string | undefined),
    } as {
      id: string;
      campaignId: string;
      position: number;
      stepType: CampaignStepType;
      config: Record<string, unknown>;
      suppressionEnforced: boolean;
      frequencyCapKey: string | null;
    };
  });
}

/**
 * Resolve an entry segment to (segment, object) IN SCOPE. The segment
 * row is loaded directly (the segment service is intentionally NOT
 * imported — concurrent development); tenant safety comes from the
 * scoped object lookup, so a cross-tenant segment id is a not_found.
 */
async function loadEntrySegment(params: {
  entrySegmentId: string;
  userId: string;
  orgId?: string | null;
}): Promise<
  | { ok: true; segment: Record<string, unknown>; object: Record<string, unknown> & { id: string } }
  | { ok: false; error: string; code: CampaignResultCode }
> {
  const segment = await db.customObjectSegment.findUnique({
    where: { id: params.entrySegmentId },
  });
  if (!segment) {
    return { ok: false, error: 'Entry segment not found.', code: 'not_found' };
  }
  const object = await db.customObject.findFirst({
    where: {
      id: (segment as { objectId: string }).objectId,
      userId: params.userId,
      orgId: params.orgId ?? null,
    },
  });
  if (!object) {
    // Cross-tenant segment id: no existence leak.
    return { ok: false, error: 'Entry segment not found in this workspace.', code: 'not_found' };
  }
  return { ok: true, segment: segment as Record<string, unknown>, object: object as Record<string, unknown> & { id: string } };
}

// ── Campaign DDL ────────────────────────────────────────────────────

export async function createCampaign(input: {
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
  name: string;
  description?: string | null;
  entrySegmentId?: string | null;
  steps?: CampaignStepInput[];
}): Promise<CampaignResult<{ campaign: Record<string, unknown> }>> {
  const gate = assertCampaignAdmin(input);
  if (!gate.ok) return gate;

  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length < 1 || name.length > MAX_CAMPAIGN_NAME_LENGTH) {
    return {
      ok: false,
      error: `Campaign name must be 1-${MAX_CAMPAIGN_NAME_LENGTH} characters.`,
      code: 'validation',
    };
  }

  const existing = await db.campaign.findFirst({
    where: { userId: input.userId, orgId: input.orgId ?? null, name },
    select: { id: true },
  });
  if (existing) {
    return { ok: false, error: `A campaign named "${name}" already exists in this workspace.`, code: 'conflict' };
  }

  let entrySegmentId: string | null = null;
  if (input.entrySegmentId !== undefined && input.entrySegmentId !== null && input.entrySegmentId !== '') {
    if (typeof input.entrySegmentId !== 'string') {
      return { ok: false, error: 'entrySegmentId must be a string or null.', code: 'invalid_input' };
    }
    const resolved = await loadEntrySegment({
      entrySegmentId: input.entrySegmentId,
      userId: input.userId,
      orgId: input.orgId,
    });
    if (!resolved.ok) return resolved;
    entrySegmentId = input.entrySegmentId;
  }

  const stepsInput = input.steps ?? [];
  const validatedSteps = validateCampaignSteps(stepsInput);
  if (!validatedSteps.ok) {
    return { ok: false, error: validatedSteps.error, code: 'validation' };
  }

  const campaign = await db.campaign.create({
    data: {
      userId: input.userId,
      orgId: input.orgId ?? null,
      name,
      status: 'draft',
      entrySegmentId,
      description: typeof input.description === 'string' && input.description.trim() !== '' ? input.description.trim() : null,
      createdBy: input.actorId,
    },
  });

  for (const step of validatedSteps.steps) {
    await db.campaignStep.create({
      data: {
        campaignId: (campaign as { id: string }).id,
        position: step.position,
        stepType: step.stepType,
        config: JSON.stringify(step.config),
        suppressionEnforced: step.suppressionEnforced,
        frequencyCapKey: step.frequencyCapKey,
      },
    });
  }

  await writeAudit({
    userId: input.actorId,
    action: 'campaign_created',
    resource: 'campaign',
    resourceId: (campaign as { id: string }).id,
    details: {
      name,
      orgId: input.orgId ?? null,
      entrySegmentId,
      stepCount: validatedSteps.steps.length,
    },
  });

  return { ok: true, campaign: campaign as Record<string, unknown> };
}

export async function updateCampaign(input: {
  campaignId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
  name?: string;
  description?: string | null;
  entrySegmentId?: string | null;
  steps?: CampaignStepInput[];
  action?: string;
}): Promise<CampaignResult<{ campaign: Record<string, unknown>; stepsChanged: boolean }>> {
  const gate = assertCampaignAdmin(input);
  if (!gate.ok) return gate;

  const campaign = await loadCampaign(input);
  if (!campaign) {
    return { ok: false, error: 'Campaign not found in this workspace.', code: 'not_found' };
  }
  const current = campaign as {
    id: string;
    status: CampaignStatus;
    name: string;
    entrySegmentId: string | null;
  };

  if (input.action !== undefined && !['activate', 'pause', 'resume', 'archive'].includes(input.action)) {
    return {
      ok: false,
      error: 'action must be one of: activate, pause, resume, archive.',
      code: 'invalid_input',
    };
  }

  const isDraft = current.status === 'draft';
  const data: Record<string, unknown> = {};
  let stepsChanged = false;

  // ── Field patches: name / description / entrySegmentId / steps are
  //    mutable only while the campaign is a draft.
  if (input.name !== undefined) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length < 1 || name.length > MAX_CAMPAIGN_NAME_LENGTH) {
      return {
        ok: false,
        error: `Campaign name must be 1-${MAX_CAMPAIGN_NAME_LENGTH} characters.`,
        code: 'validation',
      };
    }
    if (!isDraft) {
      return {
        ok: false,
        error: 'Campaign name can only be changed while the campaign is a draft.',
        code: 'validation',
      };
    }
    if (name !== current.name) {
      const clash = await db.campaign.findFirst({
        where: { userId: input.userId, orgId: input.orgId ?? null, name },
        select: { id: true },
      });
      if (clash) {
        return { ok: false, error: `A campaign named "${name}" already exists in this workspace.`, code: 'conflict' };
      }
    }
    data.name = name;
  }

  if (input.description !== undefined) {
    if (!isDraft) {
      return {
        ok: false,
        error: 'Campaign description can only be changed while the campaign is a draft.',
        code: 'validation',
      };
    }
    data.description =
      typeof input.description === 'string' && input.description.trim() !== ''
        ? input.description.trim()
        : null;
  }

  let effectiveEntrySegmentId = current.entrySegmentId;
  if (input.entrySegmentId !== undefined) {
    if (!isDraft) {
      return {
        ok: false,
        error: 'The entry segment can only be changed while the campaign is a draft.',
        code: 'validation',
      };
    }
    if (input.entrySegmentId === null || input.entrySegmentId === '') {
      effectiveEntrySegmentId = null;
      data.entrySegmentId = null;
    } else if (typeof input.entrySegmentId !== 'string') {
      return { ok: false, error: 'entrySegmentId must be a string or null.', code: 'invalid_input' };
    } else {
      const resolved = await loadEntrySegment({
        entrySegmentId: input.entrySegmentId,
        userId: input.userId,
        orgId: input.orgId,
      });
      if (!resolved.ok) return resolved;
      effectiveEntrySegmentId = input.entrySegmentId;
      data.entrySegmentId = input.entrySegmentId;
    }
  }

  let effectiveStepCount = await db.campaignStep.count({ where: { campaignId: current.id } });
  if (input.steps !== undefined) {
    if (!isDraft) {
      return {
        ok: false,
        error: 'Campaign steps can only be changed while the campaign is a draft.',
        code: 'validation',
      };
    }
    const validated = validateCampaignSteps(input.steps);
    if (!validated.ok) {
      return { ok: false, error: validated.error, code: 'validation' };
    }
    await db.campaignStep.deleteMany({ where: { campaignId: current.id } });
    for (const step of validated.steps) {
      await db.campaignStep.create({
        data: {
          campaignId: current.id,
          position: step.position,
          stepType: step.stepType,
          config: JSON.stringify(step.config),
          suppressionEnforced: step.suppressionEnforced,
          frequencyCapKey: step.frequencyCapKey,
        },
      });
    }
    stepsChanged = true;
    effectiveStepCount = validated.steps.length;
  }

  // ── Status transitions (after patches, so activation sees the
  //    post-patch entry segment and step count).
  let transitionAudited: { action: string; details: Record<string, unknown> } | null = null;
  if (input.action) {
    switch (input.action) {
      case 'activate': {
        if (current.status !== 'draft') {
          return {
            ok: false,
            error: `Only a draft campaign can be activated (current status: ${current.status}).`,
            code: 'validation',
          };
        }
        if (!effectiveEntrySegmentId) {
          return {
            ok: false,
            error: 'A campaign needs an entry segment before it can be activated.',
            code: 'validation',
          };
        }
        if (effectiveStepCount < 1) {
          return {
            ok: false,
            error: 'A campaign needs at least one step before it can be activated.',
            code: 'validation',
          };
        }
        data.status = 'active';
        transitionAudited = { action: 'campaign_activated', details: { name: current.name } };
        break;
      }
      case 'pause': {
        if (current.status !== 'active') {
          return {
            ok: false,
            error: `Only an active campaign can be paused (current status: ${current.status}).`,
            code: 'validation',
          };
        }
        data.status = 'paused';
        transitionAudited = { action: 'campaign_paused', details: { name: current.name } };
        break;
      }
      case 'resume': {
        if (current.status !== 'paused') {
          return {
            ok: false,
            error: `Only a paused campaign can be resumed (current status: ${current.status}).`,
            code: 'validation',
          };
        }
        data.status = 'active';
        transitionAudited = {
          action: 'campaign_reactivated',
          details: { name: current.name, note: 'resumed from paused' },
        };
        break;
      }
      case 'archive': {
        if (current.status === 'archived') {
          return { ok: false, error: 'The campaign is already archived.', code: 'validation' };
        }
        data.status = 'archived';
        transitionAudited = {
          action: 'campaign_archived',
          details: { name: current.name, note: 'memberships retained for history' },
        };
        break;
      }
    }
  }

  let updated = campaign as Record<string, unknown>;
  if (Object.keys(data).length > 0) {
    updated = (await db.campaign.update({
      where: { id: current.id },
      data,
    })) as Record<string, unknown>;
  } else if (stepsChanged) {
    updated = (await db.campaign.update({
      where: { id: current.id },
      data: { updatedAt: new Date() },
    })) as Record<string, unknown>;
  }

  if (transitionAudited) {
    await writeAudit({
      userId: input.actorId,
      action: transitionAudited.action,
      resource: 'campaign',
      resourceId: current.id,
      details: { ...transitionAudited.details, orgId: input.orgId ?? null },
    });
  } else if (Object.keys(data).length > 0 || stepsChanged) {
    await writeAudit({
      userId: input.actorId,
      action: 'campaign_updated',
      resource: 'campaign',
      resourceId: current.id,
      details: {
        fields: Object.keys(data),
        stepsChanged,
        orgId: input.orgId ?? null,
      },
    });
  }

  return { ok: true, campaign: updated, stepsChanged };
}

// ── Reads (workspace members) ────────────────────────────────────────

export async function getCampaign(input: {
  campaignId: string;
  userId: string;
  orgId?: string | null;
}): Promise<CampaignResult<{ campaign: Record<string, unknown>; steps: Record<string, unknown>[]; membershipCount: number }>> {
  const campaign = await loadCampaign(input);
  if (!campaign) {
    return { ok: false, error: 'Campaign not found in this workspace.', code: 'not_found' };
  }
  const steps = await loadSteps(input.campaignId);
  const membershipCount = await db.campaignMembership.count({ where: { campaignId: input.campaignId } });
  return {
    ok: true,
    campaign: campaign as Record<string, unknown>,
    steps: steps as unknown as Record<string, unknown>[],
    membershipCount,
  };
}

export async function listCampaigns(input: {
  userId: string;
  orgId?: string | null;
  status?: string;
}): Promise<CampaignResult<{ campaigns: Record<string, unknown>[] }>> {
  const where: Record<string, unknown> = {
    userId: input.userId,
    orgId: input.orgId ?? null,
  };
  if (input.status && CAMPAIGN_STATUSES.includes(input.status as CampaignStatus)) {
    where.status = input.status;
  }
  const campaigns = await db.campaign.findMany({ where, orderBy: { createdAt: 'desc' } });
  const ids = campaigns.map((c) => (c as { id: string }).id);
  const stepRows = ids.length
    ? await db.campaignStep.findMany({ where: { campaignId: { in: ids } }, orderBy: { position: 'asc' } })
    : [];
  const byCampaign = new Map<string, Record<string, unknown>[]>();
  for (const row of stepRows) {
    const step = row as Record<string, unknown>;
    const campaignId = step.campaignId as string;
    const list = byCampaign.get(campaignId) ?? [];
    list.push({ ...step, config: parseJsonObject(step.config as string | undefined) });
    byCampaign.set(campaignId, list);
  }
  return {
    ok: true,
    campaigns: campaigns.map((c) => ({
      ...(c as Record<string, unknown>),
      steps: byCampaign.get((c as { id: string }).id) ?? [],
    })),
  };
}

export async function listCampaignSteps(input: {
  campaignId: string;
  userId: string;
  orgId?: string | null;
}): Promise<CampaignResult<{ steps: Record<string, unknown>[] }>> {
  const campaign = await loadCampaign(input);
  if (!campaign) {
    return { ok: false, error: 'Campaign not found in this workspace.', code: 'not_found' };
  }
  const steps = await loadSteps(input.campaignId);
  return { ok: true, steps: steps as unknown as Record<string, unknown>[] };
}

// ── Enrollment ──────────────────────────────────────────────────────

/**
 * Enroll the campaign's entry-segment members: evaluate the segment's
 * filters over the object's records (bounded in-memory scan) and
 * create one CampaignMembership per matching record, skipping
 * (campaignId, recordId) pairs that already exist (idempotent).
 *
 * contactRef is derived ONLY from the record's dataValues via the
 * object's primaryField when that field is email-shaped; otherwise
 * null — never fabricated. Enrollment does not audit (not in the
 * spec's audit catalog) — the membership rows are the durable record.
 */
export async function enrollMembers(input: {
  campaignId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
}): Promise<CampaignResult<{ enrolled: number; skippedExisting: number; matched: number }>> {
  const gate = assertCampaignAdmin(input);
  if (!gate.ok) return gate;

  const campaign = await loadCampaign(input);
  if (!campaign) {
    return { ok: false, error: 'Campaign not found in this workspace.', code: 'not_found' };
  }
  const current = campaign as { id: string; entrySegmentId: string | null; status: string };
  if (!current.entrySegmentId) {
    return {
      ok: false,
      error: 'This campaign has no entry segment — set one before enrolling members.',
      code: 'validation',
    };
  }

  const resolved = await loadEntrySegment({
    entrySegmentId: current.entrySegmentId,
    userId: input.userId,
    orgId: input.orgId,
  });
  if (!resolved.ok) return resolved;

  const fieldRows = await db.customObjectField.findMany({
    where: { objectId: resolved.object.id },
    orderBy: { createdAt: 'asc' },
  });
  const fields = fieldRows.map((f) => {
    const field = f as Record<string, unknown>;
    return {
      apiName: field.apiName as string,
      label: field.label as string,
      fieldType: field.fieldType as string,
      options: field.options as string,
    };
  });
  const fieldDefs: FilterableFieldDef[] = fields.map((f) => ({
    apiName: f.apiName,
    fieldType: f.fieldType,
  }));

  const filters = parseJsonArray(resolved.segment.filters as string | undefined) as Record<string, unknown>[];
  const built = buildRecordFilters(fieldDefs, filters as unknown as RecordFilter[]);
  if (!built.ok) {
    return {
      ok: false,
      error: `Entry segment filters are invalid: ${built.error}`,
      code: built.code === 'invalid_input' ? 'invalid_input' : 'validation',
    };
  }
  const predicate = built.predicate;

  // Bounded scan over ONE object's tenant-scoped records.
  const rows = await db.customObjectRecord.findMany({
    where: { objectId: resolved.object.id, ...recordScope(input.userId, input.orgId) },
    orderBy: { createdAt: 'asc' },
    take: MAX_ENROLL_SCAN + 1,
  });
  if (rows.length > MAX_ENROLL_SCAN) {
    return {
      ok: false,
      error: `Entry-segment evaluation is capped at ${MAX_ENROLL_SCAN} records (bounded in-memory scan) — this object exceeds the cap. Narrow the segment or the object data first.`,
      code: 'too_large',
    };
  }

  const matched = rows
    .map((row) => ({ row: row as Record<string, unknown>, values: parseJsonObject(row.dataValues as string | undefined) }))
    .filter((entry) => predicate(entry.values));

  const existing = await db.campaignMembership.findMany({
    where: { campaignId: current.id },
    select: { recordId: true },
  });
  const existingRecordIds = new Set(existing.map((m) => (m as { recordId: string }).recordId));

  // contactRef: ONLY from the primaryField, only when email-shaped.
  const primaryField = (resolved.object as { primaryField?: string | null }).primaryField ?? null;
  const primaryDef = primaryField ? fields.find((f) => f.apiName === primaryField) ?? null : null;

  const now = new Date();
  let enrolled = 0;
  let skippedExisting = 0;
  for (const entry of matched) {
    const recordId = entry.row.id as string;
    if (existingRecordIds.has(recordId)) {
      skippedExisting += 1;
      continue;
    }
    let contactRef: string | null = null;
    if (primaryDef) {
      const raw = entry.values[primaryDef.apiName];
      if (typeof raw === 'string') {
        const candidate = raw.trim().toLowerCase();
        const emailShaped =
          primaryDef.fieldType === 'email' || (primaryDef.fieldType === 'text' && candidate.includes('@'));
        if (emailShaped && SAFE_EMAIL_REGEX.test(candidate)) {
          const normalized = normalizeContactRef(candidate);
          if (normalized.ok) contactRef = normalized.contactRef;
        }
      }
    }
    await db.campaignMembership.create({
      data: {
        campaignId: current.id,
        recordId,
        contactRef,
        status: 'active',
        currentStepPosition: 0,
        stepEnteredAt: now,
        enteredAt: now,
      },
    });
    existingRecordIds.add(recordId);
    enrolled += 1;
  }

  return { ok: true, enrolled, skippedExisting, matched: matched.length };
}

// ── Approval gates ──────────────────────────────────────────────────

/**
 * Approve a parked membership. OWNER/ADMIN ONLY — the approver is the
 * SESSION actor (never taken from the request body; the service takes
 * no approver input at all). Works for approval_gate steps and for
 * email_draft/social_draft steps parked for human preparation; it
 * advances the membership past the current step.
 */
export async function approveStep(input: {
  campaignId: string;
  membershipId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
}): Promise<CampaignResult<{ membership: Record<string, unknown>; completed: boolean }>> {
  if (input.actorRole !== 'owner' && input.actorRole !== 'admin') {
    return {
      ok: false,
      error: 'Campaign steps can only be approved by workspace owners and admins.',
      code: 'forbidden',
    };
  }

  const campaign = await loadCampaign(input);
  if (!campaign) {
    return { ok: false, error: 'Campaign not found in this workspace.', code: 'not_found' };
  }

  const membership = await db.campaignMembership.findFirst({
    where: { id: input.membershipId, campaignId: input.campaignId },
  });
  if (!membership) {
    return { ok: false, error: 'Membership not found in this campaign.', code: 'not_found' };
  }
  const membershipRow = membership as {
    id: string;
    status: string;
    currentStepPosition: number;
    campaignId: string;
  };
  if (membershipRow.status !== 'awaiting_approval') {
    return {
      ok: false,
      error: `Only a membership parked in 'awaiting_approval' can be approved (current status: ${membershipRow.status}).`,
      code: 'validation',
    };
  }

  const steps = await loadSteps(input.campaignId);
  const step = steps[membershipRow.currentStepPosition];
  if (!step) {
    return { ok: false, error: 'The membership has no step at its current position.', code: 'validation' };
  }
  if (step.stepType !== 'approval_gate' && !OUTBOUND_STEP_TYPES.includes(step.stepType)) {
    return {
      ok: false,
      error: `The current step (${step.stepType}) does not require human approval.`,
      code: 'validation',
    };
  }

  const newPosition = membershipRow.currentStepPosition + 1;
  const now = new Date();
  const completed = newPosition >= steps.length;
  const updated = await db.campaignMembership.update({
    where: { id: membershipRow.id },
    data: completed
      ? { status: 'exited', currentStepPosition: newPosition, exitReason: 'completed', exitedAt: now }
      : { status: 'active', currentStepPosition: newPosition, stepEnteredAt: now },
  });

  await writeAudit({
    userId: input.actorId,
    action: 'campaign_step_approved',
    resource: 'campaign_membership',
    resourceId: membershipRow.id,
    details: {
      campaignId: input.campaignId,
      approverId: input.actorId,
      stepPosition: membershipRow.currentStepPosition,
      stepType: step.stepType,
      completed,
    },
  });

  return { ok: true, membership: updated as Record<string, unknown>, completed };
}

// ── The engine ──────────────────────────────────────────────────────

/**
 * advanceCampaign — the journey engine. v1 is an EXPLICIT API call
 * (owner/admin); there is NO background scheduler yet. For every
 * membership with status active/awaiting_approval of an ACTIVE
 * campaign it runs, in order:
 *   1. campaign not active → skipped, NO mutation (paused campaigns
 *      park their memberships);
 *   2. suppression check (step-level suppressionEnforced) → exit
 *      'suppressed', NO step executes;
 *   3. frequency cap before OUTBOUND steps → exit 'frequency_capped';
 *   4. execute the current step by type (see the header comment for
 *      the per-type honest boundaries);
 *   5. past the last step → exit 'completed'.
 * Returns a structured per-membership report.
 */
export async function advanceCampaign(input: {
  campaignId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
  opts?: AdvanceCampaignOpts;
}): Promise<CampaignResult<{ report: AdvanceReport }>> {
  const gate = assertCampaignAdmin(input);
  if (!gate.ok) return gate;

  const campaign = await loadCampaign(input);
  if (!campaign) {
    return { ok: false, error: 'Campaign not found in this workspace.', code: 'not_found' };
  }
  const campaignRow = campaign as { id: string; status: string; name: string };
  const scope = { userId: input.userId, orgId: input.orgId ?? null };

  const steps = await loadSteps(input.campaignId);
  const memberships = await db.campaignMembership.findMany({
    where: { campaignId: input.campaignId, status: { in: ['active', 'awaiting_approval'] } },
    orderBy: { enteredAt: 'asc' },
  });

  const now = input.opts?.now ?? new Date();
  const cap = input.opts?.maxOutboundStepsPerContactPerWindow ?? WORKSPACE_FREQUENCY_CAP_DEFAULTS.maxOutboundStepsPerContactPerWindow;
  const windowDays = input.opts?.windowDays ?? WORKSPACE_FREQUENCY_CAP_DEFAULTS.windowDays;

  const entries: AdvanceOutcomeEntry[] = [];
  const skippedCampaignPaused: string[] = [];
  const outcomes: Record<string, number> = {};
  let mutated = 0;

  const countOutcome = (outcome: MembershipOutcome) => {
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  };

  for (const row of memberships) {
    const membership = row as {
      id: string;
      recordId: string;
      contactRef: string | null;
      status: string;
      currentStepPosition: number;
      stepEnteredAt: Date | null;
    };

    // 1. Campaign not active → park without mutation.
    if (campaignRow.status !== 'active') {
      const outcome: MembershipOutcome =
        campaignRow.status === 'paused' ? 'skipped_campaign_paused' : 'skipped_campaign_not_active';
      entries.push({
        membershipId: membership.id,
        recordId: membership.recordId,
        contactRef: membership.contactRef,
        outcome,
        detail: { campaignStatus: campaignRow.status, mutated: false },
      });
      if (campaignRow.status === 'paused') skippedCampaignPaused.push(membership.id);
      countOutcome(outcome);
      continue;
    }

    // Past the last step → completed.
    if (membership.currentStepPosition >= steps.length) {
      try {
        await db.campaignMembership.update({
          where: { id: membership.id },
          data: { status: 'exited', exitReason: 'completed', exitedAt: now },
        });
        mutated += 1;
        entries.push({
          membershipId: membership.id,
          recordId: membership.recordId,
          contactRef: membership.contactRef,
          outcome: 'completed',
          detail: {},
        });
        countOutcome('completed');
      } catch (error) {
        entries.push({
          membershipId: membership.id,
          recordId: membership.recordId,
          contactRef: membership.contactRef,
          outcome: 'error',
          detail: { message: error instanceof Error ? error.message : String(error) },
        });
        countOutcome('error');
      }
      continue;
    }

    const step = steps[membership.currentStepPosition];

    // Already parked at this step (a previous engine run parked it):
    // re-report WITHOUT re-executing — this is what prevents double
    // outbound events (and double cap counting) on repeated runs.
    if (membership.status === 'awaiting_approval') {
      const outcome: MembershipOutcome = OUTBOUND_STEP_TYPES.includes(step.stepType)
        ? 'awaiting_outbound_approval'
        : 'awaiting_approval';
      entries.push({
        membershipId: membership.id,
        recordId: membership.recordId,
        contactRef: membership.contactRef,
        outcome,
        detail: {
          stepType: step.stepType,
          stepPosition: step.position,
          parked: true,
          pendingHumanAction: OUTBOUND_STEP_TYPES.includes(step.stepType) ? step.stepType : 'approval_gate',
        },
      });
      countOutcome(outcome);
      continue;
    }

    try {
      // 2. Suppression — evaluated BEFORE any step executes.
      if (step.suppressionEnforced && membership.contactRef) {
        const suppressed = await isSuppressed(scope, membership.contactRef);
        if (suppressed) {
          await db.campaignMembership.update({
            where: { id: membership.id },
            data: { status: 'exited', exitReason: 'suppressed', exitedAt: now },
          });
          mutated += 1;
          await writeAudit({
            userId: input.actorId,
            action: 'campaign_membership_suppressed',
            resource: 'campaign_membership',
            resourceId: membership.id,
            details: { campaignId: input.campaignId, contactRef: membership.contactRef, stepPosition: step.position },
          });
          entries.push({
            membershipId: membership.id,
            recordId: membership.recordId,
            contactRef: membership.contactRef,
            outcome: 'suppressed',
            detail: { stepPosition: step.position, stepExecuted: false },
          });
          countOutcome('suppressed');
          continue;
        }
      }

      // 3. Frequency cap — before OUTBOUND steps only, contact-keyed.
      const isOutbound = OUTBOUND_STEP_TYPES.includes(step.stepType);
      if (isOutbound && membership.contactRef) {
        const capCheck = await checkFrequencyCap({
          scope,
          contactRef: membership.contactRef,
          key: step.frequencyCapKey ?? null,
          maxOutboundStepsPerContactPerWindow: cap,
          windowDays,
          now,
        });
        if (!capCheck.allowed) {
          await db.campaignMembership.update({
            where: { id: membership.id },
            data: { status: 'exited', exitReason: 'frequency_capped', exitedAt: now },
          });
          mutated += 1;
          await writeAudit({
            userId: input.actorId,
            action: CAMPAIGN_OUTBOUND_STEP_BLOCKED_ACTION,
            resource: 'campaign_membership',
            resourceId: membership.id,
            details: {
              campaignId: input.campaignId,
              contactRef: membership.contactRef,
              used: capCheck.used,
              cap: capCheck.cap,
              windowDays: capCheck.windowDays,
            },
          });
          entries.push({
            membershipId: membership.id,
            recordId: membership.recordId,
            contactRef: membership.contactRef,
            outcome: 'frequency_capped',
            detail: { used: capCheck.used, cap: capCheck.cap, windowDays: capCheck.windowDays },
          });
          countOutcome('frequency_capped');
          continue;
        }
      }

      // 4. Execute the current step by type.
      const advanceTo = async (detail: Record<string, unknown>, outcome: MembershipOutcome) => {
        const newPosition = membership.currentStepPosition + 1;
        const completed = newPosition >= steps.length;
        await db.campaignMembership.update({
          where: { id: membership.id },
          data: completed
            ? {
                status: 'exited',
                currentStepPosition: newPosition,
                exitReason: 'completed',
                exitedAt: now,
              }
            : { currentStepPosition: newPosition, stepEnteredAt: now },
        });
        mutated += 1;
        entries.push({
          membershipId: membership.id,
          recordId: membership.recordId,
          contactRef: membership.contactRef,
          outcome: completed ? 'completed' : outcome,
          detail: { ...detail, advancedTo: newPosition },
        });
        countOutcome(completed ? 'completed' : outcome);
      };

      switch (step.stepType) {
        case 'wait': {
          const hours = Number(step.config.hours ?? 0);
          const stepEnteredAt = membership.stepEnteredAt ? new Date(membership.stepEnteredAt) : null;
          if (!stepEnteredAt) {
            // No start timestamp (legacy row): the wait starts NOW.
            await db.campaignMembership.update({
              where: { id: membership.id },
              data: { stepEnteredAt: now },
            });
            mutated += 1;
            entries.push({
              membershipId: membership.id,
              recordId: membership.recordId,
              contactRef: membership.contactRef,
              outcome: 'waiting',
              detail: { hours, note: 'wait clock started now (no previous stepEnteredAt)' },
            });
            countOutcome('waiting');
            break;
          }
          const elapsedAt = new Date(stepEnteredAt.getTime() + hours * 60 * 60 * 1000);
          if (now.getTime() >= elapsedAt.getTime()) {
            await advanceTo({ hours, waitedUntil: elapsedAt.toISOString() }, 'advanced');
          } else {
            entries.push({
              membershipId: membership.id,
              recordId: membership.recordId,
              contactRef: membership.contactRef,
              outcome: 'waiting',
              detail: { hours, elapsedAt: elapsedAt.toISOString() },
            });
            countOutcome('waiting');
          }
          break;
        }

        case 'approval_gate': {
          await db.campaignMembership.update({
            where: { id: membership.id },
            data: { status: 'awaiting_approval' },
          });
          mutated += 1;
          entries.push({
            membershipId: membership.id,
            recordId: membership.recordId,
            contactRef: membership.contactRef,
            outcome: 'awaiting_approval',
            detail: {
              stepType: 'approval_gate',
              title: step.config.title ?? null,
              pendingHumanAction: 'approval_gate',
            },
          });
          countOutcome('awaiting_approval');
          break;
        }

        case 'email_draft': {
          // NO SEND, EVER. Record the outbound event (this is what the
          // cap counts), create NO email, park for a human.
          if (membership.contactRef) {
            await recordOutboundStepEvent({
              scope,
              contactRef: membership.contactRef,
              campaignId: input.campaignId,
              membershipId: membership.id,
              key: step.frequencyCapKey ?? null,
              triggeredBy: input.actorId,
            });
          }
          await db.campaignMembership.update({
            where: { id: membership.id },
            data: { status: 'awaiting_approval' },
          });
          mutated += 1;
          entries.push({
            membershipId: membership.id,
            recordId: membership.recordId,
            contactRef: membership.contactRef,
            outcome: 'awaiting_outbound_approval',
            detail: {
              stepType: 'email_draft',
              pendingHumanAction: 'email_draft',
              draft_prepared: false,
              reason:
                'no autonomous send — v1 parks the membership; a human prepares the draft manually',
            },
          });
          countOutcome('awaiting_outbound_approval');
          break;
        }

        case 'social_draft': {
          // Same parking behavior — draft-only platform policy.
          if (membership.contactRef) {
            await recordOutboundStepEvent({
              scope,
              contactRef: membership.contactRef,
              campaignId: input.campaignId,
              membershipId: membership.id,
              key: step.frequencyCapKey ?? null,
              triggeredBy: input.actorId,
            });
          }
          await db.campaignMembership.update({
            where: { id: membership.id },
            data: { status: 'awaiting_approval' },
          });
          mutated += 1;
          entries.push({
            membershipId: membership.id,
            recordId: membership.recordId,
            contactRef: membership.contactRef,
            outcome: 'awaiting_outbound_approval',
            detail: {
              stepType: 'social_draft',
              pendingHumanAction: 'social_draft',
              draft_prepared: false,
              reason:
                'no autonomous send — v1 parks the membership; a human prepares the draft manually',
              draftLibrary:
                'NEW-03 social draft library (draft-only, no publishing — platform policy)',
            },
          });
          countOutcome('awaiting_outbound_approval');
          break;
        }

        case 'task': {
          // Real Task row. The Task model has no description column —
          // the validated description is carried in the report only.
          const task = await db.task.create({
            data: {
              userId: input.userId,
              orgId: input.orgId ?? null,
              title: String(step.config.title ?? ''),
              priority: 'medium',
              status: 'open',
            },
          });
          await advanceTo(
            {
              stepType: 'task',
              taskId: (task as { id: string }).id,
              description: step.config.description ?? null,
              note: 'Task model has no description column — description is carried in this report only',
            },
            'task_created'
          );
          break;
        }

        case 'webhook': {
          // Reuses the existing outbound webhook enqueue with its
          // existing event vocabulary (see the header comment). The
          // step validation guarantees the event is a known type.
          const event = step.config.event as WebhookEventType;
          await publishEvent({
            userId: input.userId,
            orgId: input.orgId ?? null,
            eventType: event,
            payload: {
              id: membership.id,
              campaignId: input.campaignId,
              membershipId: membership.id,
              recordId: membership.recordId,
              step: 'campaign.step.webhook',
              position: step.position,
            },
          });
          await advanceTo({ stepType: 'webhook', event }, 'webhook_enqueued');
          break;
        }
      }
    } catch (error) {
      // Honest per-membership failure isolation.
      try {
        await db.campaignMembership.update({
          where: { id: membership.id },
          data: { status: 'failed', exitReason: 'error', exitedAt: now },
        });
        mutated += 1;
      } catch {
        // The failure marker itself failed — reported below anyway.
      }
      entries.push({
        membershipId: membership.id,
        recordId: membership.recordId,
        contactRef: membership.contactRef,
        outcome: 'error',
        detail: { message: error instanceof Error ? error.message : String(error) },
      });
      countOutcome('error');
    }
  }

  const report: AdvanceReport = {
    campaignId: input.campaignId,
    campaignStatus: campaignRow.status,
    processed: memberships.length,
    mutated,
    outcomes,
    memberships: entries,
    skippedCampaignPaused,
    frequencyCapDefaults: {
      maxOutboundStepsPerContactPerWindow: cap,
      windowDays,
    },
    pendingOwnerDecision: WORKSPACE_FREQUENCY_CAP_DEFAULTS.pendingOwnerDecision,
    scheduler: 'none — advanceCampaign is an explicit API call in v1',
  };

  return { ok: true, report };
}

// ── Membership listing ──────────────────────────────────────────────

export async function listMemberships(input: {
  campaignId: string;
  userId: string;
  orgId?: string | null;
  status?: string;
  limit?: number | string;
  offset?: number | string;
}): Promise<CampaignResult<{ memberships: Record<string, unknown>[]; total: number; limit: number; offset: number }>> {
  const campaign = await loadCampaign(input);
  if (!campaign) {
    return { ok: false, error: 'Campaign not found in this workspace.', code: 'not_found' };
  }

  const limitRaw = typeof input.limit === 'number' ? input.limit : Number(input.limit);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(MAX_MEMBERSHIP_PAGE, Math.max(1, Math.floor(limitRaw)))
    : DEFAULT_MEMBERSHIP_PAGE;
  const offsetRaw = typeof input.offset === 'number' ? input.offset : Number(input.offset);
  const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0;

  const where: Record<string, unknown> = { campaignId: input.campaignId };
  if (input.status && ['active', 'awaiting_approval', 'exited', 'failed'].includes(input.status)) {
    where.status = input.status;
  }

  const [memberships, total] = await Promise.all([
    db.campaignMembership.findMany({
      where,
      orderBy: { enteredAt: 'desc' },
      take: limit,
      skip: offset,
    }),
    db.campaignMembership.count({ where }),
  ]);

  return {
    ok: true,
    memberships: memberships as Record<string, unknown>[],
    total,
    limit,
    offset,
  };
}
