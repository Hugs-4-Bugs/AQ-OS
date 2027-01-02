// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Company Service (NEW-05, issue #211)
//
// Company CRM records + lead↔company associations (LeadCompany).
// Every query is tenant-scoped: userId (+ orgId where the model carries
// it). Deletion is guarded — a company still associated with leads
// cannot be deleted (honest error, no silent cascade).
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── Vocabulary ──────────────────────────────────────────────────────

export const LEAD_COMPANY_RELATIONSHIPS = ['contact', 'primary', 'partner', 'vendor'] as const;
export type LeadCompanyRelationship = (typeof LEAD_COMPANY_RELATIONSHIPS)[number];

export type CompanyResultCode =
  | 'validation'
  | 'not_found'
  | 'conflict'
  | 'invalid_input';

export type CompanyResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: CompanyResultCode };

// ── Domain normalization ────────────────────────────────────────────

/**
 * Normalize a domain/website value: lowercase, strip protocol, path,
 * query, hash, port and a leading "www." — so
 * "https://WWW.Acme.com/pricing" and "acme.com" compare equal.
 * Returns null for empty input.
 */
export function normalizeDomain(input: string | null | undefined): string | null {
  if (!input) return null;
  let value = input.trim().toLowerCase();
  if (!value) return null;
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''); // protocol
  value = value.split('/')[0].split('?')[0].split('#')[0]; // path/query/hash
  value = value.split(':')[0]; // port
  value = value.replace(/^www\./, '');
  return value || null;
}

// ── Types ───────────────────────────────────────────────────────────

export interface CreateCompanyInput {
  userId: string;
  orgId?: string | null;
  name: string;
  domain?: string | null;
  industry?: string | null;
  size?: string | null;
  website?: string | null;
  phone?: string | null;
  address?: string | null;
  notes?: string | null;
  createdBy?: string | null;
}

export interface UpdateCompanyInput {
  companyId: string;
  userId: string;
  name?: string;
  domain?: string | null;
  industry?: string | null;
  size?: string | null;
  website?: string | null;
  phone?: string | null;
  address?: string | null;
  notes?: string | null;
}

export interface AssociateLeadInput {
  userId: string;
  leadId: string;
  companyId: string;
  relationship?: string;
  title?: string | null;
  isPrimary?: boolean;
}

export interface DisassociateLeadInput {
  userId: string;
  leadId: string;
  companyId: string;
}

export interface CompanyRecord {
  id: string;
  userId: string;
  orgId: string | null;
  name: string;
  domain: string | null;
}

// ── Core operations ─────────────────────────────────────────────────

export async function createCompany(
  input: CreateCompanyInput
): Promise<CompanyResult<{ company: CompanyRecord }>> {
  if (!input.userId) {
    return { ok: false, error: 'userId is required.', code: 'validation' };
  }
  const name = (input.name ?? '').trim();
  if (!name) {
    return { ok: false, error: 'Company name is required.', code: 'validation' };
  }
  if (name.length > 200) {
    return { ok: false, error: 'Company name must be at most 200 characters.', code: 'validation' };
  }
  const domain = normalizeDomain(input.domain ?? input.website);
  const website = (input.website ?? '').trim() || null;

  // Dedupe check in the same scope: the same name OR the same normalized
  // domain already exists for this user (+org). The SQLite
  // unique(userId, orgId, name) is exact-match only, so the service
  // performs the honest domain-aware check on top.
  const scope = { userId: input.userId, orgId: input.orgId ?? null };
  const existingByName = await db.company.findFirst({
    where: { ...scope, name },
    select: { id: true, name: true },
  });
  if (existingByName) {
    return {
      ok: false,
      error: `A company named "${name}" already exists in this workspace.`,
      code: 'conflict',
    };
  }
  if (domain) {
    const existingByDomain = await db.company.findFirst({
      where: { ...scope, domain },
      select: { id: true, name: true },
    });
    if (existingByDomain) {
      return {
        ok: false,
        error: `A company with domain ${domain} already exists in this workspace ("${existingByDomain.name}").`,
        code: 'conflict',
      };
    }
  }

  const company = await db.company.create({
    data: {
      userId: input.userId,
      orgId: input.orgId ?? null,
      name,
      domain,
      industry: (input.industry ?? '').trim() || null,
      size: (input.size ?? '').trim() || null,
      website,
      phone: (input.phone ?? '').trim() || null,
      address: (input.address ?? '').trim() || null,
      notes: (input.notes ?? '').trim() || null,
      createdBy: input.createdBy ?? input.userId,
    },
  });
  return { ok: true, company };
}

