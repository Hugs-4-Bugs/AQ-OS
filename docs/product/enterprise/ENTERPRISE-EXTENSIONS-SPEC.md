# Enterprise Extensions & Marketing Automation — Product Specification

**Package:** NEW-11 · **Issue:** #217 (EXP-11) · **Status:** SPEC-FIRST DOCUMENT (S1–S5 IMPLEMENTED 2026-12-31)

This document defines the product behavior, data model, permissions/threat model, migration
strategy and testable acceptance criteria for the AcquisitionOS enterprise extensions.

It began as a **spec-first** document; on 2026-12-31 the functional foundation for S1–S5 was
implemented and verified (see the status table). The custom objects foundation (F1–F3) was
implemented earlier. Remaining **[STATUS: SPEC ONLY]** sections (S6, and S7's automation
proposals beyond what shipped) must not be bundled silently into any other package; their
implementation still requires roadmap-owner approval of the recorded PENDING product
decisions.

Where a platform policy constrains automation (email/social outreach is draft-only /
approved-only, and social publishing is not available at all), that constraint is restated as a
hard requirement — and now ENFORCED IN CODE in the implemented sections: campaign outbound
steps park in `awaiting_approval` and never send, and workflow-rule actions that would send
are rejected at validation time.

## Implementation status summary table

| # | Capability | Status | Foundation / Notes |
|---|------------|--------|-------------------|
| F1 | Custom objects (definitions, fields, records, filtering, permissions, audit) | **IMPLEMENTED** | `src/lib/custom-objects/*`, `src/app/api/custom-objects/**`, `src/components/dashboard/custom-objects-tab.tsx`; migration `20261230200000_enterprise_custom_objects`; 94 unit tests |
| F2 | Field validation engine (8 types + {min,max,pattern} rules) | **IMPLEMENTED** | Part of F1 (see `record-service.validateRecordValues`, `custom-object-service.validateFieldDefinition`) |
| F3 | Safe type-aware record filter builder (bounded in-memory scan) | **IMPLEMENTED** | `src/lib/custom-objects/query.ts` — predicate builder, never raw SQL |
| S1 | Custom object relationships (object↔object links) | **IMPLEMENTED 2026-12-31** | `src/lib/custom-objects/relationship-service.ts` + `/api/custom-objects/[id]/links/**`; migration `20261231100000`; 45 unit tests. v1 links custom-object→custom-object only (core-model links remain a recorded pending owner decision); deletion policies block/detach/cascade_archive enforced |
| S2 | Advanced workflow configuration on custom objects | **IMPLEMENTED 2026-12-31** | `src/lib/custom-objects/workflow-rule-service.ts` + `/api/custom-objects/[id]/workflow-rules/**`; 58 unit tests. Triggers record_created/field_changed/filter_matched; F3-safe conditions; actions task/notification/webhook/approval_request/email_draft; outbound-message actions park in `awaiting_approval` — the human-approval boundary is enforced in code; loop guard + per-rule daily rate cap |
| S3 | Enterprise segmentation & saved views over custom objects | **IMPLEMENTED 2026-12-31** | `src/lib/custom-objects/segment-service.ts` + `/api/custom-objects/[id]/segments/**`; 24 unit tests. Count-only previews (no messaging surface), F3 vocabulary validation, 10k bounded-scan honest refusal |
| S4 | Marketing automation campaign foundation (orchestration with consent/suppression/caps) | **IMPLEMENTED 2026-12-31** (functional foundation) | `src/lib/marketing-automation/*` (campaign/suppression/frequency-cap services) + `/api/campaigns/**`; migration `20261231100000`; 49 unit tests. Hard constraints enforced: suppression before any step, engine-level frequency caps, email/social steps park in `awaiting_approval` and NEVER send, owner/admin approvals with session-derived approver, no background scheduler (explicit advance API). Default cap values are disclosed as PENDING owner approval |
| S5 | Business-unit reporting (rollups, access boundaries) | **IMPLEMENTED 2026-12-31** | `src/lib/business-units/*` + `/api/business-units/**`; 30 unit tests. Unit-member access matrix enforced, workspace rollups owner/admin-only, bounded scans, zero-division → null |
| S6 | Enterprise integration surfaces for custom objects | [STATUS: SPEC ONLY] | Section 6 — builds on NEW-08 connector framework; partial: the S2 webhook action emits `custom_object.record.workflow` events through the signed NEW-07 delivery pipeline |
| S7 | Extended RBAC matrix + audit event catalog for automation | **PARTIALLY IMPLEMENTED** | Section 7 — the matrix rows for S1–S5 are enforced by the implemented services (owner/admin DDL, member read/own-record rules, viewer read-only); audit events written per the catalog. S6 rows and record-read auditing remain proposals |

