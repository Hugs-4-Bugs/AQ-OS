-- ═══════════════════════════════════════════════════════════════════
-- Migration: owner_transfer_single_owner_invariant (2027-01-01)
-- Purpose : Database-level guarantee that a workspace NEVER has more
--           than one ACTIVE owner — the final cross-instance guard
--           behind the ownership-transfer feature.
--
--           The transfer path demotes the previous owner BEFORE
--           promoting the new owner inside one transaction, so the
--           partial unique index is satisfied at every statement.
--           The application-level immutable-owner checks
--           (assertWorkspaceMemberCanBeManaged) stay unchanged; this
--           index additionally makes a second active owner impossible
--           no matter which code path writes the table.
--
-- Safety  : 100% ADDITIVE.
--           - One partial CREATE UNIQUE INDEX. No DROP, no table
--             recreation, no data modification.
--           - Partial (role='owner' AND status='active') so suspended/
--             deactivated owner rows and all non-owner rows are exempt.
--           - Pre-flight verified on the existing application database:
--             zero workspaces with more than one active owner, and
--             Organization.ownerId matches the active owner member
--             everywhere (checked on a read-only connection first).
-- ═══════════════════════════════════════════════════════════════════

CREATE UNIQUE INDEX IF NOT EXISTS "OrgMember_single_active_owner_key"
  ON "OrgMember"("orgId")
  WHERE "role" = 'owner' AND "status" = 'active';
