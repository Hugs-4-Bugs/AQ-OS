// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: CRM Company Service (NEW-05)
// Covers: CRUD, domain normalization, tenant isolation, dedupe,
// associate/disassociate guards, delete-with-leads blocked.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    company: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    lead: {
      findFirst: vi.fn(),
    },
    leadCompany: {
      count: vi.fn(),
      create: vi.fn(),
      findFirst: vi.fn(),
      delete: vi.fn(),
      findMany: vi.fn(),
    },
  },
}));

import {
  createCompany,
  getCompany,
  updateCompany,
  listCompanies,
  deleteCompany,
  associateLeadToCompany,
  disassociateLeadFromCompany,
  normalizeDomain,
  LEAD_COMPANY_RELATIONSHIPS,
} from '@/lib/crm/company-service';
import { db } from '@/lib/db';

const mockDb = db as any;

const baseCompany = (overrides: Record<string, unknown> = {}) => ({
  id: 'company-1',
  userId: 'user-1',
  orgId: null,
  name: 'Acme Ltd',
  domain: 'acme.com',
  industry: 'retail',
  size: null,
  website: 'https://acme.com',
  phone: null,
  address: null,
  notes: null,
  createdBy: 'user-1',
  ...overrides,
});

const baseLead = (overrides: Record<string, unknown> = {}) => ({
  id: 'lead-1',
  userId: 'user-1',
  orgId: null,
  businessName: 'Acme Lead',
  isActive: true,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.company.findFirst.mockResolvedValue(null);
  mockDb.company.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseCompany(),
    ...data,
  }));
  mockDb.company.update.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => ({ ...baseCompany(), ...data })
  );
  mockDb.company.delete.mockResolvedValue(baseCompany());
  mockDb.company.findMany.mockResolvedValue([]);
  mockDb.company.count.mockResolvedValue(0);
  mockDb.lead.findFirst.mockResolvedValue(baseLead());
  mockDb.leadCompany.count.mockResolvedValue(0);
  mockDb.leadCompany.findFirst.mockResolvedValue(null);
  mockDb.leadCompany.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'assoc-1',
      relationship: 'contact',
      isPrimary: false,
      ...data,
    })
  );
  mockDb.leadCompany.delete.mockResolvedValue({});
  mockDb.leadCompany.findMany.mockResolvedValue([]);
});

describe('normalizeDomain', () => {
  it('strips protocol, path, port and www, lowercases', () => {
    expect(normalizeDomain('https://WWW.Acme.com/pricing?x=1')).toBe('acme.com');
    expect(normalizeDomain('http://acme.com:8080/about')).toBe('acme.com');
    expect(normalizeDomain('  Acme.COM ')).toBe('acme.com');
  });

  it('returns null for empty input', () => {
    expect(normalizeDomain('')).toBeNull();
    expect(normalizeDomain(null)).toBeNull();
    expect(normalizeDomain('   ')).toBeNull();
  });
});