---

## 0. Implemented foundation — Custom Objects (F1–F3)

Implemented in this package; this section is the authoritative summary and points at the code.

**Scope model.** Definitions are keyed on `(userId, orgId)` where `userId` is the **workspace
owner's** id when an org is present (definitions are shared workspace-wide) and the user's own id
in personal scope. Records are scoped by `objectId` plus org (`orgId`) or personal (`userId`)
tenant filters on every query.

**DDL permission matrix (enforced in the service, not just routes):**

| Action | owner | admin | member | viewer |
|---|---|---|---|---|
| Create/update/delete object definition | YES | YES | 403 | 403 |
| Add/update/remove field | YES | YES | 403 | 403 |
| Create record | YES | YES | YES (own only) | 403 (read-only) |
| Update/delete record | ANY | ANY | own records only (403 on others') | 403 |
| Read objects/fields/records | YES | YES | YES (read-all by design) | YES (read-all by design) |

Personal scope (no org): the creating user is the implicit owner of their objects; another user
cannot manage them (403).

**Honesty guards implemented (all surfaced as honest errors, not silent behavior):**

- Object `apiName` is immutable (stable key); it must match `^[a-z][a-z0-9_]{1,39}$`, is derived
  from `labelPlural` when omitted, and may never collide with core-model reserved words
  (`lead(s)`, `compan(y|ies)`, `deal(s)`, `task(s)`, `user(s)`, `meeting(s)`).
- Hard delete only when the object has zero records. With records and `force=true` the object is
  **archived** (`isActive=false`); records are preserved. The error message without `force`
  states this exactly.
- A **required** field cannot be added to an object that already has records (existing rows would
  violate it); the error tells the admin to make it optional or export/migrate first.
- Field `apiName` and `fieldType` are immutable once records exist.
- Removing a field is rejected while any record holds a value for it (record `dataValues` are
  scanned).
- Narrowing select/multiselect options is rejected while records still use a removed option.
- Writes to an archived object are rejected (read-only).
- Unknown record keys are rejected; required fields enforced (missing/null/empty = missing); every
  value validated per type (text ≤ 10k chars, finite numbers, ISO dates, booleans, email format,
  http(s) URLs, select ∈ options, multiselect ⊆ options) and per field `{min,max,pattern}` rules.
- Records listing is bounded (limit 1–100, default 20; offset pagination; sort createdAt/updatedAt).
  Filtering uses the in-memory predicate builder with a 10,000-record bounded scan and an honest
  `too_large` refusal beyond it — never raw SQL.

**Audit events implemented (best-effort `AuditLog` writes, house convention):**
`custom_object_created`, `custom_object_updated`, `custom_object_archived`, `custom_object_deleted`,
`custom_object_field_added`, `custom_object_field_updated`, `custom_object_field_removed`,
`custom_object_record_created`, `custom_object_record_updated`, `custom_object_record_deleted`.

**API surface implemented:** `/api/custom-objects` (GET list, POST create);
`/api/custom-objects/[id]` (GET, PATCH, DELETE `?force=`); `/api/custom-objects/[id]/fields`
(GET, POST); `/api/custom-objects/[id]/fields/[fieldId]` (PATCH, DELETE);
`/api/custom-objects/[id]/records` (GET with `filters`/`limit`/`offset`/`sortBy`/`sortDir`, POST);
`/api/custom-objects/[id]/records/[recordId]` (GET, PATCH, DELETE).

**UI implemented:** `src/components/dashboard/custom-objects-tab.tsx` — objects list with create
form, field management with the guards surfaced honestly, records browser with the type-aware
filter builder, pagination, per-field-type inputs, and permission-gated DDL notices.

---

## 1. Custom object relationships [STATUS: IMPLEMENTED 2026-12-31 — see summary table; pending owner decisions below remain open]

**Product definition.** Admins can link two custom objects (e.g. "Job Posting" ↔ "Applications")
with 1:N (lookup) and M:N (junction) relationship types. Links are stored as data, validated and
traversed in the service layer; **referential integrity is service-layer policy, not DB FK
enforcement** (house convention: additive columns, no FKs on tenant data). "Cascade rules"
(what happens to children when a parent is archived/deleted) are explicit service policy,
declared per relationship, and auditable — never implicit.

Use cases: model entities the core CRM does not cover (assets, subscriptions, venues) and connect
them to each other and to core leads/companies without schema surgery.

**Data model (proposed, additive only):**

- `CustomObjectLink` — `{ id, orgId?, objectId, relatedObjectId, apiName, label, cardinality
  ('one_to_many'|'many_to_many'), onDeletePolicy ('detach'|'block'|'cascade_archive'), createdBy,
  createdAt, updatedAt }`, unique `(objectId, apiName)`.
- `CustomObjectLinkValue` — `{ id, linkId, recordId, relatedRecordId, createdBy, createdAt }`,
  index `(linkId, recordId)`; for M:N these rows are the junction records.

Core-model references (e.g. link a custom object to a Lead) reuse the same tables with
`relatedObjectType ('custom_object'|'lead'|'company'|'deal')` + `relatedObjectId` (polymorphic,
service-validated — no FK).

**Permissions & threat model.** Link DDL = owner/admin (same matrix as object DDL). Creating a
link VALUE = the record-write rule (creator or owner/admin). Threats: (a) cross-tenant link
injection — every link value resolution must verify BOTH records belong to the caller's scope;
(b) orphaning — deletion policies must be honest: `block` refuses until detached, `cascade_archive`
archives children (never destroys data), `detach` clears values and audits; (c) link-chain
traversal loops — traversal depth must be capped and the cap surfaced in API responses.

**Migration strategy.** One additive migration creating the two tables + indexes (no FK
constraints), rollback = drop the two tables. No changes to existing tables.

**Acceptance criteria (testable).**
- GIVEN an object with records, WHEN an admin defines a 1:N link, THEN it appears on both objects'
  detail views and members can read it.
- GIVEN a link value pointing at a record outside the caller's workspace, WHEN any read or write
  traverses it, THEN it is rejected as not-found in scope (never cross-tenant data).
- GIVEN `onDeletePolicy = 'block'`, WHEN an admin force-archives a parent with attached children,
  THEN the archive is rejected with an honest error naming the blocking child links.
- GIVEN `onDeletePolicy = 'cascade_archive'`, WHEN the parent is archived, THEN children are
  archived too and one audit event per child is written.

**Dependencies.** F1 (implemented). NEW-05 CRM foundation for core-model polymorphic references.

**PENDING product-owner decisions (no decision is invented here):**
- Maximum relationships per object.
- Whether M:N junction records may carry their own field values.
- Whether links to core records (lead/company/deal) ship in v1 or custom-object-only first.

---

## 2. Advanced workflow configuration on custom objects [STATUS: IMPLEMENTED 2026-12-31 — see summary table; pending owner decisions below remain open]

**Product definition.** Admins can attach workflow automation to custom objects: triggers
(record created / field changed / filter matched), conditions (same safe filter vocabulary as
F3), and actions (task creation, notification, webhook emit, stage/pipeline touchpoints, approval
request). The **human-approval boundary of the existing workflow engine is preserved**: any action
that contacts a human outside the workspace (email, social, messaging) remains draft/approval-gated
exactly as in the current engine — custom-object workflows do not unlock autonomous outreach.

**Data model (proposed, additive only):** `CustomObjectWorkflowRule` — `{ id, orgId?, objectId,
apiName, label, triggerType ('record_created'|'field_changed'|'filter_matched'), triggerConfig
JSON, conditionFilters JSON (same shape as F3 filters), actions JSON (ordered list), isActive,
createdBy, createdAt, updatedAt }` + `CustomObjectWorkflowRun` — `{ id, ruleId, recordId, status
('succeeded'|'failed'|'awaiting_approval'), output JSON, error, startedAt, finishedAt }`.

**Permissions & threat model.** Rule DDL = owner/admin. Runs read = workspace members. Threats:
(a) rules silently sending outbound messages — mitigated by reusing the existing approval gates
and the NEW-03-style draft-only policy for social and the platform's email approval policy;
(b) runaway loops (a rule whose action triggers itself) — rules must not re-trigger on
workflow-engine writes; an explicit `triggeredByRunId` guard and per-rule run-rate cap are
required; (c) privilege escalation via conditions — condition filters use the F3 safe builder
only.

**Migration strategy.** Additive tables + indexes; rollback = drop tables. No existing table
changes.

**Acceptance criteria (testable).**
- GIVEN a member creates a record matching a rule's filter, WHEN the run executes, THEN the rule's
  action list runs in order and a `CustomObjectWorkflowRun` row records the outcome.
- GIVEN an action that would send an outbound message, WHEN the rule fires, THEN the run parks in
  `awaiting_approval` and NO external send occurs until a human approves (mirrors existing
  platform policy).
- GIVEN a rule whose action writes to the same object, WHEN the write lands, THEN the rule does
  not re-trigger (loop guard) and the guard is asserted in tests.

**Dependencies.** F1 + F3 (implemented); existing workflow engine; NEW-07 webhook event emission
for the webhook action.

**PENDING product-owner decisions:** max rules per object; allowed action types in v1; per-rule
rate caps; whether viewers can see run history.

---

## 3. Enterprise segmentation & saved views over custom objects [STATUS: IMPLEMENTED 2026-12-31 — see summary table; pending owner decisions below remain open]

**Product definition.** Saved segments over custom object records: a named, shared set of F3-style
filters per object, with **count-only previews** (the segment builder returns a count, never a
bulk-messaging surface). This section intentionally makes NO bulk-messaging claims — a segment is
a definition and a count; what users do with the membership list is governed by the outreach
policy in Section 4.

**Data model (proposed, additive only):** reuse the NEW-05 saved-view shape generalized to
`entityType = 'custom_object'` + `objectApiName`, e.g. `CustomObjectSegment` — `{ id, orgId?,
objectId, name, filters JSON, isShared, createdBy, createdAt, updatedAt }` (additive table; no
changes to NEW-05 tables).

**Permissions & threat model.** Create/update segment = any member (personal) or owner/admin
(shared); read shared = all members. Preview count = all members (read-all by design). Threats:
(a) segments leaking cross-tenant counts — every count query is tenant-scoped via the F1 scope
model; (b) segment-name enumeration — listing is workspace-scoped only; (c) unbounded counting —
the count must respect the same 10,000-record bounded scan as F3 and refuse honestly beyond it.

**Migration strategy.** Additive table + indexes; rollback = drop table.

**Acceptance criteria (testable).**
- GIVEN a member with read access, WHEN they open a shared segment, THEN they see the current
  count and filter definition but the response contains no messaging affordance.
- GIVEN filters referencing an unknown field, WHEN the segment is saved or previewed, THEN it is
  rejected with the F3 unknown-field error.
- GIVEN an object with more than 10,000 records, WHEN a preview count is requested, THEN the
  response refuses with the bounded-scan error rather than returning a wrong count.

**Dependencies.** F1 + F3 (implemented); NEW-05 saved-view service for vocabulary reuse.

**PENDING product-owner decisions:** segment sharing granularity (workspace vs role); whether
segments can combine core + custom objects; preview freshness (live vs cached count).

---

## 4. Marketing automation capability definition (campaign orchestration) [STATUS: FUNCTIONAL FOUNDATION IMPLEMENTED 2026-12-31 — see summary table; pending owner decisions below remain open]

**Product definition.** This section defines the capability boundary of marketing automation on
AcquisitionOS and the requirements any future campaign orchestration must satisfy. A campaign =
entry criteria (a segment per Section 3) + an ordered journey of steps + measurement. Hard
constraints, restated from platform policy and NOT negotiable within this spec:

1. **Draft-only / approved-only outbound.** Email and social automation remains draft-only or
   approved-only exactly per the existing platform policy (see the NEW-03 social draft library:
   there is NO automated publishing to LinkedIn/Instagram — outreach API access is not available
   to this product; and email sending follows the platform's approval gates). No journey step may
   auto-send without a human approval gate.
2. **Consent/approval gates.** Every outbound step carries an explicit approval gate state;
   `awaiting_approval` blocks progression.
3. **Suppression enforcement.** Global + per-contact suppression lists are evaluated before any
   step; suppressed contacts exit the journey with an audited `suppressed` outcome.
4. **Frequency caps.** Per-contact and per-workspace caps (max messages per window) are enforced
   at the engine level, not per campaign — a contact in two campaigns still respects one cap.
5. **Channel limits.** Channels are limited to what the platform honestly supports today
   (approved email via connected Gmail/SMTP; social is draft/hand-off only). No WhatsApp/SMS
   automation is claimed.
6. **Measurement.** Step-level outcomes (entered, exited, suppressed, awaiting_approval,
   approved, sent_by_human, failed) — no open/click claims beyond what existing tracking
   (NEW-05/06 metrics) actually measures.

**Data model (proposed, additive only):** `Campaign` — `{ id, orgId?, name, status
('draft'|'active'|'paused'|'archived'), entrySegmentId, createdBy, createdAt, updatedAt }`;
`CampaignStep` — `{ id, campaignId, position, stepType ('wait'|'approval_gate'|'email_draft'|
'social_draft'|'task'|'webhook'), config JSON, suppressionEnforced, frequencyCapKey }`;
`CampaignMembership` — `{ id, campaignId, recordId (custom object record), contactRef, status,
enteredAt, exitedAt, exitReason }`; `SuppressionEntry` — `{ id, orgId?, contactRef, reason,
createdBy, createdAt }`.

**Permissions & threat model.** Campaign DDL = owner/admin. Approval gates = any owner/admin can
approve (same as current template approval); the approving human is recorded. Members can read
campaigns and memberships. Threats: (a) campaigns as a bulk-messaging loophole — every outbound
step MUST route through the same consent/approval middleware as manual sends, so caps and
suppression cannot be bypassed by campaign machinery; (b) cross-tenant membership injection —
entry criteria are evaluated with tenant-scoped segments only; (c) approval spoofing — the
approver identity comes from the session, never from the request body.

**Migration strategy.** Additive tables + indexes; rollback = drop tables.

**Acceptance criteria (testable).**
- GIVEN an active campaign with an `email_draft` step, WHEN a contact reaches it, THEN the
  membership parks in `awaiting_approval` and no email is sent until an owner/admin approves.
- GIVEN a suppressed contact matching the entry criteria, WHEN the campaign runs, THEN the
  membership exits with `exitReason = 'suppressed'` and no step executes.
- GIVEN a contact already sent to twice this week under the workspace cap, WHEN a third send is
  attempted by ANY campaign, THEN it is blocked by the frequency cap and audited.
- GIVEN a social step, WHEN reached, THEN the only possible outcomes are a NEW-03 draft or
  handed-off copy — the test asserts no publishing side effect exists in code paths.

**Dependencies.** Sections 1–3; NEW-03 social draft library (draft-only policy); existing email
approval middleware; NEW-06 metrics for measurement; NEW-07 webhooks for the webhook step.

**PENDING product-owner decisions:** default frequency caps and window sizes; whether campaigns
can target core leads or only custom object records in v1; approval delegation (can a member
ever approve?); retention of membership history.

---

## 5. Business-unit reporting [STATUS: IMPLEMENTED 2026-12-31 — see summary table; pending owner decisions below remain open]

**Product definition.** Rollup reporting over custom object records per business unit (a
workspace sub-grouping): counts, sums/averages over numeric fields, and breakdowns by select
fields — with **access boundaries**: a unit's rollup is visible to its members and to workspace
owners/admins only; workspace-wide rollups are owner/admin-only.

**Data model (proposed, additive only):** `BusinessUnit` — `{ id, orgId, name, createdBy,
createdAt, updatedAt }`; `BusinessUnitMember` — `{ id, unitId, userId, role, createdAt }`;
`CustomObjectReport` — `{ id, orgId?, unitId?, objectId, name, definition JSON (field +
aggregation + optional filters), isShared, createdBy, createdAt, updatedAt }`. Computed values
are computed on demand (bounded scans), not stored — no pre-aggregation tables in v1.

**Permissions & threat model.** Unit DDL = owner/admin. Report read = unit members + owners/admins
for unit reports; workspace reports owner/admin-only. Threats: (a) cross-unit leakage — every
rollup query must filter records by the unit's member set (record `createdBy ∈ unit members`) in
addition to the tenant scope; (b) unbounded aggregation — the same 10,000-record bounded scan cap
applies, refusing honestly beyond it.

**Migration strategy.** Additive tables + indexes; rollback = drop tables.

**Acceptance criteria (testable).**
- GIVEN a member of unit A, WHEN they request unit A's rollup, THEN they get it; WHEN they
  request unit B's, THEN 403.
- GIVEN a viewer (not a unit member), WHEN they request a unit rollup, THEN 403.
- GIVEN an owner, WHEN they request the workspace-wide rollup, THEN it aggregates over all units'
  records within the bounded scan.

**Dependencies.** F1 + F3 (implemented); NEW-06 metric catalog conventions.

**PENDING product-owner decisions:** whether business units are formal OrgMember groups or
lightweight tags; which aggregations ship in v1; whether rollups may cross objects (joins via
Section 1 relationships).

---

## 6. Enterprise integration needs [STATUS: SPEC ONLY]

**Product definition.** Which NEW-08 connector surfaces apply to custom objects:

1. **CSV/connector import into a custom object** — rows validated against field definitions with
   per-row error reports (reuse F2 validation); import never partially commits silently.
2. **Field mapping to/from external systems** — NEW-08 field-mapping service extended with
   custom-object field defs as mappable endpoints; mappings validated against the SAME field
   types (no lossy coercion beyond the documented normalization).
3. **Outbound sync of custom object records** via NEW-08 sync engine with conflict policy reuse.
4. **Webhook events** (NEW-07) for `custom_object.record.created/updated/deleted` so enterprise
   customers can react in their own systems.

**Permissions & threat model.** Connection management = NEW-08's rules (owner/admin). Import into
an object requires record-write rights (member = own records only — an import by a member
attributes rows to that member). Threats: (a) bulk DDL via import — imports may never create or
alter FIELD definitions; (b) validation bypass — all rows go through F2, no raw upserts;
(c) webhook payload leakage — record webhooks are tenant-scoped and respect the read-all policy.

**Migration strategy.** No new tables required for v1 of items 1–2 beyond NEW-08's existing
mapping tables gaining custom-object references (additive columns); item 4 needs only event catalog
entries, not schema.

**Acceptance criteria (testable).**
- GIVEN a CSV row with an unknown field, WHEN an import runs, THEN the row is reported as errored
  and no partial record is created for it.
- GIVEN a member running an import, WHEN rows succeed, THEN each created record has
  `createdBy = member` (their own records only).
- GIVEN a webhook subscription for `custom_object.record.created`, WHEN a record is created,
  THEN the NEW-07 emitter fires once with a tenant-scoped payload.

**Dependencies.** F1–F3 (implemented); NEW-08 integration framework; NEW-07 webhooks.

**PENDING product-owner decisions:** batch size caps; whether imports can update existing records
by a key field; which connectors ship first.

---

## 7. Permissions & audit for custom objects + automation [STATUS: SPEC ONLY (F1 rows implemented)]

**RBAC matrix proposal (consolidated).** F1's implemented matrix is Section 0. The proposal adds
the spec-only capabilities' rows:

| Capability | owner | admin | member | viewer |
|---|---|---|---|---|
| Relationship DDL (S1) | YES | YES | 403 | 403 |
| Link values | ANY | ANY | own records only | 403 |
| Workflow rule DDL (S2) | YES | YES | 403 | 403 |
| Segment create (S3) | YES | YES | personal segments only | 403 |
| Campaign DDL + approvals (S4) | YES | YES | read-only | read-only |
| Suppression list DDL (S4) | YES | YES | read-only | read-only |
| Business unit DDL (S5) | YES | YES | 403 | 403 |
| Unit rollups (S5) | ALL | ALL | own unit only | 403 |
| Integration mappings (S6) | YES | YES | 403 | 403 |

**Threat model (cross-cutting).** (a) Role resolution must ALWAYS come from the active OrgMember
row (never the client, never the JWT claim alone) — F1 routes already do this; (b) tenant
isolation is enforced on every query via the scope model in Section 0; (c) audit failures never
block the operation but are logged (existing house convention); (d) DDL on archived objects
remains possible only for reactivation (no silent data mutation under archive).

**Audit event catalog (proposal for spec-only capabilities):** `custom_object_link_created`,
`custom_object_link_value_attached/detached`, `custom_object_workflow_rule_created/updated/
deleted`, `custom_object_workflow_run_completed`, `custom_object_segment_created/updated/deleted`,
`campaign_created/activated/paused/archived`, `campaign_step_approved` (with approver id),
`campaign_membership_suppressed`, `suppression_list_updated`, `business_unit_created/updated/
deleted`, `custom_object_report_created/shared`, `custom_object_import_run` (with row error
counts). Each event carries actor, resource, resourceId and tenant scope.

**Migration strategy.** No schema for the matrix itself; the audit catalog reuses AuditLog rows
(no schema change).

**Acceptance criteria (testable).**
- GIVEN each matrix cell marked 403, WHEN the capability's API is called by that role, THEN the
  response is 403 with an honest error and an audit denial event is written.
- GIVEN an archived object, WHEN a member attempts any record write, THEN it is rejected
  (implemented in F1; asserted again for every new surface).

**Dependencies.** F1 (implemented); the section above is normative for S1–S6 when they ship.

**PENDING product-owner decisions:** whether any member-facing approvals are ever allowed;
whether audit for record reads is needed (F1 does not audit reads today — volume vs. traceability
trade-off is a product-owner call).

---

## Traceability

- Implemented foundation: `src/lib/custom-objects/custom-object-service.ts`,
  `src/lib/custom-objects/record-service.ts`, `src/lib/custom-objects/query.ts`,
  `src/lib/custom-objects/http.ts`, `src/app/api/custom-objects/**`,
  `src/components/dashboard/custom-objects-tab.tsx`,
  `tests/unit/custom-object.test.ts`, `tests/unit/custom-object-records.test.ts`.
- Related packages: NEW-03 (social draft-only policy), NEW-05 (CRM foundation), NEW-06 (metrics),
  NEW-07 (public API + webhooks), NEW-08 (integration framework).
- House data conventions: additive migrations only; no FK constraints on tenant data; JSON
  columns for flexible payloads validated in the service layer.
