// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Public API v1 — Tenant-Scoped Data Queries (NEW-07)
//
// Every function takes the ApiKeyContext produced by withApiKey and
// derives its Prisma `where` clause EXCLUSIVELY from that context:
//
//   - workspace-bound key (orgId set)  → rows stamped with that orgId
//   - personal key (orgId null)        → rows owned by the key's userId
//
// This mirrors the canonical scoping used by GET/POST /api/leads and can
// never be widened by request parameters — there is no tenant bypass.
// All returned objects are plain serializable data (dates as ISO
// strings) so route handlers can NextResponse.json them directly.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { checkApiKeyLeadLimit } from '@/lib/api-key-service';
import type { ApiKeyContext } from '@/lib/api-v1/middleware';

// ===== SHARED TYPES / ERROR CONTRACT =====

/** Typed v1 error thrown by these functions; routes map it to the
 *  uniform middleware error contract. */
export class V1ApiError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface V1Pagination {
  limit: number;
  offset: number;
}

export const V1_DEFAULT_LIMIT = 20;
export const V1_MAX_LIMIT = 100;

function clampPagination(pagination?: Partial<V1Pagination>): V1Pagination {
  const limitRaw = pagination?.limit ?? V1_DEFAULT_LIMIT;
  const limit = Math.min(V1_MAX_LIMIT, Math.max(1, Math.floor(Number.isFinite(limitRaw) ? limitRaw : V1_DEFAULT_LIMIT)));
  const offsetRaw = pagination?.offset ?? 0;
  const offset = Math.max(0, Math.floor(Number.isFinite(offsetRaw) ? offsetRaw : 0));
  return { limit, offset };
}

/** Tenant `where` fragment derived ONLY from the API key record. */
function tenantWhere(context: ApiKeyContext): Record<string, unknown> {
  // Same rule as the canonical /api/leads list: an org-bound key sees the
  // workspace, a personal key sees only its owner's rows.
  if (context.orgId) return { orgId: context.orgId };
  return { userId: context.userId };
}

// ===== LEADS =====

const LEAD_ORDER_BY_FIELDS = [
  'createdAt',
  'updatedAt',
  'businessName',
  'stage',
  'city',
  'country',
  'rating',
] as const;
export type V1LeadOrderByField = (typeof LEAD_ORDER_BY_FIELDS)[number];

export interface V1LeadFilters {
  /** Exact stage match (e.g. "contacted"). */
  stage?: string;
  /** businessName contains (case-insensitive on SQLite). */
  search?: string;
  city?: string;
  country?: string;
  email?: string;
  /** Single tag; matched against the JSON array stored in Lead.tags. */
  tags?: string;
}

export interface V1ListLeadsParams {
  apiKeyContext: ApiKeyContext;
  filters?: V1LeadFilters;
  pagination?: Partial<V1Pagination>;
  orderBy?: V1LeadOrderByField;
  orderDirection?: 'asc' | 'desc';
}

/** Safe, whitelisted lead projection for the public API. */
const LEAD_SELECT = {
  id: true,
  businessName: true,
  ownerName: true,
  website: true,
  email: true,
  phone: true,
  city: true,
  country: true,
  niche: true,
  stage: true,
  tags: true,
  rating: true,
  source: true,
  createdAt: true,
  updatedAt: true,
} as const;

