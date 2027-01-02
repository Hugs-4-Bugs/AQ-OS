// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Custom Stages Service (NEW-05, issue #211)
//
// Thin, guarded wrapper around the EXISTING PipelineCustomStage model
// (org-scoped, no relation to Lead — the reference is service-enforced
// via Lead.customStageId). Deletion is blocked while any lead still
// references the stage, and assigning a stage to a lead validates that
// the stage's orgId matches the lead's orgId.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── Bounds & validation ────────────────────────────────────────────

export const CUSTOM_STAGE_MIN_ORDER = 0;
export const CUSTOM_STAGE_MAX_ORDER = 1000;
const COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;

export type StageResultCode = 'validation' | 'not_found' | 'conflict';

export type StageResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: StageResultCode };

export interface StageRecord {
  id: string;
  orgId: string;
  name: string;
  order: number;
  color: string | null;
}

function validateStageFields(input: {
  name?: string;
  order?: number;
  color?: string | null;
}): { ok: true; data: Record<string, string | number | null> } | { ok: false; error: string } {
  const data: Record<string, string | number | null> = {};
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) return { ok: false, error: 'Stage name is required.' };
    if (name.length > 60) return { ok: false, error: 'Stage name must be at most 60 characters.' };
    data.name = name;
  }
  if (input.order !== undefined) {
    if (!Number.isInteger(input.order)) {
      return { ok: false, error: 'Stage order must be an integer.' };
    }
    if (input.order < CUSTOM_STAGE_MIN_ORDER || input.order > CUSTOM_STAGE_MAX_ORDER) {
      return {
        ok: false,
        error: `Stage order must be between ${CUSTOM_STAGE_MIN_ORDER} and ${CUSTOM_STAGE_MAX_ORDER}.`,
      };
    }
    data.order = input.order;
  }
  if (input.color !== undefined && input.color !== null && input.color !== '') {
    if (!COLOR_REGEX.test(input.color)) {
      return { ok: false, error: 'Stage color must be a hex value like #22c55e.' };
    }
    data.color = input.color;
  }
  return { ok: true, data };
}

// ── Core operations ─────────────────────────────────────────────────

export async function listCustomStages(
  orgId: string
): Promise<StageResult<{ stages: StageRecord[] }>> {
  if (!orgId) {
    return { ok: false, error: 'orgId is required — custom stages are workspace-scoped.', code: 'validation' };
  }
  const stages = (await db.pipelineCustomStage.findMany({
    where: { orgId },
    orderBy: { order: 'asc' as const },
  })) as StageRecord[];
  return { ok: true, stages };
}

export async function createCustomStage(input: {
  orgId: string;
  name: string;
  order: number;
  color?: string | null;
}): Promise<StageResult<{ stage: StageRecord }>> {
  if (!input.orgId) {
    return { ok: false, error: 'orgId is required — custom stages are workspace-scoped.', code: 'validation' };
  }
  if (input.name === undefined || input.order === undefined) {
    return { ok: false, error: 'name and order are required.', code: 'validation' };
  }
  const validated = validateStageFields({ name: input.name, order: input.order, color: input.color });
  if (!validated.ok) return { ok: false, error: validated.error, code: 'validation' };

  const duplicate = await db.pipelineCustomStage.findFirst({
    where: { orgId: input.orgId, name: validated.data.name as string },
    select: { id: true },
  });
  if (duplicate) {
    return {
      ok: false,
      error: `A custom stage named "${validated.data.name}" already exists in this workspace.`,
      code: 'conflict',
    };
  }

  const stage = (await db.pipelineCustomStage.create({
    data: {
      orgId: input.orgId,
      name: validated.data.name as string,
      order: validated.data.order as number,
      color: (validated.data.color as string | null) ?? null,
    },
  })) as StageRecord;
  return { ok: true, stage };
}

