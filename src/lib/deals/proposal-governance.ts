// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Deal Proposal Governance (Mandate §13)
//
// Governed lifecycle for deal proposals on top of the existing
// proposal generation path (/api/sales-assistant action=generate_proposal,
// which writes AI-generated markdown to Deal.proposalContent):
//
//   - STRUCTURED DATA: scope / deliverables / pricing / terms / validity
//     extracted from the REAL deal fields, every value carrying its
//     provenance (user-set vs. not-set). Nothing is invented: a price
//     only exists when the user set deal.proposedPrice; terms only
//     when present on the deal; missing values surface as explicit
//     "not set" honesty notes.
//   - ASSOCIATIONS: every version links deal ↔ lead (client) and may
//     reference the originating opportunity source.
//   - VERSIONING + REVISION HISTORY: every generated proposal is
//     recorded in the lead's append-only activity journal (type
//     'proposal_version') — the house pattern for append-only journals
//     (like LeadStageHistory). Version numbers are derived from the
//     journal; state changes APPEND a new journal row carrying the
//     updated envelope, so history is never rewritten.
//   - DRAFT/FINAL STATES + APPROVAL WORKFLOW: draft → pending_approval
//     → final / rejected. A proposal can only reach 'final' through an
//     explicit human approval decision, and NEVER while unsupported
//     pricing/term claims are detected in its content.
//   - UNSUPPORTED-CLAIM GUARDRAILS: guaranteed-ROI language, invented
//     percentages/multipliers, and money-quantified outcomes without a
//     recorded basis BLOCK approval (the proposal stays a draft).
//   - EXPORT: a deterministic export builder (markdown + JSON) that
//     includes the structured data, provenance, and disclosures.
//   - AUDIT + AUTHORIZATION: every transition writes an AuditLog row;
//     every operation verifies deal ownership (owner or same-workspace
//     org — canUserAccessLead semantics).
//   - PERSISTENCE: versions live in the LeadActivity journal; the
//     deal's proposalContent keeps the latest markdown so the existing
//     UI keeps working unchanged.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { canUserAccessLead } from '@/lib/lead-resolution';

// ── Vocabulary ──────────────────────────────────────────────────────

export const PROPOSAL_STATES = ['draft', 'pending_approval', 'final', 'rejected'] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];

export const PROPOSAL_VERSION_ACTIVITY_TYPE = 'proposal_version';

/** Default validity window for a proposal (product decision, disclosed). */
export const PROPOSAL_DEFAULT_VALIDITY_DAYS = 30;

export const PROPOSAL_DISCLOSURE =
  'This proposal was drafted with AI assistance from the recorded deal data. Pricing shown comes only from values you set on the deal; ' +
  'impact statements are possibilities, never guarantees. Verify all assumptions before sending.';

// ── Structured proposal envelope ────────────────────────────────────

export type ProposalProvenance = 'user_set' | 'not_set';

export interface StructuredProposalSection<T> {
  value: T;
  provenance: ProposalProvenance;
  /** Where the value came from (deal field / user input / not set). */
  source: string;
}

export interface StructuredProposalData {
  dealId: string;
  /** Client association: the lead that owns this deal. */
  client: { leadId: string; businessName: string; contactEmail: string | null; ownerName: string | null };
  /** Opportunity association when known. */
  opportunity: { source: 'lead_research' | 'meeting_intelligence' | 'manual' | 'none'; reference: string | null };
  scope: StructuredProposalSection<string[]>;
  deliverables: StructuredProposalSection<string[]>;
  pricing: {
    amount: number | null;
    currency: string;
    provenance: ProposalProvenance;
    source: string;
    note: string;
  };
  terms: StructuredProposalSection<string[]>;
  validity: { validUntil: string | null; basis: 'default_window' | 'not_set' };
  /** Explicitly labeled assumptions (never presented as facts). */
  assumptions: string[];
  generatedBy: 'ai' | 'manual';
  generatedAt: string;
}

