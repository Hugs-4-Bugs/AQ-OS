// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — /api/notifications/[id]/read
// PATCH — Mark a single notification as read (aliased route)
//
// This route exists because the frontend use-notifications hook
// calls PATCH /api/notifications/${id}/read, which previously
// returned 404. The actual handler is identical to PATCH /api/notifications/[id].
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth, AuthError } from '@/lib/auth';

// PATCH /api/notifications/[id]/read — Mark a notification as read
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const user = await requireAuth(request);
    const { id } = await params;

    // Keep ownership in the write predicate itself. A prior owner check
    // followed by an ID-only update is vulnerable to an ownership race.
    const updateResult = await db.notification.updateMany({
      where: { id, userId: user.id },
      data: { read: true },
    });

    if (updateResult.count !== 1) {
      return NextResponse.json(
        { error: 'Notification not found' },
        { status: 404 },
      );
    }

    const unreadCount = await db.notification.count({
      where: { userId: user.id, read: false },
    });

    return NextResponse.json({ success: true, unreadCount });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode });
    }
    console.error('[API] Error updating notification (read route):', error);
    return NextResponse.json({ error: 'Failed to update notification' }, { status: 500 });
  }
}
