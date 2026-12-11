-- Phase 1: additive workspace seat accounting and membership lifecycle.
-- Existing records are preserved. Backfill counters from active memberships
-- and unexpired pending invitations before enforcing new reservations.

ALTER TABLE "Organization" ADD COLUMN "seatLimit" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Organization" ADD COLUMN "seatsReserved" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "OrgMember" ADD COLUMN "status" TEXT NOT NULL DEFAULT 'active';
ALTER TABLE "OrgInvitation" ADD COLUMN "seatReserved" BOOLEAN NOT NULL DEFAULT true;

-- Backfill each existing workspace's seat allowance from its owner's active
-- subscription, falling back to the owner's plan and then the free allowance.
UPDATE "Organization"
SET "seatLimit" = CASE COALESCE(
  (SELECT "plan" FROM "Subscription"
   WHERE "userId" = "Organization"."ownerId"
     AND "status" IN ('active', 'trialing')
   ORDER BY "updatedAt" DESC LIMIT 1),
  (SELECT "plan" FROM "User" WHERE "id" = "Organization"."ownerId"),
  'free'
)
  WHEN 'pro' THEN 3
  WHEN 'elite' THEN 10
  ELSE 1
END;

-- Only unexpired, unaccepted invitations hold a reservation.
UPDATE "OrgInvitation"
SET "seatReserved" = CASE
  WHEN "acceptedAt" IS NULL AND "expiresAt" > CURRENT_TIMESTAMP THEN true
  ELSE false
END;

-- Reconcile counters from persisted active memberships and pending invites.
UPDATE "Organization"
SET "seatsReserved" =
  (SELECT COUNT(*) FROM "OrgMember"
   WHERE "OrgMember"."orgId" = "Organization"."id"
     AND "OrgMember"."status" = 'active')
  +
  (SELECT COUNT(*) FROM "OrgInvitation"
   WHERE "OrgInvitation"."orgId" = "Organization"."id"
     AND "OrgInvitation"."seatReserved" = true);

CREATE INDEX "OrgMember_orgId_status_idx" ON "OrgMember"("orgId", "status");
CREATE INDEX "OrgInvitation_orgId_seatReserved_idx" ON "OrgInvitation"("orgId", "seatReserved");