type LeadRow = {
  id: string;
  businessName: string;
  ownerName: string | null;
  website: string | null;
  email: string | null;
  phone: string | null;
  city: string | null;
  country: string | null;
  niche: string | null;
  stage: string;
  tags: string;
  rating: number | null;
  source: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function serializeLead(lead: LeadRow) {
  let tags: unknown = lead.tags;
  try {
    tags = JSON.parse(lead.tags || '[]');
  } catch {
    tags = [];
  }
  return {
    id: lead.id,
    businessName: lead.businessName,
    ownerName: lead.ownerName,
    website: lead.website,
    email: lead.email,
    phone: lead.phone,
    city: lead.city,
    country: lead.country,
    niche: lead.niche,
    stage: lead.stage,
    tags,
    rating: lead.rating,
    source: lead.source,
    createdAt: lead.createdAt.toISOString(),
    updatedAt: lead.updatedAt.toISOString(),
  };
}

export async function v1ListLeads(params: V1ListLeadsParams): Promise<{
  leads: ReturnType<typeof serializeLead>[];
  total: number;
  limit: number;
  offset: number;
}> {
  const { apiKeyContext, filters = {}, pagination, orderBy, orderDirection } = params;
  const page = clampPagination(pagination);

  const orderByField: V1LeadOrderByField = orderBy ?? 'createdAt';
  if (!LEAD_ORDER_BY_FIELDS.includes(orderByField)) {
    throw new V1ApiError(400, 'VALIDATION_ERROR', `Invalid orderBy field. Allowed: ${LEAD_ORDER_BY_FIELDS.join(', ')}.`, {
      orderBy,
    });
  }
  const dir = orderDirection === 'asc' ? 'asc' : 'desc';

  // Whitelisted filters ONLY — unknown query params are ignored, never
  // interpreted. No filter can widen the tenant scope.
  const where: Record<string, unknown> = { ...tenantWhere(apiKeyContext), isActive: true, deletedAt: null };
  if (filters.stage) where.stage = filters.stage;
  if (filters.search) where.businessName = { contains: filters.search };
  if (filters.city) where.city = { contains: filters.city };
  if (filters.country) where.country = { contains: filters.country };
  if (filters.email) where.email = { contains: filters.email };
  if (filters.tags) where.tags = { contains: JSON.stringify(filters.tags) };

  const [rows, total] = await Promise.all([
    db.lead.findMany({
      where,
      select: LEAD_SELECT,
      orderBy: { [orderByField]: dir },
      skip: page.offset,
      take: page.limit,
    }),
    db.lead.count({ where }),
  ]);

  return { leads: rows.map(serializeLead), total, limit: page.limit, offset: page.offset };
}

export async function v1GetLead(
  id: string,
  context: ApiKeyContext
): Promise<ReturnType<typeof serializeLead> | null> {
  const lead = await db.lead.findFirst({
    where: { id, ...tenantWhere(context), isActive: true, deletedAt: null },
    select: LEAD_SELECT,
  });
  return lead ? serializeLead(lead) : null;
}

// ===== LEAD CREATE =====

export interface V1CreateLeadInput {
  businessName: unknown;
  website?: unknown;
  email?: unknown;
  phone?: unknown;
  city?: unknown;
  country?: unknown;
  niche?: unknown;
  ownerName?: unknown;
}

function optionalTrimmedString(value: unknown, field: string, maxLength: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new V1ApiError(400, 'VALIDATION_ERROR', `${field} must be a string.`, { field });
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength) {
    throw new V1ApiError(400, 'VALIDATION_ERROR', `${field} must be at most ${maxLength} characters.`, { field });
  }
  return trimmed;
}

/** Resolve the key owner's effective plan (subscription > user.plan > free). */
async function resolveUserPlan(userId: string): Promise<string> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      plan: true,
      subscriptions: {
        where: { status: { in: ['active', 'trialing'] } },
        select: { plan: true },
        orderBy: { createdAt: 'desc' },
        take: 1,
      },
    },
  });
  return user?.subscriptions?.[0]?.plan || user?.plan || 'free';
}

export async function v1CreateLead(
  input: V1CreateLeadInput,
  context: ApiKeyContext
): Promise<{ lead: ReturnType<typeof serializeLead> }> {
  // 1. Validate the minimal safe field set.
  const businessName = optionalTrimmedString(input.businessName, 'businessName', 200);
  if (!businessName) {
    throw new V1ApiError(400, 'VALIDATION_ERROR', 'businessName is required (non-empty string).', {
      field: 'businessName',
    });
  }
  const website = optionalTrimmedString(input.website, 'website', 500);
  const email = optionalTrimmedString(input.email, 'email', 320);
  const phone = optionalTrimmedString(input.phone, 'phone', 40);
  const city = optionalTrimmedString(input.city, 'city', 120);
  const country = optionalTrimmedString(input.country, 'country', 120);
  const niche = optionalTrimmedString(input.niche, 'niche', 120);
  const ownerName = optionalTrimmedString(input.ownerName, 'ownerName', 200);

  // 2. Enforce the plan's monthly lead quota BEFORE creating anything.
  //    Honest rejection — no silent cap, no partial create.
  const plan = await resolveUserPlan(context.userId);
  const leadLimit = await checkApiKeyLeadLimit(context.apiKeyId, plan);
  if (!leadLimit.allowed) {
    throw new V1ApiError(
      403,
      'LEAD_LIMIT_EXCEEDED',
      `Monthly lead creation limit reached for this API key (${leadLimit.used}/${leadLimit.limit} on the ${plan} plan).`,
      { limit: leadLimit.limit, used: leadLimit.used, plan }
    );
  }

  // 3. Create with normalized data and the key's tenant stamps:
  //    workspace keys stamp BOTH orgId and the owning userId; personal
  //    keys stamp only the owner (mirrors POST /api/leads).
  const created = await db.lead.create({
    data: {
      businessName,
      website,
      email,
      phone,
      city,
      country,
      niche,
      ownerName,
      stage: 'discovered',
      hasWebsite: Boolean(website),
      source: 'api_v1',
      ...(context.orgId ? { orgId: context.orgId } : {}),
      userId: context.userId,
    } as never,
    select: LEAD_SELECT,
  });

  return { lead: serializeLead(created as LeadRow) };
}