export interface ProposalVersionRecord {
  /** Journal row id of the version's LATEST envelope row. */
  versionId: string;
  dealId: string;
  leadId: string;
  version: number;
  state: ProposalState;
  structured: StructuredProposalData;
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
}

export type ProposalGovernanceResult<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: 'validation' | 'not_found' | 'forbidden' | 'conflict' };

// ── Unsupported pricing/term detection ─────────────────────────────

export interface ProposalClaimFlag {
  statement: string;
  reason: string;
  severity: 'blocking';
}

const GUARANTEED_OUTCOME_RE =
  /\b(guarantee[sd]?|guaranteed|risk[- ]free|assured (return|result)|will (increase|generate|deliver|boost|save|grow|double|triple))\b/i;
const INVENTED_PERCENTAGE_RE = /\b\d{1,3}(\.\d+)?\s*%/;
const ROI_MULTIPLIER_RE = /\b\d+(\.\d+)?\s*[-–to ]+\s*\d*\s*x\s*(return|roi)/i;
const CURRENCY_AMOUNT_RE = /([$€£₹]\s?\d|\b\d+\s?(usd|eur|gbp|inr)\b)/i;

/**
 * Scan proposal content for unsupported pricing/terms (Mandate §13:
 * no misleading pricing or terms from unsupported assumptions).
 * Blocking severity: a proposal carrying any of these CANNOT be
 * approved — it stays a draft until a human rewrites the claim.
 *
 * `options.allowedAmount`: the user-set deal price. A sentence quoting
 * EXACTLY that amount ("Investment: 25,000 USD") is the recorded price,
 * not an invented outcome — it is exempt from the currency rule (but
 * never from the guarantee/percentage/multiplier rules).
 */
export function scanProposalForUnsupportedClaims(
  content: string,
  options: { allowedAmount?: number | null } = {}
): ProposalClaimFlag[] {
  const flags: ProposalClaimFlag[] = [];
  const allowed =
    typeof options.allowedAmount === 'number' && Number.isFinite(options.allowedAmount)
      ? options.allowedAmount
      : null;
  const sentences = (content ?? '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const sentence of sentences) {
    if (GUARANTEED_OUTCOME_RE.test(sentence)) {
      flags.push({
        statement: sentence.slice(0, 300),
        reason: 'Guaranteed-outcome language — business outcomes cannot be guaranteed; rewrite before approval.',
        severity: 'blocking',
      });
    }
    if (INVENTED_PERCENTAGE_RE.test(sentence)) {
      flags.push({
        statement: sentence.slice(0, 300),
        reason: 'Quantified percentage with no recorded basis — percentages are invented unless measured or client-confirmed.',
        severity: 'blocking',
      });
    }
    if (ROI_MULTIPLIER_RE.test(sentence)) {
      flags.push({
        statement: sentence.slice(0, 300),
        reason: 'ROI multiplier claim (e.g. "3-5x return") with no recorded basis — remove or substantiate before approval.',
        severity: 'blocking',
      });
    }
    if (CURRENCY_AMOUNT_RE.test(sentence)) {
      const quotesAllowedPrice =
        allowed !== null &&
        (sentence.includes(allowed.toLocaleString('en-US')) ||
          sentence.includes(String(allowed)) ||
          sentence.includes(allowed.toFixed(2)));
      if (!quotesAllowedPrice) {
        flags.push({
          statement: sentence.slice(0, 300),
          reason:
            'Currency-quantified claim that is not the recorded deal price — money amounts must come from the client or a measured source, not the model.',
          severity: 'blocking',
        });
      }
    }
  }
  return flags;
}

// ── Structured extraction from REAL deal fields ─────────────────────