export async function getCompany(
  companyId: string,
  userId: string
): Promise<CompanyResult<{ company: unknown }>> {
  const company = await db.company.findFirst({
    where: { id: companyId, userId },
  });
  if (!company) {
    return { ok: false, error: 'Company not found.', code: 'not_found' };
  }
  // Plain additive tables carry no Prisma relations — assemble the
  // lead associations with explicit tenant-scoped two-step fetches.
  const associations = await db.leadCompany.findMany({
    where: { companyId, userId },
    orderBy: { createdAt: 'desc' as const },
  });
  const leadIds = associations.map((a) => a.leadId);
  const leads = leadIds.length
    ? await db.lead.findMany({ where: { id: { in: leadIds }, userId } })
    : [];
  const leadById = new Map(leads.map((l) => [l.id, l]));
  return {
    ok: true,
    company: {
      ...company,
      leadCompany: associations.map((a) => ({ ...a, lead: leadById.get(a.leadId) ?? null })),
    },
  };
}

export async function updateCompany(
  input: UpdateCompanyInput
): Promise<CompanyResult<{ company: CompanyRecord }>> {
  const existing = await db.company.findFirst({
    where: { id: input.companyId, userId: input.userId },
  });
  if (!existing) {
    return { ok: false, error: 'Company not found.', code: 'not_found' };
  }
  const data: Record<string, string | null> = {};
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) {
      return { ok: false, error: 'Company name cannot be empty.', code: 'validation' };
    }
    if (name !== existing.name) {
      const duplicate = await db.company.findFirst({
        where: { userId: input.userId, orgId: existing.orgId, name },
        select: { id: true },
      });
      if (duplicate && duplicate.id !== existing.id) {
        return {
          ok: false,
          error: `A company named "${name}" already exists in this workspace.`,
          code: 'conflict',
        };
      }
    }
    data.name = name;
  }
  if (input.domain !== undefined) {
    data.domain = normalizeDomain(input.domain);
  }
  if (input.website !== undefined) data.website = (input.website ?? '').trim() || null;
  if (input.industry !== undefined) data.industry = (input.industry ?? '').trim() || null;
  if (input.size !== undefined) data.size = (input.size ?? '').trim() || null;
  if (input.phone !== undefined) data.phone = (input.phone ?? '').trim() || null;
  if (input.address !== undefined) data.address = (input.address ?? '').trim() || null;
  if (input.notes !== undefined) data.notes = (input.notes ?? '').trim() || null;

  const company = await db.company.update({
    where: { id: existing.id },
    data,
  });
  return { ok: true, company };
}

export async function listCompanies(params: {
  userId: string;
  search?: string;
  limit?: number;
  offset?: number;
}) {
  const where: Record<string, unknown> = { userId: params.userId };
  const search = params.search?.trim();
  if (search) {
    where.OR = [{ name: { contains: search } }, { domain: { contains: search } }];
  }
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
  const offset = Math.max(params.offset ?? 0, 0);
  const [companies, total] = await Promise.all([
    db.company.findMany({
      where,
      orderBy: { name: 'asc' as const },
      take: limit,
      skip: offset,
    }),
    db.company.count({ where }),
  ]);
  // Plain tables carry no Prisma relations — attach association ids via a
  // tenant-scoped second fetch instead of an include.
  const companyIds = companies.map((c) => c.id);
  const associations = companyIds.length
    ? await db.leadCompany.findMany({
        where: { companyId: { in: companyIds }, userId: params.userId },
        select: { id: true, companyId: true },
      })
    : [];
  return {
    companies: companies.map((c) => ({
      ...c,
      leadCompany: associations.filter((a) => a.companyId === c.id).map((a) => ({ id: a.id })),
    })),
    total,
    limit,
    offset,
  };
}