// ===== LEAD ACTIVITIES =====

export async function v1ListLeadActivities(
  leadId: string,
  context: ApiKeyContext,
  pagination?: Partial<V1Pagination>
): Promise<{
  activities: Array<{
    id: string;
    type: string;
    description: string;
    createdAt: string;
  }>;
  total: number;
  limit: number;
  offset: number;
}> {
  const page = clampPagination(pagination);
  // Ownership check: the lead must exist inside the key's tenant scope.
  const lead = await db.lead.findFirst({
    where: { id: leadId, ...tenantWhere(context), isActive: true, deletedAt: null },
    select: { id: true },
  });
  if (!lead) return { activities: [], total: 0, limit: page.limit, offset: page.offset };

  const where = { leadId };
  const [rows, total] = await Promise.all([
    db.leadActivity.findMany({
      where,
      select: { id: true, type: true, description: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      skip: page.offset,
      take: page.limit,
    }),
    db.leadActivity.count({ where }),
  ]);

  return {
    activities: rows.map((a) => ({
      id: a.id,
      type: a.type,
      description: a.description,
      createdAt: a.createdAt.toISOString(),
    })),
    total,
    limit: page.limit,
    offset: page.offset,
  };
}

// ===== MEETINGS =====

const MEETING_SELECT = {
  id: true,
  title: true,
  description: true,
  meetingType: true,
  platform: true,
  meetingUrl: true,
  status: true,
  startDateTime: true,
  endDateTime: true,
  timezone: true,
  leadId: true,
  dealId: true,
  createdAt: true,
} as const;

type MeetingRow = {
  id: string;
  title: string;
  description: string | null;
  meetingType: string;
  platform: string;
  meetingUrl: string | null;
  status: string;
  startDateTime: Date;
  endDateTime: Date;
  timezone: string;
  leadId: string | null;
  dealId: string | null;
  createdAt: Date;
};

function serializeMeeting(m: MeetingRow) {
  return {
    id: m.id,
    title: m.title,
    description: m.description,
    meetingType: m.meetingType,
    platform: m.platform,
    meetingUrl: m.meetingUrl,
    status: m.status,
    startDateTime: m.startDateTime.toISOString(),
    endDateTime: m.endDateTime.toISOString(),
    timezone: m.timezone,
    leadId: m.leadId,
    dealId: m.dealId,
    createdAt: m.createdAt.toISOString(),
  };
}

export async function v1ListMeetings(
  context: ApiKeyContext,
  pagination?: Partial<V1Pagination>
): Promise<{
  meetings: ReturnType<typeof serializeMeeting>[];
  total: number;
  limit: number;
  offset: number;
}> {
  const page = clampPagination(pagination);
  const where = tenantWhere(context);
  const [rows, total] = await Promise.all([
    db.meeting.findMany({
      where,
      select: MEETING_SELECT,
      orderBy: { startDateTime: 'desc' },
      skip: page.offset,
      take: page.limit,
    }),
    db.meeting.count({ where }),
  ]);
  return { meetings: rows.map(serializeMeeting), total, limit: page.limit, offset: page.offset };
}

export async function v1GetMeeting(
  id: string,
  context: ApiKeyContext
): Promise<ReturnType<typeof serializeMeeting> | null> {
  const meeting = await db.meeting.findFirst({
    where: { id, ...tenantWhere(context) },
    select: MEETING_SELECT,
  });
  return meeting ? serializeMeeting(meeting) : null;
}

// ===== DEALS =====

const DEAL_SELECT = {
  id: true,
  title: true,
  status: true,
  projectType: true,
  projectScope: true,
  proposedPrice: true,
  finalPrice: true,
  currency: true,
  implementationTimeline: true,
  leadId: true,
  createdAt: true,
  updatedAt: true,
} as const;

type DealRow = {
  id: string;
  title: string | null;
  status: string;
  projectType: string | null;
  projectScope: string | null;
  proposedPrice: number | null;
  finalPrice: number | null;
  currency: string;
  implementationTimeline: string | null;
  leadId: string;
  createdAt: Date;
  updatedAt: Date;
};

function serializeDeal(d: DealRow) {
  return {
    id: d.id,
    title: d.title,
    status: d.status,
    projectType: d.projectType,
    projectScope: d.projectScope,
    proposedPrice: d.proposedPrice,
    finalPrice: d.finalPrice,
    currency: d.currency,
    implementationTimeline: d.implementationTimeline,
    leadId: d.leadId,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}

export async function v1ListDeals(
  context: ApiKeyContext,
  pagination?: Partial<V1Pagination>
): Promise<{
  deals: ReturnType<typeof serializeDeal>[];
  total: number;
  limit: number;
  offset: number;
}> {
  const page = clampPagination(pagination);
  const where = tenantWhere(context);
  const [rows, total] = await Promise.all([
    db.deal.findMany({
      where,
      select: DEAL_SELECT,
      orderBy: { createdAt: 'desc' },
      skip: page.offset,
      take: page.limit,
    }),
    db.deal.count({ where }),
  ]);
  return { deals: rows.map(serializeDeal), total, limit: page.limit, offset: page.offset };
}

export async function v1GetDeal(
  id: string,
  context: ApiKeyContext
): Promise<ReturnType<typeof serializeDeal> | null> {
  const deal = await db.deal.findFirst({
    where: { id, ...tenantWhere(context) },
    select: DEAL_SELECT,
  });
  return deal ? serializeDeal(deal) : null;
}

// ===== PIPELINE SUMMARY (MCP tool support) =====

/**
 * Per-stage lead counts for the key's tenant (used by the MCP
 * list_pipeline_summary tool). Counts are capped by `limit` per stage
 * (bounded work); stages with zero leads are omitted for brevity.
 */
export async function v1GetPipelineSummary(
  context: ApiKeyContext,
  pagination?: { limit?: number }
): Promise<Array<{ stage: string; leadCount: number }>> {
  const limit = Math.min(Math.max(1, pagination?.limit ?? 100), 1000);
  const where: Record<string, unknown> = { ...tenantWhere(context), isActive: true, deletedAt: null };
  const grouped = await db.lead.groupBy({
    by: ['stage'],
    where,
    _count: { _all: true },
  });
  return grouped
    .map((g) => ({ stage: g.stage, leadCount: Math.min(g._count._all, limit) }))
    .sort((a, b) => b.leadCount - a.leadCount);
}

// ===== WORKSPACE =====

/**
 * Honest minimal workspace descriptor for the key's tenant: the owning
 * user, the workspace (if the key is workspace-bound), and the resolved
 * plan. No seat/billing internals are exposed.
 */
export async function v1GetWorkspace(
  context: ApiKeyContext
): Promise<{
  user: { id: string };
  organization: { id: string; name: string } | null;
  plan: string;
  apiKey: { id: string; environment: string; scopes: string[]; rateLimitPerHour: number };
}> {
  const plan = await resolveUserPlan(context.userId);

  let organization: { id: string; name: string } | null = null;
  if (context.orgId) {
    const org = await db.organization.findUnique({
      where: { id: context.orgId },
      select: { id: true, name: true },
    });
    organization = org ? { id: org.id, name: org.name } : null;
  }

  return {
    user: { id: context.userId },
    organization,
    plan,
    apiKey: {
      id: context.apiKeyId,
      environment: context.environment,
      scopes: context.scopes,
      rateLimitPerHour: context.rateLimitPerHour,
    },
  };
}
