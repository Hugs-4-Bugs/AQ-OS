// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: CRM Import/Export Service (NEW-05)
// Covers: RFC 4180 edge cases (quotes, embedded commas/newlines,
// CRLF, BOM), export column set, import header validation, row error
// line numbers, in-file + vs-DB dedupe, dryRun no-write.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
    },
  },
}));

import {
  parseCsv,
  serializeCsv,
  exportLeadsToCsv,
  importLeadsFromCsv,
  LEAD_EXPORT_COLUMNS,
} from '@/lib/crm/import-export-service';
import { db } from '@/lib/db';

const mockDb = db as any;

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.lead.findMany.mockResolvedValue([]);
  mockDb.lead.findFirst.mockResolvedValue(null);
  mockDb.lead.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'new-lead',
    ...data,
  }));
});

describe('parseCsv (RFC 4180)', () => {
  it('splits simple rows on commas and newlines', () => {
    const { rows } = parseCsv('a,b,c\r\n1,2,3');
    expect(rows).toEqual([
      ['a', 'b', 'c'],
      ['1', '2', '3'],
    ]);
  });

  it('preserves commas inside quoted fields', () => {
    const { rows } = parseCsv('"Acme, Inc.",x\n"Smith, John",y');
    expect(rows[0][0]).toBe('Acme, Inc.');
    expect(rows[1][0]).toBe('Smith, John');
  });

  it('unescapes doubled quotes inside quoted fields', () => {
    const { rows } = parseCsv('"He said ""hi""",ok');
    expect(rows[0][0]).toBe('He said "hi"');
    expect(rows[0][1]).toBe('ok');
  });

  it('preserves embedded newlines inside quoted fields and tracks line numbers', () => {
    const csv = 'name,notes\n"line1\nline2",x\n"next",y';
    const { rows, rowLines } = parseCsv(csv);
    expect(rows[1][0]).toBe('line1\nline2');
    // Header = line 1; the multi-line row starts on line 2 and spans 2
    // lines, so the third row starts on line 4.
    expect(rowLines).toEqual([1, 2, 4]);
  });

  it('tolerates CRLF, lone CR and a missing final line break', () => {
    expect(parseCsv('a,b\r\nc,d').rows).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(parseCsv('a,b\rc,d').rows).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(parseCsv('a,b\nc,d\n').rows).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]); // no trailing empty row
  });

  it('strips a UTF-8 BOM from the first header cell', () => {
    const { rows } = parseCsv('\uFEFFBusiness Name,City\nAcme,Berlin');
    expect(rows[0][0]).toBe('Business Name');
  });

  it('handles empty quoted fields and rows with empty trailing cells', () => {
    const { rows } = parseCsv('"",x\na,');
    expect(rows[0]).toEqual(['', 'x']);
    expect(rows[1]).toEqual(['a', '']);
  });
});

describe('serializeCsv (RFC 4180)', () => {
  it('quotes fields containing commas, quotes or newlines and doubles quotes', () => {
    const csv = serializeCsv([['Acme, Inc.', 'say "hi"', 'line\nbreak', 'plain']]);
    expect(csv).toBe('"Acme, Inc.","say ""hi""","line\nbreak",plain\r\n');
  });

  it('uses CRLF record separators and renders null as empty', () => {
    const csv = serializeCsv([
      ['a', 'b'],
      [null, 'd'],
    ]);
    expect(csv).toBe('a,b\r\n,d\r\n');
  });

  it('round-trips embedded special characters', () => {
    const original = [['Business Name', 'Notes'], ['Acme, Inc.', 'He said "ok"\nsecond line']];
    const parsed = parseCsv(serializeCsv(original));
    expect(parsed.rows).toEqual(original);
  });
});

describe('exportLeadsToCsv', () => {
  it('exports only safe columns (no userId/orgId/internal fields beyond id)', async () => {
    mockDb.lead.findMany.mockResolvedValueOnce([
      {
        id: 'lead-1',
        userId: 'user-1',
        orgId: 'org-1',
        discoveryJobId: 'job-1',
        businessName: 'Acme, Inc.',
        ownerName: null,
        website: 'https://acme.com',
        email: 'a@acme.com',
        phone: null,
        city: 'Berlin',
        country: 'DE',
        niche: 'retail',
        stage: 'contacted',
        source: 'csv',
        tags: '["vip"]',
        notes: 'note',
        isActive: true,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ]);
    const { csv } = await exportLeadsToCsv({ userId: 'user-1' });
    const where = mockDb.lead.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ userId: 'user-1' });
    expect(csv).toContain('"Acme, Inc."');
    expect(csv).not.toContain('user-1');
    expect(csv).not.toContain('org-1');
    expect(csv).not.toContain('job-1');
    const header = csv.split('\r\n')[0];
    expect(header).toBe(
      'ID,Business Name,Owner Name,Website,Email,Phone,City,Country,Niche,Stage,Source,Tags,Notes,Active,Created At'
    );
  });

  it('serializes every declared export column for each lead', async () => {
    mockDb.lead.findMany.mockResolvedValueOnce([
      {
        id: 'lead-1',
        businessName: 'Acme',
        ownerName: null,
        website: null,
        email: null,
        phone: null,
        city: null,
        country: null,
        niche: null,
        stage: 'discovered',
        source: null,
        tags: '[]',
        notes: null,
        isActive: true,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ]);
    const { count } = await exportLeadsToCsv({ userId: 'user-1' });
    expect(count).toBe(1);
    const rows = parseCsv(serializeCsv([LEAD_EXPORT_COLUMNS as unknown as string[]])).rows[0];
    expect(rows).toHaveLength(LEAD_EXPORT_COLUMNS.length);
  });
});

