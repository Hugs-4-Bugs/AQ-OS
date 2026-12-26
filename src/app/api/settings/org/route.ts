import { NextRequest, NextResponse } from 'next/server';
import { getAuthUser, getClientIp, getUserAgent } from '@/lib/auth';
import { recordAuditEvent } from '@/lib/security/audit-chain';
import { db } from '@/lib/db';
import { getFeatureLimit, type PlanType } from '@/lib/entitlement-service';

export async function GET(request: NextRequest) {
  try {
    const authUser = await getAuthUser(request);
    if (!authUser) {
      return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    }

    if (!authUser.orgId) {
      return NextResponse.json({ organization: null });
    }

    // The authenticated user's orgId is not sufficient authorization:
    // membership lifecycle state is the source of truth for workspace access.
    const activeMembership = await db.orgMember.findFirst({
      where: { orgId: authUser.orgId, userId: authUser.id, status: 'active' },
      select: { id: true },
    });
    if (!activeMembership) {
      return NextResponse.json({ error: 'Active workspace membership required' }, { status: 403 });
    }

    const organization = await db.organization.findUnique({
      where: { id: authUser.orgId },
      include: {
        members: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                avatar: true,
                role: true,
              },
            },
          },
          orderBy: { joinedAt: 'asc' },
        },
      },
    });

    if (!organization) {
      return NextResponse.json({ organization: null });
    }

    return NextResponse.json({
      organization: {
        id: organization.id,
        name: organization.name,
        logo: organization.logo,
        customDomain: organization.customDomain,
        branding: organization.branding,
        ownerId: organization.ownerId,
        members: organization.members.map((m) => ({
          id: m.id,
          role: m.role,
          joinedAt: m.joinedAt,
          user: m.user,
        })),
        createdAt: organization.createdAt,
      },
    });
  } catch (error) {
    console.error('Get organization error:', error);
    return NextResponse.json(
      { error: 'Failed to fetch organization' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const authUser = await getAuthUser(request);
    if (!authUser) {
      return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    }

    const body = await request.json();
    const { name, logo } = body;

    if (!name) {
      return NextResponse.json(
        { error: 'Organization name is required' },
        { status: 400 }
      );
    }

    // ACCOUNT ISOLATION: the creator is ALWAYS the owner. A body-supplied
    // `ownerId` previously mutated ANOTHER user's account (orgId write)
    // without their consent. Any other members must join via invitations.
    const effectiveOwnerId = authUser.id;

    // Check if user already belongs to an org
    if (authUser.orgId) {
      return NextResponse.json(
        { error: 'You already belong to an organization' },
        { status: 409 }
      );
    }

    // Create organization + owner membership + update user in a transaction
    const result = await db.$transaction(async (tx) => {
      const existingMembership = await tx.orgMember.findFirst({
        where: { userId: effectiveOwnerId, status: { in: ['active', 'suspended'] } },
        select: { id: true },
      });
      if (existingMembership) throw new Error('USER_ALREADY_IN_WORKSPACE');

      const organization = await tx.organization.create({
        data: {
          name,
          logo: logo ?? null,
          ownerId: effectiveOwnerId,
          seatLimit: getFeatureLimit((authUser.plan || 'free') as PlanType, 'team_members') || 1,
        },
      });

      await tx.orgMember.create({
        data: {
          orgId: organization.id,
          userId: effectiveOwnerId,
          role: 'owner',
        },
      });

      const workspaceClaim = await tx.user.updateMany({
        where: { id: effectiveOwnerId, orgId: null },
        data: { orgId: organization.id },
      });
      if (workspaceClaim.count !== 1) throw new Error('USER_ALREADY_IN_WORKSPACE');

      await recordAuditEvent({
        actorId: authUser.id,
        action: 'org_created',
        resource: 'organization',
        resourceId: organization.id,
        details: { orgId: organization.id, orgName: organization.name },
        ipAddress: getClientIp(request),
        userAgent: getUserAgent(request),
      }, tx);

      return organization;
    });

    return NextResponse.json(
      {
        organization: {
          id: result.id,
          name: result.name,
          logo: result.logo,
          ownerId: result.ownerId,
          createdAt: result.createdAt,
        },
      },
      { status: 201 }
    );
  } catch (error) {
    if (error instanceof Error && error.message === 'USER_ALREADY_IN_WORKSPACE') {
      return NextResponse.json({ error: 'You already belong to an organization' }, { status: 409 });
    }
    console.error('Create organization error:', error);
    return NextResponse.json(
      { error: 'Failed to create organization' },
      { status: 500 }
    );
  }
}
