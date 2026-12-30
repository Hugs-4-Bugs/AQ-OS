// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/crm/leads/export (NEW-05)
// Exports the user's leads as a CSV file (RFC 4180, CRLF, quoted
// where needed). Only safe Lead columns are exported — no internal
// ids beyond Lead.id itself.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { exportLeadsToCsv } from '@/lib/crm/import-export-service';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const url = new URL(request.url);
    const { csv, count, filename } = await exportLeadsToCsv({
      userId: user.id,
      search: url.searchParams.get('search') ?? undefined,
      limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
    });
    return new NextResponse(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'X-Row-Count': String(count),
      },
    });
  });
}