export async function deleteCompany(
  companyId: string,
  userId: string
): Promise<CompanyResult<{ deleted: boolean }>> {
  const existing = await db.company.findFirst({
    where: { id: companyId, userId },
  });
  if (!existing) {
    return { ok: false, error: 'Company not found.', code: 'not_found' };
  }
  const associatedLeads = await db.leadCompany.count({
    where: { companyId: existing.id },
  });
  if (associatedLeads > 0) {
    return {
      ok: false,
      error: `Cannot delete "${existing.name}" — ${associatedLeads} lead(s) are still associated with this company. Disassociate them first.`,
      code: 'conflict',
    };
  }
  await db.company.delete({ where: { id: existing.id } });
  return { ok: true, deleted: true };
}

// ── Lead ↔ company associations ────────────────────────────────────

export async function associateLeadToCompany(
  input: AssociateLeadInput
): Promise<CompanyResult<{ association: unknown }>> {
  if (!input.leadId || !input.companyId) {
    return { ok: false, error: 'leadId and companyId are required.', code: 'validation' };
  }
  const relationship = input.relationship ?? 'contact';
  if (!LEAD_COMPANY_RELATIONSHIPS.includes(relationship as LeadCompanyRelationship)) {
    return {
      ok: false,
      error: `relationship must be one of ${LEAD_COMPANY_RELATIONSHIPS.join(', ')}.`,
      code: 'validation',
    };
  }

  // Tenant guard: BOTH the lead and the company must belong to the same
  // user scope. If both carry an orgId, the orgs must match too.
  const lead = await db.lead.findFirst({
    where: { id: input.leadId, userId: input.userId },
    select: { id: true, orgId: true, isActive: true },
  });
  if (!lead) {
    return { ok: false, error: 'Lead not found in your workspace.', code: 'not_found' };
  }
  const company = await db.company.findFirst({
    where: { id: input.companyId, userId: input.userId },
    select: { id: true, orgId: true },
  });
  if (!company) {
    return { ok: false, error: 'Company not found in your workspace.', code: 'not_found' };
  }
  if (lead.orgId && company.orgId && lead.orgId !== company.orgId) {
    return {
      ok: false,
      error: 'Lead and company belong to different workspaces.',
      code: 'validation',
    };
  }

  const already = await db.leadCompany.findFirst({
    where: { leadId: lead.id, companyId: company.id },
    select: { id: true },
  });
  if (already) {
    return {
      ok: false,
      error: 'This lead is already associated with this company.',
      code: 'conflict',
    };
  }

  const association = await db.leadCompany.create({
    data: {
      leadId: lead.id,
      companyId: company.id,
      userId: input.userId,
      orgId: company.orgId ?? lead.orgId ?? null,
      relationship,
      title: (input.title ?? '').trim() || null,
      isPrimary: input.isPrimary ?? false,
    },
  });
  return { ok: true, association };
}

export async function disassociateLeadFromCompany(
  input: DisassociateLeadInput
): Promise<CompanyResult<{ removed: boolean }>> {
  if (!input.leadId || !input.companyId) {
    return { ok: false, error: 'leadId and companyId are required.', code: 'validation' };
  }
  // Tenant scope: the association row must exist AND belong to the user.
  const association = await db.leadCompany.findFirst({
    where: { leadId: input.leadId, companyId: input.companyId, userId: input.userId },
    select: { id: true },
  });
  if (!association) {
    return { ok: false, error: 'Association not found in your workspace.', code: 'not_found' };
  }
  await db.leadCompany.delete({ where: { id: association.id } });
  return { ok: true, removed: true };
}

export async function listCompaniesForLead(leadId: string, userId: string) {
  const associations = await db.leadCompany.findMany({
    where: { leadId, userId },
    orderBy: { createdAt: 'desc' as const },
  });
  const companyIds = associations.map((a) => a.companyId);
  const companies = companyIds.length
    ? await db.company.findMany({ where: { id: { in: companyIds }, userId } })
    : [];
  const companyById = new Map(companies.map((c) => [c.id, c]));
  return associations.map((a) => ({
    ...a,
    company: companyById.get(a.companyId) ?? null,
  }));
}