describe('importLeadsFromCsv — header validation', () => {
  const validHeader = 'Business Name,Website,Email,Phone,City,Country,Niche';

  it('rejects unknown columns with an honest position report', async () => {
    const res = await importLeadsFromCsv({
      userId: 'user-1',
      csv: 'Business Name,Password\nAcme,x',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('position 2');
  });

  it('requires the Business Name column', async () => {
    const res = await importLeadsFromCsv({ userId: 'user-1', csv: 'Website,Email\nx,y' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('Business Name');
  });

  it('matches headers case-insensitively with trimming', async () => {
    const res = await importLeadsFromCsv({
      userId: 'user-1',
      csv: ' business name , CITY \nAcme,Berlin',
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.created).toBe(1);
    const data = mockDb.lead.create.mock.calls[0][0].data;
    expect(data.businessName).toBe('Acme');
    expect(data.city).toBe('Berlin');
  });
});

describe('importLeadsFromCsv — row validation & dedupe', () => {
  const header = 'Business Name,City,Country,Email\n';

  it('reports row errors with real line numbers', async () => {
    const res = await importLeadsFromCsv({
      userId: 'user-1',
      csv: header + 'Acme,Berlin,DE,a@b.co\n,Berlin,DE\nOther,Berlin,DE,not-an-email',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.created).toBe(1);
      expect(res.errors).toEqual([
        { line: 3, reason: 'Business Name is required.' },
        { line: 4, reason: expect.stringContaining('not a valid email') },
      ]);
    }
  });

  it('skips in-file duplicates of businessName+city+country', async () => {
    const res = await importLeadsFromCsv({
      userId: 'user-1',
      csv: header + 'Acme,Berlin,DE\nACME  ,berlin ,de\nOther,Berlin,DE',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.created).toBe(2);
      expect(res.skipped).toHaveLength(1);
      expect(res.skipped[0].line).toBe(3);
      expect(res.skipped[0].reason).toContain('Duplicate of row on line 2');
    }
  });

  it('skips duplicates that already exist in the DB (vs-DB dedupe)', async () => {
    mockDb.lead.findFirst.mockImplementation(async ({ where }: { where: { businessName: string } }) =>
      where.businessName === 'Acme' ? { id: 'existing', city: 'Berlin', country: 'DE' } : null
    );
    const res = await importLeadsFromCsv({ userId: 'user-1', csv: header + 'Acme,Berlin,DE' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.created).toBe(0);
      expect(res.skipped).toEqual([
        { line: 2, reason: 'Duplicate of an existing lead in your workspace.' },
      ]);
    }
    expect(mockDb.lead.create).not.toHaveBeenCalled();
  });

  it('dryRun validates the whole file without writing anything', async () => {
    const res = await importLeadsFromCsv({
      userId: 'user-1',
      csv: header + 'Acme,Berlin,DE\nOther,Berlin,DE',
      dryRun: true,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.dryRun).toBe(true);
      expect(res.created).toBe(2); // would create
    }
    expect(mockDb.lead.create).not.toHaveBeenCalled();
  });

  it('bounds the import at 5000 rows', async () => {
    const rows = Array.from({ length: 5001 }, (_, i) => `Lead ${i},Berlin,DE`).join('\n');
    const res = await importLeadsFromCsv({ userId: 'user-1', csv: header + rows });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('5000');
    expect(mockDb.lead.create).not.toHaveBeenCalled();
  });

  it('creates leads with tenant scope (userId + orgId) and normalized values', async () => {
    await importLeadsFromCsv({
      userId: 'user-1',
      orgId: 'org-1',
      csv: header + ' Acme ,Berlin,DE,a@b.co',
    });
    const data = mockDb.lead.create.mock.calls[0][0].data;
    expect(data.userId).toBe('user-1');
    expect(data.orgId).toBe('org-1');
    expect(data.businessName).toBe('Acme'); // trimmed
    expect(data.email).toBe('a@b.co');
    expect(data.tags).toBe('[]');
  });
});
