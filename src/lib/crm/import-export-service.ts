// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Import/Export Service (NEW-05, issue #211)
//
// Hand-written RFC 4180 CSV parser + serializer (NO external csv
// library): quoted fields, escaped quotes (""), embedded commas and
// newlines inside quotes, CRLF and LF line endings, UTF-8 BOM
// tolerance. Export is limited to safe Lead columns (no internal ids
// beyond Lead.id). Import validates headers, reports row errors with
// real line numbers, dedupes per-row (in-file and vs DB) and supports
// a dryRun mode that validates without writing.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── CSV parsing (RFC 4180) ──────────────────────────────────────────

export interface ParsedCsv {
  rows: string[][];
  /** 1-based line number (in the original file) where each row starts. */
  rowLines: number[];
}

/**
 * State-machine RFC 4180 parser. Tolerates a UTF-8 BOM, LF or CRLF
 * line endings and a missing final line break; preserves embedded
 * commas/quotes/newlines inside quoted fields.
 */
export function parseCsv(input: string): ParsedCsv {
  let text = typeof input === 'string' ? input : '';
  // UTF-8 BOM tolerance.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const rows: string[][] = [];
  const rowLines: number[] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let line = 1;
  let rowStartLine = 1;

  const endField = () => {
    row.push(field);
    field = '';
  };
  const endRow = () => {
    endField();
    rows.push(row);
    rowLines.push(rowStartLine);
    row = [];
    rowStartLine = line;
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        // Escaped quote ("") inside a quoted field.
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (char === '\n') line++;
        field += char;
      }
      continue;
    }
    if (char === '"' && field === '') {
      // Opening quote — only at the start of a field (RFC 4180).
      inQuotes = true;
      continue;
    }
    if (char === ',') {
      endField();
      continue;
    }
    if (char === '\r') {
      if (text[i + 1] === '\n') continue; // handled by the '\n' branch
      // Lone CR (classic Mac) — treat as a line break.
      line++;
      endRow();
      continue;
    }
    if (char === '\n') {
      line++;
      endRow();
      continue;
    }
    field += char;
  }
  // Final row without a trailing line break.
  if (row.length > 0 || field !== '') {
    endRow();
  }
  return { rows, rowLines };
}

/**
 * RFC 4180 serializer: quotes fields containing commas, quotes or line
 * breaks, doubles embedded quotes, terminates records with CRLF.
 */
export function serializeCsv(rows: (string | null | undefined)[][]): string {
  const needsQuotes = /[",\r\n]/;
  const lines = rows.map((row) =>
    row
      .map((cell) => {
        const value = cell === null || cell === undefined ? '' : String(cell);
        if (needsQuotes.test(value)) {
          return `"${value.replace(/"/g, '""')}"`;
        }
        return value;
      })
      .join(',')
  );
  return lines.length > 0 ? lines.join('\r\n') + '\r\n' : '';
}

// ── Column mapping ──────────────────────────────────────────────────

/** Header label (lowercased, trimmed) → Lead field. */
const IMPORT_HEADER_MAP: Readonly<Record<string, string>> = {
  'business name': 'businessName',
  'owner name': 'ownerName',
  website: 'website',
  email: 'email',
  phone: 'phone',
  city: 'city',
  country: 'country',
  niche: 'niche',
  source: 'source',
  notes: 'notes',
  tags: 'tags',
};

/** Safe Lead columns for export — no internal ids beyond Lead.id. */
export const LEAD_EXPORT_COLUMNS = [
  'id',
  'businessName',
  'ownerName',
  'website',
  'email',
  'phone',
  'city',
  'country',
  'niche',
  'stage',
  'source',
  'tags',
  'notes',
  'isActive',
  'createdAt',
] as const;

const EXPORT_HEADER_LABELS: Record<string, string> = {
  id: 'ID',
  businessName: 'Business Name',
  ownerName: 'Owner Name',
  website: 'Website',
  email: 'Email',
  phone: 'Phone',
  city: 'City',
  country: 'Country',
  niche: 'Niche',
  stage: 'Stage',
  source: 'Source',
  tags: 'Tags',
  notes: 'Notes',
  isActive: 'Active',
  createdAt: 'Created At',
};

// ── Export ──────────────────────────────────────────────────────────

export async function exportLeadsToCsv(params: {
  userId: string;
  search?: string;
  limit?: number;
}): Promise<{ csv: string; count: number; filename: string }> {
  const limit = Math.min(Math.max(params.limit ?? 5000, 1), 5000);
  const where: Record<string, unknown> = { userId: params.userId };
  const search = params.search?.trim();
  if (search) {
    where.OR = [
      { businessName: { contains: search } },
      { email: { contains: search } },
      { city: { contains: search } },
    ];
  }
  const leads = await db.lead.findMany({
    where,
    orderBy: { createdAt: 'desc' as const },
    take: limit,
  });
  const rows: string[][] = [
    LEAD_EXPORT_COLUMNS.map((column) => EXPORT_HEADER_LABELS[column]),
    ...(leads as Record<string, unknown>[]).map((lead) =>
      LEAD_EXPORT_COLUMNS.map((column) => {
        const value = lead[column];
        if (value === null || value === undefined) return '';
        if (value instanceof Date) return value.toISOString();
        return String(value);
      })
    ),
  ];
  const date = new Date().toISOString().slice(0, 10);
  return {
    csv: serializeCsv(rows),
    count: leads.length,
    filename: `leads-export-${date}.csv`,
  };
}

// ── Import ─────────────────────────────────────────────────────────

export const IMPORT_MAX_ROWS = 5000;

export interface ImportRowError {
  line: number;
  reason: string;
}

export interface ImportLeadsResult {
  ok: boolean;
  error?: string;
  dryRun: boolean;
  totalRows: number;
  created: number;
  skipped: ImportRowError[];
  errors: ImportRowError[];
}

function normalizeKeyPart(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, ' ') : '';
}