interface DealLike {
  id: string;
  leadId: string;
  userId: string | null;
  orgId: string | null;
  projectType: string | null;
  projectScope: string | null;
  proposedPrice: number | null;
  finalPrice: number | null;
  currency: string;
  implementationTimeline: string | null;
  maintenancePlan: string | null;
  proposalContent: string | null;
  notes: string | null;
}

interface LeadLike {
  id: string;
  userId: string | null;
  orgId: string | null;
  businessName: string;
  ownerName: string | null;
  email: string | null;
}

/**
 * Build the structured proposal data from the deal's REAL fields.
 * Every value is provenance-labeled; missing values are honestly
 * "not set" — NEVER invented or defaulted from assumptions.
 */
export function buildStructuredProposalFromDeal(
  deal: DealLike,
  lead: LeadLike,
  options: { generatedBy?: 'ai' | 'manual'; opportunity?: StructuredProposalData['opportunity'] } = {}
): StructuredProposalData {
  // Scope: deal.projectScope may be JSON {"items":[...]} or free text.
  let scopeItems: string[] = [];
  if (deal.projectScope && deal.projectScope.trim()) {
    try {
      const parsed = JSON.parse(deal.projectScope);
      if (Array.isArray(parsed.items)) {
        scopeItems = parsed.items.filter((i: unknown): i is string => typeof i === 'string');
      } else if (typeof parsed === 'string') {
        scopeItems = [parsed];
      }
    } catch {
      scopeItems = [deal.projectScope];
    }
  }
  const scopeSet = scopeItems.length > 0;

  // Pricing: only a user-set price on the deal is real. The AI never
  // sets the price — a proposal without a set price says so explicitly.
  const price = deal.finalPrice ?? deal.proposedPrice;
  const priceSet = typeof price === 'number' && !Number.isNaN(price);

  // Terms: only what exists on the deal, honestly labeled.
  const terms: string[] = [];
  if (deal.implementationTimeline) terms.push(`Implementation timeline: ${deal.implementationTimeline}`);
  if (deal.maintenancePlan) terms.push(`Maintenance plan: ${deal.maintenancePlan}`);
  if (deal.notes) terms.push(`Notes: ${deal.notes}`);

  const validUntil = new Date(
    Date.now() + PROPOSAL_DEFAULT_VALIDITY_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();

  return {
    dealId: deal.id,
    client: {
      leadId: lead.id,
      businessName: lead.businessName,
      contactEmail: lead.email ?? null,
      ownerName: lead.ownerName ?? null,
    },
    opportunity: options.opportunity ?? { source: 'none', reference: null },
    scope: {
      value: scopeItems,
      provenance: scopeSet ? 'user_set' : 'not_set',
      source: scopeSet ? 'Deal.projectScope' : 'not set on the deal',
    },
    deliverables: {
      value: scopeItems,
      provenance: scopeSet ? 'user_set' : 'not_set',
      source: scopeSet
        ? 'derived from Deal.projectScope — review and confirm the deliverable list before sending'
        : 'not set on the deal',
    },
    pricing: {
      amount: priceSet ? (price as number) : null,
      currency: deal.currency || 'USD',
      provenance: priceSet ? 'user_set' : 'not_set',
      source: priceSet ? 'Deal.proposedPrice/finalPrice (set by you)' : 'no price set on the deal',
      note: priceSet
        ? 'Pricing comes from the value you set on the deal — not from AI assumptions.'
        : 'No price is set on the deal. The proposal must not invent one — set Deal.proposedPrice before quoting a price.',
    },
    terms: {
      value: terms,
      provenance: terms.length > 0 ? 'user_set' : 'not_set',
      source: terms.length > 0 ? 'Deal.implementationTimeline/maintenancePlan/notes' : 'no terms recorded on the deal',
    },
    validity: { validUntil, basis: 'default_window' },
    assumptions: [
      'Scope, pricing and terms above reflect only what is recorded on the deal.',
      'Any business-impact statement in the proposal body is a possibility, not a guarantee.',
    ],
    generatedBy: options.generatedBy ?? 'ai',
    generatedAt: new Date().toISOString(),
  };
}

// ── Ownership / authorization ────────────────────────────────────────

async function loadOwnedDeal(dealId: string, user: { id: string; orgId: string | null }) {
  const deal = await db.deal.findUnique({ where: { id: dealId } });
  if (!deal) return { deal: null, lead: null, error: 'not_found' as const };
  const lead = await db.lead.findUnique({ where: { id: deal.leadId } });
  if (!lead) return { deal: null, lead: null, error: 'not_found' as const };
  const dealAccess = deal.userId === user.id || (!!user.orgId && !!deal.orgId && deal.orgId === user.orgId);
  const leadAccess = canUserAccessLead(lead, user);
  if (!dealAccess && !leadAccess) return { deal: null, lead: null, error: 'forbidden' as const };
  return { deal, lead, error: null };
}

/** Best-effort audit write (house convention). */
async function writeAudit(entry: {
  userId: string;
  action: string;
  resourceId: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    await db.auditLog.create({
      data: {
        userId: entry.userId,
        action: entry.action,
        resource: 'deal_proposal',
        resourceId: entry.resourceId,
        details: entry.details ? JSON.stringify(entry.details) : null,
      },
    });
  } catch {
    // Best-effort audit.
  }
}

// ── Version journal (append-only) ───────────────────────────────────

interface VersionRow {
  id: string;
  createdAt: Date | string;
  envelope: VersionEnvelope;
}

interface VersionEnvelope {
  structured: StructuredProposalData;
  version: number;
  state: ProposalState;
  content: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
}

function parseEnvelope(raw: string | null): VersionEnvelope | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as VersionEnvelope;
    if (!parsed || typeof parsed !== 'object' || !parsed.structured) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * All versions of a deal, collapsed to each version's LATEST envelope
 * (state changes append new rows; the newest row per version number is
 * its current state). Ordered oldest → newest.
 */
async function listVersionRows(dealId: string, leadId: string): Promise<VersionRow[]> {
  const rows = await db.leadActivity.findMany({
    where: { leadId, type: PROPOSAL_VERSION_ACTIVITY_TYPE },
    orderBy: { createdAt: 'asc' },
  });
  const collapsed = new Map<number, VersionRow>();
  for (const row of rows) {
    const envelope = parseEnvelope(row.metadata);
    if (!envelope || envelope.structured.dealId !== dealId) continue;
    collapsed.set(envelope.version, {
      id: row.id,
      createdAt: row.createdAt,
      envelope,
    });
  }
  return [...collapsed.values()].sort((a, b) => a.envelope.version - b.envelope.version);
}

/**
 * Record a proposal version (creation / regeneration). The version is
 * appended to the lead's activity journal with its structured envelope.
 * The content is scanned for unsupported pricing/term claims; flags
 * are returned so approval can be blocked on them.
 */
export async function recordProposalVersion(input: {
  user: { id: string; orgId: string | null };
  dealId: string;
  content: string;
  structured?: StructuredProposalData;
  opportunity?: StructuredProposalData['opportunity'];
}): Promise<
  ProposalGovernanceResult<{
    version: ProposalVersionRecord;
    claimFlags: ProposalClaimFlag[];
    disclosure: string;
  }>
> {
  const { deal, lead, error } = await loadOwnedDeal(input.dealId, input.user);
  if (error === 'not_found') {
    return { ok: false, error: 'Deal not found.', code: 'not_found' };
  }
  if (error === 'forbidden' || !deal || !lead) {
    return { ok: false, error: 'You do not have access to this deal.', code: 'forbidden' };
  }
  const content = (input.content ?? '').trim();
  if (content.length === 0) {
    return { ok: false, error: 'Proposal content is required to record a version.', code: 'validation' };
  }

  const existing = await listVersionRows(deal.id, lead.id);
  const version = (existing.length > 0 ? existing[existing.length - 1].envelope.version : 0) + 1;
  const structured =
    input.structured ??
    buildStructuredProposalFromDeal(deal as unknown as DealLike, lead as unknown as LeadLike, {
      generatedBy: 'ai',
      opportunity: input.opportunity,
    });
  const claimFlags = scanProposalForUnsupportedClaims(content, {
    allowedAmount: structured.pricing.amount,
  });

  const envelope: VersionEnvelope = {
    structured,
    version,
    state: 'draft',
    content,
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
  };

  const row = await db.leadActivity.create({
    data: {
      leadId: lead.id,
      orgId: deal.orgId ?? null,
      type: PROPOSAL_VERSION_ACTIVITY_TYPE,
      description: `Proposal v${version} generated for deal ${deal.id}${
        claimFlags.length > 0
          ? ` — ${claimFlags.length} unsupported-claim flag(s): approval blocked until rewritten`
          : ''
      }`,
      metadata: JSON.stringify(envelope),
      userId: input.user.id,
    },
  });

  await writeAudit({
    userId: input.user.id,
    action: 'deal_proposal_version_recorded',
    resourceId: deal.id,
    details: { version, claimFlags: claimFlags.length, generatedBy: structured.generatedBy },
  });

  return {
    ok: true,
    version: {
      versionId: row.id,
      dealId: deal.id,
      leadId: lead.id,
      version,
      state: 'draft',
      structured,
      createdAt: (row.createdAt ?? new Date()).toISOString(),
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
    },
    claimFlags,
    disclosure: PROPOSAL_DISCLOSURE,
  };
}

// ── History (revision trace) ────────────────────────────────────────

export async function getProposalHistory(
  user: { id: string; orgId: string | null },
  dealId: string
): Promise<ProposalGovernanceResult<{ versions: ProposalVersionRecord[] }>> {
  const { deal, lead, error } = await loadOwnedDeal(dealId, user);
  if (error === 'not_found' || !deal || !lead) {
    return { ok: false, error: 'Deal not found.', code: 'not_found' };
  }
  if (error === 'forbidden') {
    return { ok: false, error: 'You do not have access to this deal.', code: 'forbidden' };
  }
  const rows = await listVersionRows(deal.id, lead.id);
  return {
    ok: true,
    versions: rows.map((r) => ({
      versionId: r.id,
      dealId: deal.id,
      leadId: lead.id,
      version: r.envelope.version,
      state: r.envelope.state,
      structured: r.envelope.structured,
      createdAt: new Date(r.createdAt ?? Date.now()).toISOString(),
      decidedBy: r.envelope.decidedBy,
      decidedAt: r.envelope.decidedAt,
      decisionNote: r.envelope.decisionNote,
    })),
  };
}

// ── Approval workflow ───────────────────────────────────────────────

/** Append a new journal row carrying the version's updated state. */
async function appendStateChange(input: {
  leadId: string;
  dealId: string;
  version: number;
  userId: string;
  patch: Partial<Pick<VersionEnvelope, 'state' | 'decidedBy' | 'decidedAt' | 'decisionNote'>>;
  description: string;
}): Promise<boolean> {
  const rows = await listVersionRows(input.dealId, input.leadId);
  const target = rows.find((r) => r.envelope.version === input.version);
  if (!target) return false;
  const updated: VersionEnvelope = { ...target.envelope, ...input.patch };
  await db.leadActivity.create({
    data: {
      leadId: input.leadId,
      orgId: null,
      type: PROPOSAL_VERSION_ACTIVITY_TYPE,
      description: input.description,
      metadata: JSON.stringify(updated),
      userId: input.userId,
    },
  });
  return true;
}

export async function submitProposalForApproval(input: {
  user: { id: string; orgId: string | null };
  dealId: string;
  version: number;
}): Promise<ProposalGovernanceResult<{ state: ProposalState }>> {
  const { deal, lead, error } = await loadOwnedDeal(input.dealId, input.user);
  if (error === 'not_found' || !deal || !lead) {
    return { ok: false, error: 'Deal not found.', code: 'not_found' };
  }
  if (error === 'forbidden') {
    return { ok: false, error: 'You do not have access to this deal.', code: 'forbidden' };
  }
  const rows = await listVersionRows(deal.id, lead.id);
  const target = rows.find((r) => r.envelope.version === input.version);
  if (!target) {
    return { ok: false, error: `Proposal version ${input.version} not found for this deal.`, code: 'not_found' };
  }
  if (target.envelope.state !== 'draft') {
    return {
      ok: false,
      error: `Only a draft proposal can be submitted for approval (v${input.version} is ${target.envelope.state}).`,
      code: 'conflict',
    };
  }
  // The guardrail: a proposal with unsupported pricing/term claims can
  // NEVER enter the approval workflow. (The recorded deal price is
  // exempt — an invented amount never is.)
  const flags = scanProposalForUnsupportedClaims(target.envelope.content, {
    allowedAmount: target.envelope.structured.pricing.amount,
  });
  if (flags.length > 0) {
    return {
      ok: false,
      error:
        `Proposal v${input.version} contains ${flags.length} unsupported pricing/term claim(s) (e.g. guaranteed outcomes or invented numbers). ` +
        'Rewrite those statements before submitting for approval.',
      code: 'conflict',
    };
  }
  const updated = await appendStateChange({
    leadId: lead.id,
    dealId: deal.id,
    version: input.version,
    userId: input.user.id,
    patch: { state: 'pending_approval' },
    description: `Proposal v${input.version} → pending_approval`,
  });
  if (!updated) {
    return { ok: false, error: 'Proposal version not found.', code: 'not_found' };
  }
  await writeAudit({
    userId: input.user.id,
    action: 'deal_proposal_submitted_for_approval',
    resourceId: deal.id,
    details: { version: input.version },
  });
  return { ok: true, state: 'pending_approval' };
}

export async function decideProposalApproval(input: {
  user: { id: string; orgId: string | null };
  dealId: string;
  version: number;
  decision: 'approve' | 'reject';
  note?: string;
}): Promise<ProposalGovernanceResult<{ state: ProposalState }>> {
  const { deal, lead, error } = await loadOwnedDeal(input.dealId, input.user);
  if (error === 'not_found' || !deal || !lead) {
    return { ok: false, error: 'Deal not found.', code: 'not_found' };
  }
  if (error === 'forbidden') {
    return { ok: false, error: 'You do not have access to this deal.', code: 'forbidden' };
  }
  const rows = await listVersionRows(deal.id, lead.id);
  const target = rows.find((r) => r.envelope.version === input.version);
  if (!target) {
    return { ok: false, error: `Proposal version ${input.version} not found for this deal.`, code: 'not_found' };
  }
  if (target.envelope.state !== 'pending_approval') {
    return {
      ok: false,
      error: `Only a proposal pending approval can be decided (v${input.version} is ${target.envelope.state}).`,
      code: 'conflict',
    };
  }
  if (input.decision === 'approve') {
    // Final gate: unsupported claims can never be approved.
    const flags = scanProposalForUnsupportedClaims(target.envelope.content, {
      allowedAmount: target.envelope.structured.pricing.amount,
    });
    if (flags.length > 0) {
      return {
        ok: false,
        error: `Proposal v${input.version} still contains unsupported pricing/term claims — approval is blocked.`,
        code: 'conflict',
      };
    }
  }
  const state: ProposalState = input.decision === 'approve' ? 'final' : 'rejected';
  const updated = await appendStateChange({
    leadId: lead.id,
    dealId: deal.id,
    version: input.version,
    userId: input.user.id,
    patch: {
      state,
      decidedBy: input.user.id,
      decidedAt: new Date().toISOString(),
      decisionNote: (input.note ?? '').trim() || null,
    },
    description: `Proposal v${input.version} → ${state}`,
  });
  if (!updated) {
    return { ok: false, error: 'Proposal version not found.', code: 'not_found' };
  }
  await writeAudit({
    userId: input.user.id,
    action: input.decision === 'approve' ? 'deal_proposal_approved' : 'deal_proposal_rejected',
    resourceId: deal.id,
    details: { version: input.version, note: (input.note ?? '').trim() || null },
  });
  return { ok: true, state };
}

// ── Export ──────────────────────────────────────────────────────────

export interface ProposalExport {
  format: 'markdown' | 'json';
  content: string;
}

/**
 * Deterministic export of a proposal version: the structured data with
 * provenance, the disclosure, and the full proposal body. Export never
 * alters state.
 */
export async function exportProposal(input: {
  user: { id: string; orgId: string | null };
  dealId: string;
  version: number;
  format: 'markdown' | 'json';
}): Promise<ProposalGovernanceResult<{ export: ProposalExport }>> {
  const { deal, lead, error } = await loadOwnedDeal(input.dealId, input.user);
  if (error === 'not_found' || !deal || !lead) {
    return { ok: false, error: 'Deal not found.', code: 'not_found' };
  }
  if (error === 'forbidden') {
    return { ok: false, error: 'You do not have access to this deal.', code: 'forbidden' };
  }
  const rows = await listVersionRows(deal.id, lead.id);
  const target = rows.find((r) => r.envelope.version === input.version);
  if (!target) {
    return { ok: false, error: `Proposal version ${input.version} not found for this deal.`, code: 'not_found' };
  }
  const s = target.envelope.structured;
  if (input.format === 'json') {
    return {
      ok: true,
      export: {
        format: 'json',
        content: JSON.stringify(
          {
            version: target.envelope.version,
            state: target.envelope.state,
            structured: s,
            disclosure: PROPOSAL_DISCLOSURE,
          },
          null,
          2
        ),
      },
    };
  }
  const md = [
    `# Proposal v${target.envelope.version} — ${s.client.businessName}`,
    ``,
    `**State:** ${target.envelope.state}`,
    `**Generated:** ${s.generatedAt} (by ${s.generatedBy === 'ai' ? 'AI assist' : 'manual entry'})`,
    ``,
    `## Client`,
    `- Business: ${s.client.businessName}${s.client.ownerName ? ` (contact: ${s.client.ownerName})` : ''}`,
    s.client.contactEmail ? `- Email: ${s.client.contactEmail}` : '',
    ``,
    `## Scope (${s.scope.provenance === 'user_set' ? 'from the deal record' : 'not set on the deal'})`,
    ...(s.scope.value.length > 0 ? s.scope.value.map((i) => `- ${i}`) : ['- _No scope recorded on the deal_']),
    ``,
    `## Investment`,
    s.pricing.amount !== null
      ? `- ${s.pricing.amount.toLocaleString()} ${s.pricing.currency} (${s.pricing.source})`
      : `- _${s.pricing.note}_`,
    ``,
    `## Terms (${s.terms.provenance === 'user_set' ? 'from the deal record' : 'none recorded'})`,
    ...(s.terms.value.length > 0 ? s.terms.value.map((t) => `- ${t}`) : ['- _No terms recorded on the deal_']),
    ``,
    `## Validity`,
    `- Valid until: ${s.validity.validUntil ?? 'not set'} (${s.validity.basis})`,
    ``,
    `## Assumptions (explicitly labeled — verify before sending)`,
    ...s.assumptions.map((a) => `- ${a}`),
    ``,
    `---`,
    ``,
    target.envelope.content,
    ``,
    `_${PROPOSAL_DISCLOSURE}_`,
  ]
    .filter((l) => l !== '')
    .join('\n');
  return { ok: true, export: { format: 'markdown', content: md } };
}
