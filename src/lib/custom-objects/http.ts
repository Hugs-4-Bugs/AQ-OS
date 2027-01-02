// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Custom Objects HTTP helpers (NEW-11)
// Shared by the /api/custom-objects/* routes. Maps the service result
// codes onto honest HTTP statuses and parses the query-string filter
// format used by the records browser.
// ═══════════════════════════════════════════════════════════════════

import { NextResponse } from 'next/server';
import type { RecordFilter } from '@/lib/custom-objects/query';
import { RECORD_FILTER_OPS } from '@/lib/custom-objects/query';

export function errorStatus(code: string): number {
  switch (code) {
    case 'forbidden':
      return 403;
    case 'not_found':
      return 404;
    case 'conflict':
      return 409;
    default:
      return 400;
  }
}

export function jsonError(error: string, code: string): NextResponse {
  return NextResponse.json({ error, code }, { status: errorStatus(code) });
}

/**
 * Parse the `filters` query param: a URL-encoded JSON array of
 * { field, op, value } rows produced by the records browser. Malformed
 * input is rejected honestly rather than silently ignored.
 */
export function parseFiltersParam(raw: string | null): { ok: true; filters: RecordFilter[] } | { ok: false; error: string } {
  if (!raw) return { ok: true, filters: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'filters must be a URL-encoded JSON array of { field, op, value } rows.' };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, error: 'filters must be a JSON array of { field, op, value } rows.' };
  }
  const filters: RecordFilter[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') {
      return { ok: false, error: 'Each filter must be an object with field, op and value.' };
    }
    const { field, op, value } = item as { field?: unknown; op?: unknown; value?: unknown };
    if (typeof field !== 'string' || field.trim() === '') {
      return { ok: false, error: 'Each filter needs a field name.' };
    }
    if (typeof op !== 'string' || !RECORD_FILTER_OPS.includes(op as (typeof RECORD_FILTER_OPS)[number])) {
      return { ok: false, error: `Filter op must be one of ${RECORD_FILTER_OPS.join(', ')}.` };
    }
    filters.push({ field: field.trim(), op: op as RecordFilter['op'], value });
  }
  return { ok: true, filters };
}