describe('createCompany', () => {
  it('creates a company with a normalized domain', async () => {
    const res = await createCompany({
      userId: 'user-1',
      name: 'Acme Ltd',
      website: 'https://www.acme.com/about',
    });
    expect(res.ok).toBe(true);
    const createArgs = mockDb.company.create.mock.calls[0][0].data;
    expect(createArgs.domain).toBe('acme.com');
    expect(createArgs.name).toBe('Acme Ltd');
    expect(createArgs.userId).toBe('user-1');
    expect(createArgs.orgId).toBeNull();
  });

  it('rejects an empty name without touching the DB', async () => {
    const res = await createCompany({ userId: 'user-1', name: '   ' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('name is required');
    }
    expect(mockDb.company.create).not.toHaveBeenCalled();
  });

  it('rejects a duplicate name in the same scope (honest conflict)', async () => {
    mockDb.company.findFirst.mockResolvedValueOnce(baseCompany({ id: 'existing' }));
    const res = await createCompany({ userId: 'user-1', name: 'Acme Ltd' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('already exists');
    }
    expect(mockDb.company.create).not.toHaveBeenCalled();
  });

  it('rejects a duplicate normalized domain in the same scope', async () => {
    // First findFirst (name check) → null; second (domain check) → existing.
    mockDb.company.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(baseCompany({ name: 'Other Co', domain: 'acme.com' }));
    const res = await createCompany({
      userId: 'user-1',
      name: 'Fresh Name',
      domain: 'https://WWW.acme.com/pricing',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
  });

  it('scopes the dedupe check to the user + org', async () => {
    await createCompany({ userId: 'user-1', orgId: 'org-1', name: 'Acme Ltd' });
    const where = mockDb.company.findFirst.mock.calls[0][0].where;
    expect(where.userId).toBe('user-1');
    expect(where.orgId).toBe('org-1');
    expect(where.name).toBe('Acme Ltd');
  });
});

describe('getCompany (tenant isolation)', () => {
  it('returns the company with its lead associations when owned', async () => {
    mockDb.company.findFirst.mockResolvedValueOnce({
      ...baseCompany(),
      leadCompany: [{ id: 'a1', lead: baseLead() }],
    });
    const res = await getCompany('company-1', 'user-1');
    expect(res.ok).toBe(true);
    const where = mockDb.company.findFirst.mock.calls[0][0].where;
    expect(where).toEqual({ id: 'company-1', userId: 'user-1' });
  });

  it('returns not_found when the company belongs to another user', async () => {
    mockDb.company.findFirst.mockResolvedValueOnce(null);
    const res = await getCompany('company-1', 'user-2');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

describe('updateCompany', () => {
  it('updates editable fields and normalizes the domain', async () => {
    mockDb.company.findFirst.mockResolvedValueOnce(baseCompany());
    const res = await updateCompany({
      companyId: 'company-1',
      userId: 'user-1',
      domain: 'https://acme.com/x',
      industry: 'software',
    });
    expect(res.ok).toBe(true);
    const updateArgs = mockDb.company.update.mock.calls[0][0];
    expect(updateArgs.where).toEqual({ id: 'company-1' });
    expect(updateArgs.data.domain).toBe('acme.com');
    expect(updateArgs.data.industry).toBe('software');
  });

  it('rejects a rename onto an existing name in the same scope', async () => {
    mockDb.company.findFirst
      .mockResolvedValueOnce(baseCompany()) // existing company
      .mockResolvedValueOnce({ id: 'other' }); // duplicate name check
    const res = await updateCompany({ companyId: 'company-1', userId: 'user-1', name: 'Other Co' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
  });

  it('rejects an empty name', async () => {
    mockDb.company.findFirst.mockResolvedValueOnce(baseCompany());
    const res = await updateCompany({ companyId: 'company-1', userId: 'user-1', name: '  ' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });

  it('not_found when the company is not owned by the user', async () => {
    mockDb.company.findFirst.mockResolvedValueOnce(null);
    const res = await updateCompany({ companyId: 'company-1', userId: 'user-2', name: 'X' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

describe('listCompanies', () => {
  it('searches name/domain and paginates within bounds', async () => {
    await listCompanies({ userId: 'user-1', search: 'acme', limit: 500, offset: -5 });
    const where = mockDb.company.findMany.mock.calls[0][0].where;
    expect(where.userId).toBe('user-1');
    expect(where.OR).toEqual([
      { name: { contains: 'acme' } },
      { domain: { contains: 'acme' } },
    ]);
    const args = mockDb.company.findMany.mock.calls[0][0];
    expect(args.take).toBe(200); // clamped from 500
    expect(args.skip).toBe(0); // clamped from -5
  });
});

describe('deleteCompany', () => {
  it('blocks deletion while leads are still associated', async () => {
    mockDb.company.findFirst.mockResolvedValueOnce(baseCompany());
    mockDb.leadCompany.count.mockResolvedValueOnce(3);
    const res = await deleteCompany('company-1', 'user-1');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('3 lead(s)');
    }
    expect(mockDb.company.delete).not.toHaveBeenCalled();
  });

  it('deletes when no leads are associated', async () => {
    mockDb.company.findFirst.mockResolvedValueOnce(baseCompany());
    mockDb.leadCompany.count.mockResolvedValueOnce(0);
    const res = await deleteCompany('company-1', 'user-1');
    expect(res.ok).toBe(true);
    expect(mockDb.company.delete).toHaveBeenCalledWith({ where: { id: 'company-1' } });
  });

  it('not_found when the company is not owned by the user', async () => {
    mockDb.company.findFirst.mockResolvedValueOnce(null);
    const res = await deleteCompany('company-1', 'user-2');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

describe('associateLeadToCompany', () => {
  it('creates the association with validated data', async () => {
    mockDb.company.findFirst.mockResolvedValueOnce(baseCompany());
    const res = await associateLeadToCompany({
      userId: 'user-1',
      leadId: 'lead-1',
      companyId: 'company-1',
      relationship: 'primary',
      title: 'Owner',
      isPrimary: true,
    });
    expect(res.ok).toBe(true);
    const data = mockDb.leadCompany.create.mock.calls[0][0].data;
    expect(data.leadId).toBe('lead-1');
    expect(data.companyId).toBe('company-1');
    expect(data.userId).toBe('user-1');
    expect(data.relationship).toBe('primary');
    expect(data.title).toBe('Owner');
    expect(data.isPrimary).toBe(true);
  });

  it('rejects an invalid relationship', async () => {
    const res = await associateLeadToCompany({
      userId: 'user-1',
      leadId: 'lead-1',
      companyId: 'company-1',
      relationship: 'best-friend',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain(LEAD_COMPANY_RELATIONSHIPS.join(', '));
    }
  });

  it('tenant guard: lead not owned by the user → not_found', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce(null);
    const res = await associateLeadToCompany({
      userId: 'user-1',
      leadId: 'lead-1',
      companyId: 'company-1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
    expect(mockDb.leadCompany.create).not.toHaveBeenCalled();
  });

  it('tenant guard: company not owned by the user → not_found', async () => {
    mockDb.company.findFirst.mockResolvedValueOnce(null);
    const res = await associateLeadToCompany({
      userId: 'user-1',
      leadId: 'lead-1',
      companyId: 'company-1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
    expect(mockDb.leadCompany.create).not.toHaveBeenCalled();
  });

  it('rejects a cross-workspace (org mismatch) association', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce(baseLead({ orgId: 'org-A' }));
    mockDb.company.findFirst.mockResolvedValueOnce(baseCompany({ orgId: 'org-B' }));
    const res = await associateLeadToCompany({
      userId: 'user-1',
      leadId: 'lead-1',
      companyId: 'company-1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('different workspaces');
    }
    expect(mockDb.leadCompany.create).not.toHaveBeenCalled();
  });

  it('rejects an already-associated pair (unique conflict)', async () => {
    mockDb.company.findFirst.mockResolvedValueOnce(baseCompany());
    mockDb.leadCompany.findFirst.mockResolvedValueOnce({ id: 'assoc-existing' });
    const res = await associateLeadToCompany({
      userId: 'user-1',
      leadId: 'lead-1',
      companyId: 'company-1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('already associated');
    }
    expect(mockDb.leadCompany.create).not.toHaveBeenCalled();
  });
});

describe('disassociateLeadFromCompany', () => {
  it('removes the association when it belongs to the user', async () => {
    mockDb.leadCompany.findFirst.mockResolvedValueOnce({ id: 'assoc-1' });
    const res = await disassociateLeadFromCompany({
      userId: 'user-1',
      leadId: 'lead-1',
      companyId: 'company-1',
    });
    expect(res.ok).toBe(true);
    const where = mockDb.leadCompany.findFirst.mock.calls[0][0].where;
    expect(where).toEqual({ leadId: 'lead-1', companyId: 'company-1', userId: 'user-1' });
    expect(mockDb.leadCompany.delete).toHaveBeenCalledWith({ where: { id: 'assoc-1' } });
  });

  it('not_found when the association row is not in the user scope', async () => {
    mockDb.leadCompany.findFirst.mockResolvedValueOnce(null);
    const res = await disassociateLeadFromCompany({
      userId: 'user-2',
      leadId: 'lead-1',
      companyId: 'company-1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
    expect(mockDb.leadCompany.delete).not.toHaveBeenCalled();
  });
});
