// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/crm/leads/import (NEW-05)
// Imports leads from CSV text: {csv, dryRun}. dryRun validates the
// whole file (headers, rows, dedupe) without writing anything. Row
// errors carry real line numbers.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { importLeadsFromCsv } from '@/lib/crm/import-export-service';

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    if (typeof body.csv !== 'string' || !body.csv.trim()) {
      return NextResponse.json({ error: 'csv (string) is required.' }, { status: 400 });
    }
    if (body.csv.length > 5_000_000) {
      return NextResponse.json({ error: 'CSV content exceeds the 5 MB limit.' }, { status: 413 });
    }
    const result = await importLeadsFromCsv({
      userId: user.id,
      orgId: user.orgId,
      csv: body.csv,
      dryRun: body.dryRun === true,
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    return NextResponse.json(result);
  });
}