export async function updateCustomStage(input: {
  stageId: string;
  orgId: string;
  name?: string;
  order?: number;
  color?: string | null;
}): Promise<StageResult<{ stage: StageRecord }>> {
  if (!input.orgId) {
    return { ok: false, error: 'orgId is required — custom stages are workspace-scoped.', code: 'validation' };
  }
  const existing = await db.pipelineCustomStage.findFirst({
    where: { id: input.stageId, orgId: input.orgId },
  });
  if (!existing) {
    return { ok: false, error: 'Custom stage not found in this workspace.', code: 'not_found' };
  }
  const validated = validateStageFields({ name: input.name, order: input.order, color: input.color });
  if (!validated.ok) return { ok: false, error: validated.error, code: 'validation' };
  const data = validated.data;
  if (typeof data.name === 'string' && data.name !== existing.name) {
    const duplicate = await db.pipelineCustomStage.findFirst({
      where: { orgId: input.orgId, name: data.name },
      select: { id: true },
    });
    if (duplicate && duplicate.id !== existing.id) {
      return {
        ok: false,
        error: `A custom stage named "${data.name}" already exists in this workspace.`,
        code: 'conflict',
      };
    }
  }
  const stage = (await db.pipelineCustomStage.update({
    where: { id: existing.id },
    data,
  })) as StageRecord;
  return { ok: true, stage };
}

export async function deleteCustomStage(
  stageId: string,
  orgId: string
): Promise<StageResult<{ deleted: boolean }>> {
  if (!orgId) {
    return { ok: false, error: 'orgId is required — custom stages are workspace-scoped.', code: 'validation' };
  }
  const existing = await db.pipelineCustomStage.findFirst({
    where: { id: stageId, orgId },
    select: { id: true, name: true },
  });
  if (!existing) {
    return { ok: false, error: 'Custom stage not found in this workspace.', code: 'not_found' };
  }
  // Guard: block deletion while leads still reference the stage — the
  // Lead.customStageId link is service-enforced (no FK), so check first.
  const referencing = await db.lead.count({ where: { customStageId: existing.id } });
  if (referencing > 0) {
    return {
      ok: false,
      error: `Cannot delete stage "${existing.name}" — ${referencing} lead(s) are assigned to it. Reassign them first.`,
      code: 'conflict',
    };
  }
  await db.pipelineCustomStage.delete({ where: { id: existing.id } });
  return { ok: true, deleted: true };
}

/**
 * Assign a lead to a custom stage. Tenant rules: the lead must belong
 * to the user AND the stage's orgId must match the lead's orgId.
 * The assignment is recorded in the existing LeadActivity timeline.
 */
export async function setLeadCustomStage(input: {
  leadId: string;
  customStageId: string;
  userId: string;
}): Promise<StageResult<{ leadId: string; customStageId: string; stageName: string }>> {
  if (!input.leadId || !input.customStageId || !input.userId) {
    return { ok: false, error: 'leadId, customStageId and userId are required.', code: 'validation' };
  }
  const lead = await db.lead.findFirst({
    where: { id: input.leadId, userId: input.userId },
    select: { id: true, orgId: true },
  });
  if (!lead) {
    return { ok: false, error: 'Lead not found in your workspace.', code: 'not_found' };
  }
  const stage = await db.pipelineCustomStage.findFirst({
    where: { id: input.customStageId },
    select: { id: true, orgId: true, name: true },
  });
  if (!stage) {
    return { ok: false, error: 'Custom stage not found.', code: 'not_found' };
  }
  if (!lead.orgId || stage.orgId !== lead.orgId) {
    return {
      ok: false,
      error: 'The custom stage belongs to a different workspace than the lead.',
      code: 'validation',
    };
  }
  await db.lead.update({
    where: { id: lead.id },
    data: { customStageId: stage.id },
  });
  // Activity timeline entry (existing LeadActivity — reused, not rebuilt).
  await db.leadActivity.create({
    data: {
      leadId: lead.id,
      orgId: lead.orgId,
      type: 'custom_stage_set',
      description: `Custom stage set to "${stage.name}".`,
      metadata: JSON.stringify({ customStageId: stage.id, stageName: stage.name }),
      userId: input.userId,
    },
  });
  return { ok: true, leadId: lead.id, customStageId: stage.id, stageName: stage.name };
}