function importDedupeKey(
  businessName: string,
  city: string | null | undefined,
  country: string | null | undefined
): string {
  return `${normalizeKeyPart(businessName)}|${normalizeKeyPart(city)}|${normalizeKeyPart(country)}`;
}

export async function importLeadsFromCsv(params: {
  userId: string;
  orgId?: string | null;
  csv: string;
  dryRun?: boolean;
}): Promise<ImportLeadsResult> {
  const dryRun = params.dryRun === true;
  if (typeof params.csv !== 'string' || params.csv.trim() === '') {
    return {
      ok: false,
      error: 'csv content is required.',
      dryRun,
      totalRows: 0,
      created: 0,
      skipped: [],
      errors: [],
    };
  }

  const { rows, rowLines } = parseCsv(params.csv);
  if (rows.length === 0) {
    return {
      ok: false,
      error: 'CSV is empty.',
      dryRun,
      totalRows: 0,
      created: 0,
      skipped: [],
      errors: [],
    };
  }

  // Header validation: every column must be recognized.
  const header = rows[0].map((column) => column.trim());
  const fields: (string | null)[] = header.map((column) => IMPORT_HEADER_MAP[column.toLowerCase()] ?? null);
  const unknownColumns: number[] = [];
  fields.forEach((field, index) => {
    if (field === null) unknownColumns.push(index + 1);
  });
  if (unknownColumns.length > 0) {
    return {
      ok: false,
      error: `Unknown CSV column(s) at position ${unknownColumns.join(', ')} on line 1. Allowed headers: ${Object.keys(IMPORT_HEADER_MAP).join(', ')} (case-insensitive).`,
      dryRun,
      totalRows: 0,
      created: 0,
      skipped: [],
      errors: [],
    };
  }
  if (!fields.includes('businessName')) {
    return {
      ok: false,
      error: 'The CSV must contain a "Business Name" column.',
      dryRun,
      totalRows: 0,
      created: 0,
      skipped: [],
      errors: [],
    };
  }

  const dataRows = rows.slice(1);
  if (dataRows.length > IMPORT_MAX_ROWS) {
    return {
      ok: false,
      error: `Import is limited to ${IMPORT_MAX_ROWS} rows per file (got ${dataRows.length}). Split the file.`,
      dryRun,
      totalRows: dataRows.length,
      created: 0,
      skipped: [],
      errors: [],
    };
  }

  const skipped: ImportRowError[] = [];
  const errors: ImportRowError[] = [];
  const seenKeys = new Map<string, number>();
  let created = 0;

  for (let r = 0; r < dataRows.length; r++) {
    const row = dataRows[r];
    const line = rowLines[r + 1];
    const record: Record<string, string> = {};
    fields.forEach((field, index) => {
      if (field) record[field] = (row[index] ?? '').trim();
    });

    if (!record.businessName) {
      errors.push({ line, reason: 'Business Name is required.' });
      continue;
    }
    if (record.businessName.length > 200) {
      errors.push({ line, reason: 'Business Name must be at most 200 characters.' });
      continue;
    }
    if (record.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(record.email)) {
      errors.push({ line, reason: `Email "${record.email}" is not a valid email address.` });
      continue;
    }

    const key = importDedupeKey(record.businessName, record.city, record.country);
    const inFile = seenKeys.get(key);
    if (inFile !== undefined) {
      skipped.push({ line, reason: `Duplicate of row on line ${inFile} in this file.` });
      continue;
    }
    seenKeys.set(key, line);

    // vs-DB dedupe: same businessName+city+country already imported.
    const existing = await db.lead.findFirst({
      where: { userId: params.userId, businessName: record.businessName },
      select: { id: true, city: true, country: true },
    });
    if (
      existing &&
      importDedupeKey(record.businessName, record.city, record.country) ===
        importDedupeKey(record.businessName, existing.city, existing.country)
    ) {
      skipped.push({ line, reason: 'Duplicate of an existing lead in your workspace.' });
      continue;
    }

    if (dryRun) {
      created++;
      continue;
    }

    await db.lead.create({
      data: {
        userId: params.userId,
        orgId: params.orgId ?? null,
        businessName: record.businessName,
        ownerName: record.ownerName || null,
        website: record.website || null,
        email: record.email || null,
        phone: record.phone || null,
        city: record.city || null,
        country: record.country || null,
        niche: record.niche || null,
        source: record.source || null,
        notes: record.notes || null,
        tags: record.tags ? JSON.stringify(record.tags.split(/[;,]/).map((t) => t.trim()).filter(Boolean)) : '[]',
      },
    });
    created++;
  }

  return { ok: true, dryRun, totalRows: dataRows.length, created, skipped, errors };
}
