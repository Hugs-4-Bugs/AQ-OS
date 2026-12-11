#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATION="$ROOT_DIR/prisma/migrations/20261210100000_workspace_seat_foundation/migration.sql"
DB="$(mktemp "${TMPDIR:-/tmp}/aqos-workspace-seat-migration.XXXXXX.db")"
trap 'rm -f "$DB"' EXIT

command -v sqlite3 >/dev/null 2>&1 || {
  echo "sqlite3 is required to verify the workspace seat migration" >&2
  exit 1
}

# Minimal pre-migration SQLite schema. This intentionally excludes the new
# columns so the real migration SQL is exercised rather than Prisma db push.
sqlite3 "$DB" <<'SQL'
PRAGMA foreign_keys = ON;
CREATE TABLE "User" (
  "id" TEXT PRIMARY KEY,
  "plan" TEXT NOT NULL DEFAULT 'free'
);
CREATE TABLE "Subscription" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "plan" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "updatedAt" DATETIME NOT NULL
);
CREATE TABLE "Organization" (
  "id" TEXT PRIMARY KEY,
  "ownerId" TEXT NOT NULL
);
CREATE TABLE "OrgMember" (
  "id" TEXT PRIMARY KEY,
  "orgId" TEXT NOT NULL,
  "userId" TEXT NOT NULL
);
CREATE TABLE "OrgInvitation" (
  "id" TEXT PRIMARY KEY,
  "orgId" TEXT NOT NULL,
  "acceptedAt" DATETIME,
  "expiresAt" DATETIME NOT NULL
);

INSERT INTO "User" ("id", "plan") VALUES
  ('owner-pro', 'free'),
  ('owner-elite', 'free'),
  ('owner-free', 'free'),
  ('owner-fallback', 'pro');
INSERT INTO "Subscription" ("id", "userId", "plan", "status", "updatedAt") VALUES
  ('sub-pro', 'owner-pro', 'pro', 'active', CURRENT_TIMESTAMP),
  ('sub-elite', 'owner-elite', 'elite', 'trialing', CURRENT_TIMESTAMP),
  ('sub-cancelled', 'owner-free', 'elite', 'canceled', CURRENT_TIMESTAMP);
INSERT INTO "Organization" ("id", "ownerId") VALUES
  ('org-pro', 'owner-pro'),
  ('org-elite', 'owner-elite'),
  ('org-free', 'owner-free'),
  ('org-fallback', 'owner-fallback');
INSERT INTO "OrgMember" ("id", "orgId", "userId") VALUES
  ('m-pro-owner', 'org-pro', 'owner-pro'),
  ('m-pro-member', 'org-pro', 'member-pro'),
  ('m-elite-owner', 'org-elite', 'owner-elite'),
  ('m-free-owner', 'org-free', 'owner-free'),
  ('m-fallback-owner', 'org-fallback', 'owner-fallback');
INSERT INTO "OrgInvitation" ("id", "orgId", "acceptedAt", "expiresAt") VALUES
  ('i-pro-pending', 'org-pro', NULL, datetime('now', '+1 day')),
  ('i-pro-expired', 'org-pro', NULL, datetime('now', '-1 day')),
  ('i-free-accepted', 'org-free', CURRENT_TIMESTAMP, datetime('now', '+1 day'));
SQL

sqlite3 "$DB" < "$MIGRATION"

assert_eq() {
  local expected="$1"
  local actual="$2"
  local label="$3"
  if [[ "$actual" != "$expected" ]]; then
    echo "FAIL: $label (expected '$expected', got '$actual')" >&2
    exit 1
  fi
  echo "PASS: $label"
}

assert_eq "3" "$(sqlite3 "$DB" 'SELECT seatLimit FROM Organization WHERE id = "org-pro";')" "active Pro subscription sets 3-seat allowance"
assert_eq "10" "$(sqlite3 "$DB" 'SELECT seatLimit FROM Organization WHERE id = "org-elite";')" "trialing Elite subscription sets 10-seat allowance"
assert_eq "1" "$(sqlite3 "$DB" 'SELECT seatLimit FROM Organization WHERE id = "org-free";')" "canceled subscription falls back to free user plan"
assert_eq "3" "$(sqlite3 "$DB" 'SELECT seatLimit FROM Organization WHERE id = "org-fallback";')" "user plan is used when no eligible subscription exists"
assert_eq "3" "$(sqlite3 "$DB" 'SELECT seatsReserved FROM Organization WHERE id = "org-pro";')" "active members plus unexpired pending invite are counted"
assert_eq "1" "$(sqlite3 "$DB" 'SELECT seatsReserved FROM Organization WHERE id = "org-elite";')" "active membership is counted"
assert_eq "1" "$(sqlite3 "$DB" 'SELECT seatsReserved FROM Organization WHERE id = "org-free";')" "accepted invitation does not reserve a seat"
assert_eq "active" "$(sqlite3 "$DB" 'SELECT status FROM OrgMember WHERE id = "m-pro-owner";')" "existing memberships default to active"
assert_eq "1" "$(sqlite3 "$DB" 'SELECT seatReserved FROM OrgInvitation WHERE id = "i-pro-pending";')" "unexpired pending invitation reserves a seat"
assert_eq "0" "$(sqlite3 "$DB" 'SELECT seatReserved FROM OrgInvitation WHERE id = "i-pro-expired";')" "expired invitation does not reserve a seat"
assert_eq "0" "$(sqlite3 "$DB" 'SELECT seatReserved FROM OrgInvitation WHERE id = "i-free-accepted";')" "accepted invitation does not reserve a seat"

# Verify a clean reverse migration on the disposable fixture. This is a test
# rollback only; production rollback must use a verified backup/restore plan.
sqlite3 "$DB" <<'SQL'
DROP INDEX "OrgMember_orgId_status_idx";
DROP INDEX "OrgInvitation_orgId_seatReserved_idx";
ALTER TABLE "OrgInvitation" DROP COLUMN "seatReserved";
ALTER TABLE "OrgMember" DROP COLUMN "status";
ALTER TABLE "Organization" DROP COLUMN "seatsReserved";
ALTER TABLE "Organization" DROP COLUMN "seatLimit";
SQL

assert_eq "2" "$(sqlite3 "$DB" 'SELECT COUNT(*) FROM OrgMember;')" "rollback preserves original membership rows"
assert_eq "3" "$(sqlite3 "$DB" 'SELECT COUNT(*) FROM OrgInvitation;')" "rollback preserves original invitation rows"
assert_eq "0" "$(sqlite3 "$DB" 'SELECT COUNT(*) FROM pragma_table_info("Organization") WHERE name IN ("seatLimit", "seatsReserved");')" "rollback removes only added organization columns"
assert_eq "0" "$(sqlite3 "$DB" 'SELECT COUNT(*) FROM pragma_table_info("OrgMember") WHERE name = "status";')" "rollback removes added membership lifecycle column"
assert_eq "0" "$(sqlite3 "$DB" 'SELECT COUNT(*) FROM pragma_table_info("OrgInvitation") WHERE name = "seatReserved";')" "rollback removes added invitation reservation column"

echo "Workspace seat migration apply/rollback verification passed."
