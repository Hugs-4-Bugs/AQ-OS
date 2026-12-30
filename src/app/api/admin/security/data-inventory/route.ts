// GET /api/admin/security/data-inventory — NEW-12 machine-readable data inventory
// RBAC: audit.read (super_admin, admin, support, analytics)
// Returns the inventory plus the runtime integrity verification result
// (every model/field is checked against the generated Prisma client).
import { NextRequest, NextResponse } from 'next/server';
import { withPermissionAndMfa } from '@/lib/auth-middleware';
import {
  DATA_INVENTORY,
  verifyInventoryIntegrity,
  summarizeInventoryByCategory,
} from '@/lib/security/data-inventory';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  return withPermissionAndMfa(request, 'audit.read', async () => {
    try {
      const integrity = verifyInventoryIntegrity();
      return NextResponse.json({
        success: true,
        data: {
          entries: DATA_INVENTORY,
          entryCount: DATA_INVENTORY.length,
          byCategory: summarizeInventoryByCategory(),
          integrity,
        },
      });
    } catch (error) {
      console.error('[SecurityAPI] data inventory error:', error);
      return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
    }
  });
}
