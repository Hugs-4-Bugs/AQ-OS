# AcquisitionOS — Master Product Requirements

**Status:** Canonical product requirements baseline  
**Audit date:** 2026-12-10  
**Repository baseline reviewed:** develop @ b4fa0f17cda7ee626e3cc93342adc4b9bf955a19  
**Owner:** Product + Engineering  
**Related:** [AI platform requirements](../ai/AI-PLATFORM-REQUIREMENTS.md) · [Context, memory and Graphify](../ai/CONTEXT-MEMORY-KNOWLEDGE-GRAPH.md) · [AI agent operating contract](../ai/AGENT-OPERATING-CONTRACT.md) · [Requirements traceability](REQUIREMENTS-TRACEABILITY.md)

> This document consolidates product decisions already present in the repository and the available AcquisitionOS conversation context. It is not proof that every requirement is implemented. The source code, tests, CI, live integrations and production environment each provide different levels of evidence. Where sources conflict or implementation has not been inspected, the status is explicitly marked for verification instead of guessed.

## 1. Product definition

AcquisitionOS is an AI-native client-acquisition operating system for agencies, consultancies, freelancers, B2B service providers and outbound-heavy sales teams. It connects prospect discovery to qualified opportunities, personalized engagement, replies, meetings, pipeline progression and proposals in one workspace.

**Core promise:** reduce manual prospecting and fragmented acquisition work by providing a measurable, evidence-grounded, user-controlled acquisition workflow.

**Primary lifecycle:**

Discover → Research → Identify Gaps → Opportunity Report → Score → Personalize → Outreach → Reply Intelligence → Meeting → Pipeline → Proposal → Close

The product should optimize for qualified conversations and closed opportunities, not raw lead counts or bulk message volume.

## 2. Product principles and constraints

1. **The full acquisition loop is the product.** New features should improve an end-to-end acquisition outcome, not create disconnected dashboards.
2. **Evidence before claims.** Scores, reports and recommendations must expose their sources, confidence and limitations. Unsupported model output is not a business fact.
3. **Human control by default.** Draft/approval behavior is the default for external actions. Autonomous execution is available only where the user explicitly configures it and the plan/permissions allow it.
4. **One logical billable action, one charge.** Credits and paid operations must remain idempotent across retries, duplicate requests, reloads and concurrent execution.
5. **One application and coherent data model.** Avoid duplicating users, leads, businesses, permissions, credits, pipeline or agent-memory systems.
6. **Backend authorization is authoritative.** UI gates are presentation only. Reuse the canonical entitlement and permission services.
7. **Security and privacy are product requirements.** Tenant isolation, least privilege, consent, safe handling of secrets, deletion/export, auditability and outbound compliance are not optional polish.
8. **Truthful implementation claims.** A file, mock, UI affordance or roadmap entry is not proof of a working feature. Apply the completion levels in Section 11.
9. **Provider/model neutrality.** AI tasks should be routed through supported provider adapters and user/platform configuration rather than being permanently bound to one vendor or model.
10. **Predictable economics.** Credit costs, model spend, external API costs and rate limits should be visible before or at the point of use.

## 3. Customers and primary use cases

| Persona | Core job | AcquisitionOS value |
|---|---|---|
| Solo agency / service founder | Find local or niche prospects, identify service opportunities and win retainers without spending hours prospecting | Evidence-backed discovery, scoring, outreach drafts, reply triage and follow-up |
| Independent consultant | Personalize every approach and retain control over tone and sending | Context-aware AI Copilot, explainable research and human approval |
| B2B sales lead / small team | Standardize SDR execution, share pipeline and report conversion | Team/role support, workflows, analytics, APIs and automation |
| Platform operator | Operate a secure SaaS with reliable billing and low support load | Observability, cost controls, audit logs, backup/restore and admin tooling |
| API/RevOps integrator | Run acquisition through scripts or an existing CRM | Scoped API keys, usage limits, versioned APIs and event webhooks |

The existing persona document is the supporting detail source. Persona-specific anecdotes and numerical targets should be treated as hypotheses until measured in product analytics.

## 4. Functional product requirements

### 4.1 Identity, workspace and account security

- Signup, sign-in, verification, password reset, session refresh/revocation and supported OAuth flows.
- MFA, device/session management, account security alerts and audit history.
- Organizations/workspaces, invitations and role-based access where supported.
- API keys must be scoped, revocable, rate-limited and usage-attributed.
- Enforce ownership and authorization at every server boundary; client visibility is not authorization.
- Preserve existing users, subscription records, credentials and identity associations during changes.

**Verification note:** authentication and account modules are extensively represented in source and feature documentation. Provider registration, OAuth scopes, domains and deployment configuration still affect runtime availability.

### 4.2 User context and business configuration

AcquisitionOS must keep these concepts separate:

- **Personal User Context:** what the user does, expertise, services, goals, preferred audience, tone, style, positioning and working preferences.
- **Business Profiles:** one or more businesses/offers, niches, services, target markets, goals and brand details.
- **Discovery Context / Campaign Override:** an optional context selected for a specific discovery run, including the explicit no-override state and campaign ownership validation.
- **Lead/Prospect Context:** facts and evidence about the target business/contact.

The AI should combine only the relevant, authorized context for each task. One context source must not silently overwrite another. A selected campaign or profile for one discovery run must not unexpectedly become the user's global default.

### 4.3 Lead discovery and enrichment

- Discover businesses by niche, geography, industry, keywords and supported sources, including configured search providers (for example Google Programmable Search and SerpAPI where credentials are present).
- Support optional proxy rotation/pools and per-source scraping metrics only when configured; expose source health, rate limits and safe fallback rather than silently rotating through untrusted infrastructure.
- Support AI-assisted intent parsing/query generation where configured.
- Normalize and deduplicate records; preserve source URLs and provenance.
- Support CSV import/export, lead comparison and website screenshots where the source can be retrieved safely.
- Detect high-engagement or recent activity spikes as hot leads; explain the trigger and avoid treating an unverified engagement heuristic as purchase intent.
- Scrape/research public websites responsibly, respect robots.txt and applicable terms, protect against SSRF and unsafe URLs.
- Detect website quality and digital-presence gaps using reproducible signals.
- Enrich prospect/business information only from permitted sources; distinguish missing data from negative evidence.
- Persist job state, progress, retries and outcomes; safely resume where supported.
- Prevent duplicate discovery work and duplicate credit charges.
- Keep lead ownership, tenant association and context association correct.

### 4.4 Research, gap analysis and opportunity reports

For each suitable prospect, produce a structured report containing:
- business summary and relevant public evidence;
- website and digital-presence observations;
- specific gaps or opportunities that the user's services could address;
- evidence links, timestamps and source freshness;
- likely decision-maker/contact details only where legitimately available;
- a clear separation between verified fact, inference and recommendation;
- confidence, limitations and missing information;
- a concise, actionable opportunity summary.

Do not fabricate revenue, traffic, customer counts, pain, budgets, conversion rates, ROI or financial impact. Unknown must remain unknown.

### 4.5 Qualification and scoring

- Score fit, opportunity quality, urgency, engagement/reply likelihood and other explicitly defined factors.
- Explain each dimension and identify the evidence contributing to it.
- Keep model confidence separate from measured conversion probability.
- Allow user overrides and retain the original score plus override/audit information.
- Calibrate models against actual outcomes before claiming predictive accuracy.
- Re-score when source data becomes stale or a material event occurs.

### 4.6 Personalization and outreach

- Generate user-specific, prospect-specific messages using the selected personal context, business profile, campaign and verified prospect evidence.
- Support editable drafts, channel-appropriate tone, language and calls to action.
- Preserve the user's sender identity/signature and connected sending account.
- Support configured email workflows, sequences, scheduling, delivery status, bounce handling, click/open events where lawful, unsubscribe and suppression.
- Channel availability is connector-dependent. Current README explicitly treats LinkedIn and Instagram outreach as roadmap rather than guaranteed working integrations; WhatsApp is documented as notifications-only in parts of the application. Do not describe these as production-ready without channel-specific evidence.
- Draft-first is the default. A send can occur automatically only under an explicit autonomous mode, valid consent/policy/entitlement and configured safety limits.
- Respect sending limits, suppression lists, opt-outs, provider policies and anti-spam laws. Never send real outreach during tests.

### 4.7 Reply intelligence and inbox workflow

- Connect authorized inbox providers and associate messages/threads with the correct user, lead and campaign.
- Classify replies such as interested, not interested, meeting request, objection, unsubscribe and out-of-office.
- Extract buying signals, questions, next steps and meeting intent with evidence and confidence.
- Preserve the original reply and explain the automated classification.
- An unsubscribe or do-not-contact signal must stop future outreach according to policy.
- AI must not silently move a lead to a terminal/lost state without a user-configured rule or explicit human action.

### 4.8 Meetings and calendar

- Detect scheduling intent and propose slots using authorized calendar availability and timezone preferences.
- Support approval, assisted and explicitly configured autonomous modes.
- Generate meeting links only through a configured and verified provider.
- Track proposed, approved, confirmed, rescheduled, completed and cancelled states.
- Generate preparation notes, agendas, objections, action items and follow-up drafts with grounded context.
- Do not claim Zoom/Teams/Calendly support is complete while adapters or OAuth lifecycle work remain open.

### 4.9 Pipeline, deals and proposals

- Provide a coherent lead/deal pipeline with configurable stages, notes, tasks, reminders and activity history.
- Track acquisition attribution from discovery and outreach to reply, meeting and won/lost outcomes.
- Provide proposal/SOW generation based on verified meeting notes and approved service/business context.
- The structured proposal draft should cover Executive Summary, Problem Statement, Proposed Solution, Implementation Timeline, Investment & ROI (only where evidence supports quantified claims) and Next Steps.
- Proposals must be drafts until reviewed; pricing and legal terms require user confirmation.
- Long-term extension: e-signature, invoice/payment follow-up and post-sale delivery/client lifecycle management.

### 4.10 Workflow builder and autonomy

- Visual definitions, templates, triggers, schedules, actions, conditions, branching and retries.
- Persist execution state, checkpoints, logs, approvals, errors and next-action state.
- Pro and Elite AI workflow generation must use the canonical workflow_access entitlement; do not reintroduce an Elite-only hard-coded gate.
- Scheduled automation must be timezone-aware, idempotent and recover safely after missed ticks or process restarts.
- Each external side effect must have an approval policy, idempotency strategy, execution budget, rate limit and stop condition.
- Workflow instructions and effective context must be snapshotted for explainability.
- Never downgrade an existing autonomous workflow to manual-only behavior as an unrelated refactor.

### 4.11 AI Copilot and knowledge retrieval

- Context-aware chat and streaming/cancellation where available.
- Retrieve authorized user-provided knowledge and product context through RAG.
- Support documented ingestion paths (currently documented for URLs, CSV and text); do not claim every file type or connector is supported unless implemented.
- Surface source references and distinguish retrieved text from generated inference.
- Manage prompt templates/versions and audit changes.
- Persist conversation history according to the supported storage contract and user privacy controls.

### 4.12 Analytics, reporting and observability

- Track discovery, qualification, outreach, replies, meetings, pipeline conversion and outcomes.
- Separate actual measured metrics from AI estimates or heuristic scores.
- Provide per-user/tenant AI cost and credit usage visibility.
- Where predictive analytics is enabled, forecast lead conversion/close likelihood, lead velocity, credit/provider spend, throughput and workflow risk with clear baselines and limitations; detect anomalies in lead, AI usage/cost, billing and workflow signals.
- Distinguish deterministic/statistical forecasts from learned or LLM-generated predictions. Track model/version, forecast horizon and actualized outcomes so accuracy can be measured; do not represent heuristic estimates as calibrated ML probabilities.
- Include health, latency, provider failure, retry, queue, memory, logging and execution metrics.
- Avoid logging prompts, generated content, provider response bodies, credentials or sensitive tool data.
- Report SLA, conversion or performance claims only when the underlying measurement and sample definition are available.

### 4.13 Billing, plans and credits

The existing pricing strategy document defines the commercial direction as **credits, not seats**:
- Free, Pro and Elite tiers, with monthly credit grants and rollover caps.
- Credit packs and optional seat add-ons.
- Pro and Elite access to AI workflow creation via workflow_access.
- Hard stop rather than surprise overage by default.
- Pre-action credit cost preview, ledger integrity, refunds on failed eligible operations and idempotent billing.

The pricing document's $0 / approximately $29 / approximately $99, credit allowances and feature matrices are strategic specifications last reviewed 2026-09-09, not verified live prices. Confirm current code, payment configuration and approved pricing before showing or charging those amounts. A prior conversation note also records an idea of 5 Free credits per day and unlimited premium usage. That conflicts with the strategy document's monthly capped allowances and its explicit rejection of unlimited plans. Treat this as an unresolved product decision: do not implement or advertise either conflicting schedule until the owner confirms the intended policy.

### 4.14 Integrations and extensibility

- Provider integrations for supported email, calendar, messaging, search, payment and AI services.
- Provider credentials must be encrypted, user/tenant-scoped and passed per request; never temporarily mutate process-global environment variables with tenant credentials.
- Integrations must expose connection status, capability status, validation, disconnect/revoke and failure handling.
- Public API, scoped keys, rate limits, usage analytics and event webhooks are a strategic requirement.
- API versioning, user-managed outbound event subscriptions, SDKs and connector marketplace remain roadmap work unless separately verified.

### 4.15 Privacy, compliance and safety

- Data minimization, consent, retention and deletion controls must be designed per data category.
- User data export/import and account deletion must cover associated leads, messages, memories, files and external tokens according to policy.
- Maintain tenant isolation for every query, cache key, vector retrieval, memory access and execution-history endpoint.
- Treat public websites, inbound emails, documents, tool results and model responses as untrusted input; defend against prompt injection and unsafe tool invocation.
- Respect source-site terms/robots rules, privacy and anti-spam regulation.
- Keep legal policy and company attribution claims pending authorized legal review.

### 4.16 UX and platform experience

- Responsive web application; native mobile app is not in the current one-year product scope.
- Accessible keyboard interaction, clear loading/error/empty states and consistent design-system components.
- User-visible AI controls: model/provider selection where exposed, context choice, autonomy/approval state, estimated credits/cost, evidence, confidence and limitations.
- Avoid fabricated metrics, generic AI filler and non-functional controls.
- Provide onboarding that captures user context and guides first successful discovery-to-meeting workflow.



### 4.17 Notifications and realtime event delivery

- Provide an in-app notification center with read/archive state and user-level event/channel preferences.
- Support configured email, Telegram, WhatsApp and Web Push notification channels. These channels are connector/configuration dependent; code presence does not prove credentials, templates, delivery, consent or provider registration.
- Fan out notification events through a central engine with channel-level status, retry policy, suppression and safe failure behavior.
- Support real-time updates through the existing WebSocket/SSE event surfaces for AI, workflows, payments and notifications.
- Do not block core request completion on non-critical notification delivery. Use durable delivery state/retries where needed.
- Keep tenant ownership and personal notification preferences enforced on the server; prevent duplicate broadcasts and notification storms.

### 4.18 Subscription, payments, invoices and financial operations

- Support Free/Pro/Elite plan state, entitlements, subscription lifecycle, trials, upgrades/downgrades and preview-before-commit.
- Support Stripe for relevant international payments and Razorpay for India/INR where enabled. Payment provider credentials, price IDs, webhook secrets and public callback URLs are deployment prerequisites.
- Verify webhook signatures, deduplicate event IDs, make payment fulfillment/refund/credit grant idempotent and reconcile provider events with the local ledger.
- Provide a self-service billing portal where Stripe is configured.
- Support credit add-on purchases, coupon validation, invoices with numbering/PDF/email, failed-payment retries/reconciliation, full/partial refunds and ledger reversal.
- Financial changes must be auditable. Never trust client-supplied amounts, provider redirect query parameters or unsigned webhook bodies.
- Treat invoice/GST/HSN/place-of-supply/reverse-charge correctness as a jurisdictional compliance requirement. Keep tax/legal treatment pending approved accounting/legal rules.
- Payment integrations must fail safely when keys or webhook secrets are missing; do not describe unconfigured payment routes as operational.

### 4.19 Organization, team and API administration

- Support organization creation, membership invites, role changes and tenant-level branding where implemented.
- Preserve strict tenant and role boundaries for leads, campaigns, workflows, memory, reports, notifications and billing.
- Provide scoped API key create/rotate/revoke/expiry, rate limits, scope checks and usage analytics.
- Administrative actions must be MFA-protected where required, least-privilege, audited and protected against privilege escalation.
- White-label branding and custom domains remain subject to the roadmap and plan availability; do not infer general availability from stored settings fields alone.

### 4.20 Platform administration, health and recovery

- Provide authorized admin surfaces for billing operations, refunds, feedback moderation, API-key analytics, system health and audit history.
- Provide database backup/list/restore paths with integrity checks, retention policy, encryption and a tested recovery runbook.
- Health endpoints should distinguish liveness, readiness, database reachability and external dependency health; do not expose secrets or internal details publicly.
- Operational telemetry should cover API latency/errors, AI/provider usage and cost, queue depth, workflow outcomes, payment failures and database performance.
- Error forwarding (for example, Sentry) and OpenTelemetry collectors are configuration-dependent. Mark them inactive until the endpoint/DSN is actually configured and a safe test event is received.
- Never perform destructive backup cleanup, database restore or production maintenance without an explicit change plan and verified recovery point.

### 4.21 Feedback and crash-reporting system

- Allow users to submit bug reports, feature ideas and general feedback with category/severity and optional screenshots.
- Capture client crashes through an error boundary and controlled crash-report route.
- Provide a status lifecycle, comments and admin triage/analytics.
- Sanitize uploaded screenshots and reports, avoid capturing tokens, passwords, private prospect correspondence or unrelated personal data, and enforce reporter/admin access boundaries.
- Feedback content is untrusted input and must not become an instruction to an AI coding agent.

### 4.22 Messaging hub and broadcast delivery

- Support broadcast composition, configured channels, delivery tracking, retry and dead-letter queue handling where authorized.
- Channel availability depends on valid provider credentials, user consent, rate limits and templates.
- A broadcast is not proof of support for outbound prospecting on every channel. Distinguish notifications, internal broadcasts and customer/prospect outreach.
- Provide preview, recipient validation, suppression/opt-out checking, explicit approval and idempotent send semantics before dispatch.
- Dead-letter events must be inspectable and safely replayable without duplicate sends.

### 4.23 Competitor intelligence, reporting and dashboards

- Support competitor discovery/analysis across permitted public SEO, social, pricing, review and positioning signals, preserving sources and collection time.
- Track competitor snapshots to distinguish new observations from changes; avoid unsupported claims about competitor revenue or private customer data.
- Provide on-demand and scheduled reports with export, access controls and delivery preferences.
- Provide dashboard widgets for acquisition metrics, forecasts, goals, tasks, leaderboards, territory/region views and digests where data supports them.
- Keep measured activity and outcomes separate from model-generated insights, inferred benchmarks and heuristic forecasts.
- Any aggregated benchmark product must be anonymized, privacy-thresholded and subject to a separate data-use review.

### 4.24 Privacy, consent, data export and deletion operations

In addition to the security principles in Section 4.15:
- Provide the supported consent, personal-data export, account/data deletion, DPA and retention request workflows.
- Ensure export and deletion cover associated user data, leads, conversations, uploaded knowledge, agent memory, provider tokens, workflow executions and relevant tenant records according to a documented legal exception policy.
- Maintain deletion propagation to embeddings, vector indexes, caches, backups and connected providers where the platform controls those copies.
- Treat GDPR and India's DPDP compliance as ongoing operational requirements requiring legal review, not a checkbox or an assertion that a toolkit route makes the organization compliant.
- Define retention by data category, and preserve only the minimal invocation/idempotency metadata needed to prevent duplicate side effects.

### 4.25 Platform infrastructure and internationalization

- Support the currently configured deployment and database architecture without assuming that the existence of Railway, Docker, Kubernetes or other deployment files means those environments are production-supported.
- Redis/pub-sub is an optional multi-instance capability; single-instance mode must behave correctly without it where documented.
- Internationalization scaffolding exists in dependencies, but full English/Hindi or multilingual UI support remains planned until translation coverage, locale formatting, date/time handling and RTL/accessibility (where relevant) are verified.
- Future scale work includes PostgreSQL migration, durable background queues, multi-region deployment/data residency and SDKs. These require separate migration/operations plans and are not implied by a source config file.


## 5. AI-first product requirements

The AI platform is specified separately in [AI-PLATFORM-REQUIREMENTS.md](../ai/AI-PLATFORM-REQUIREMENTS.md). At a product level, the requirements are:
- model/provider-neutral task execution, BYOK where supported and local inference options;
- multi-model and multi-agent collaboration with measurable parallelism and synthesis;
- user/business/lead/knowledge context isolation;
- evidence-grounded outputs and disagreement handling;
- controlled tools and approval gates;
- traceable spend, quotas, evaluation and provider health;
- secure, durable and bounded memory with explicit provenance and lifecycle.

## 6. Strategic future roadmap

Items below are future requirements, not a claim that they are implemented.

### Near-term product completion (source roadmap)

- API versioning and compatibility policy.
- Signed outbound event webhooks and customer subscription UI.
- Deliverability and sender-reputation dashboard with stop rules.
- Weekly acquisition digest.
- True mobile-responsive audit for complex tabs.
- Vertical packs for web-design agencies: discovery prompts, scoring criteria, outreach and reports.
- Per-step sequence analytics.
- Per-tenant AI/search/email cost dashboard.
- Indian GST invoice/tax report refinement.
- White-label general availability, accessibility remediation and report-scheduler UX.

### Next-year strategic extensions (source roadmap)

- Aggregated, anonymized niche-conversion benchmarks with privacy thresholds.
- Service-recommendation engine based on the user's profitable niches and outcomes.
- Competitor pricing intelligence and underpricing opportunities.
- AI proposals/SOWs from meeting notes, e-signature integration, invoice/payment follow-up.
- PostgreSQL migration only after schema parity, migration plan, backup/restore proof and operational approval.
- Durable background job queue for discovery, scraping and AI batch work.
- Multi-region deployment and data residency.
- JavaScript/Python public API SDKs.
- Marketplace for certified vertical templates.
- SOC 2 readiness, DPDP alignment and GDPR DSAR automation.

### Longer-horizon or exploratory requirements from product strategy

- Extend AcquisitionOS from acquisition into a broader client lifecycle and service-delivery operating layer.
- Offer optional white-label and agency management capabilities.
- Develop API-first and partner/connector extensibility.
- Explore additional geographies and data-residency options.
- Consider native mobile only beyond the currently documented one-year horizon.

These items require product prioritization and should not be silently promoted into committed sprint scope.

## 7. Explicit non-goals

- Not a generic replacement for Salesforce or HubSpot; integrate with existing CRM systems.
- Not a prebuilt purchased contact database; prospect discovery is intended to use permitted live sources.
- Not a bulk cold-email cannon or 10,000-message-per-day product; quality and relevance take priority.
- Not per-seat-only pricing.
- Not an unlimited AI plan that ignores provider cost.
- Not a native mobile app in the current one-year horizon.
- Not a system that sends, spends, books or changes customer data without configured authority and safety controls.

## 8. Product decision rules

When two documents or implementation paths disagree:
1. Preserve current data and existing user-facing behavior.
2. Inspect current code, tests, schema and the exact caller path.
3. Treat merged source plus passing tests as implementation evidence; treat feature branches as proposed changes.
4. Treat the most recent approved product decision as intent, not proof of implementation.
5. Keep unresolved conflicts visible in an ADR/issue; do not silently infer a policy.
6. Update this PRD, traceability record, roadmap and issue/PR together when a product decision changes.

## 9. Sources consolidated

- docs/product/PRODUCT-VISION.md
- docs/product/FEATURE-ROADMAP.md
- docs/product/USER-PERSONAS.md
- docs/product/PRICING-STRATEGY.md
- docs/01-overview/PRODUCT-OVERVIEW.md
- docs/01-overview/FEATURE-LIST.md
- AGENTS.md (protected feature and safety contract)
- Current repository tree and AI implementation anchors inspected on 2026-12-10
- Available AcquisitionOS conversation context: AI-native lifecycle, BYOK/model-agnostic direction, RAG, multi-model/agent orchestration, outreach channels and future client-acquisition lifecycle

## 10. Review cadence

Product owner review quarterly and whenever pricing, plan entitlements, AI autonomy, data handling or core acquisition lifecycle changes. Engineering reconciles feature status against actual code and tests at least once per release.



## 11. Locked platform decisions — 2026-12-10

These decisions are approved by the product owner and are binding for subsequent design and implementation. They supplement—not silently override—existing privacy, legal, security, pricing and admin-console policies.

### 11.1 External data-provider credentials: dual operating modes

Apollo and MillionVerifier MUST support both:
1. **Customer/team BYOK:** an individual, company or workspace can connect its own provider credentials. Credentials are encrypted at rest, scoped to the owning user/workspace, never exposed after save, and never shared across tenants.
2. **Paragonel-managed service:** users without credentials may use Paragonel-managed provider access, subject to plan entitlements, transparent AcquisitionOS credit/usage charging, platform budgets, provider terms, abuse controls and per-tenant fair-use limits.

Resolution order: valid workspace credential → valid user credential where policy permits → platform credential only when the user/workspace has explicitly opted into managed service and is entitled. Do not silently use platform credentials when a customer's BYOK credential fails. Show the selected mode, expected charge/credit impact, provider status and any quota limitation before execution where practicable.

The platform must support credential rotation, revocation, health/status checks, usage attribution, budget ceilings, rate limiting, audit events and a safe not-configured state. Secrets must never enter logs, prompts, exports, analytics or support tickets.

### 11.2 Lead discovery source priority

**Apollo is the first-priority source** in discovery ordering and default source selection when configured and eligible. Other configured sources remain available as secondary/parallel sources according to user settings and cost policy. Preserve source provenance, provider record IDs, retrieval timestamps, query parameters and field-level confidence.

Apollo search and enrichment are distinct operations. Do not imply that a search result contains a verified email if the API did not return one. Respect Apollo plan/API permissions, rate limits, credit consumption, field availability and terms. De-duplicate by normalized domain, company identity and person identity; retain conflicting source values with provenance rather than silently overwriting them.

### 11.3 Email contact verification

**MillionVerifier is the second-stage email verification provider** after contact discovery (Apollo first). The contact pipeline is:
1. Discover contact/email candidate from Apollo or another authorized source.
2. Normalize and validate syntax/domain/MX with deterministic checks.
3. Check cached verification record and freshness before spending a verification credit.
4. If a fresh verification is needed and the workspace/user has configured MillionVerifier or opted into managed access, call MillionVerifier.
5. Store raw provider status, normalized status, reason, timestamp, provider request ID and verification policy version.
6. Apply a policy gate before outreach: deliverable may proceed; risky/unknown/catch-all/accept-all and disposable addresses require explicit policy; invalid addresses are blocked from automated sending.
7. Reverify stale results according to configurable TTL and before high-risk campaigns; do not repeatedly bill for the same unchanged address.

Verification is not a guarantee of inbox placement or consent. Never represent verification as proof of lawful marketing permission. Suppress bounced, unsubscribed, complained, do-not-contact and legally restricted recipients independently of verification status.

### 11.4 Payment gateway priority

Razorpay is the preferred/default gateway for India and INR. Stripe is the secondary gateway and may be used where Razorpay is unavailable, unsupported for the requested market/currency, or not configured. Gateway selection is resolved before creating an order and is persisted with that order. Never switch providers silently after checkout/order creation. A user must be told if another supported gateway is required.

Both gateways must share one canonical plan/entitlement/credits ledger. Require server-side signature/webhook verification, idempotency, replay protection, amount/currency/order matching, duplicate-event handling, reconciliation, refund/chargeback state handling, audit trail and test-mode coverage. Browser success callbacks alone never grant entitlements. Do not create duplicate subscriptions or credit grants across retries/webhook races.

### 11.5 Support chatbot and skill routing

The existing in-product chatbot is the front door and must use an explicit, versioned skill registry for AcquisitionOS-supported tasks. Skills have declared scope, input/output schemas, permissions, data access, confidence/quality thresholds, side-effect classification, tool allowlists and evaluation tests.

Routing policy:
- In-scope, high-confidence, authorized query → execute the relevant skill.
- Ambiguous/low-confidence query → ask a focused clarification or provide a bounded answer with uncertainty.
- Out-of-scope query, repeated failed resolution, explicit human request, billing/account/security issue or sensitive complaint → create/route a support ticket.
- Ticket contains conversation summary, user/workspace/ticket references, relevant diagnostics and user-provided context; redact secrets, payment data and unnecessary personal data.
- Confirm ticket creation and provide a ticket reference; do not claim a human has replied until the support system confirms it.
- Use the existing in-app/admin support queue as the initial notification/assignment surface. Email notifications are a later configurable delivery channel, not a hard-coded address.
- Support agents see only the minimum records authorized for their support role; access is audited. Support tools cannot grant themselves broader admin permissions.

### 11.6 Workspace, team subscription, RBAC and seats

The product uses distinct individual user identities grouped into workspaces/organizations. **A shared login/password is not the team model.** One workspace owner/admin can invite multiple individual users; each member authenticates separately and actions are attributable to that identity.

A workspace subscription covers a configurable seat allowance. The platform owner/super-admin controls plan catalog, maximum/allowed seat limits, seat pricing/entitlements and exceptions. Workspace owner/admin assigns available seats and invites/deactivates members. Enforce seat count server-side and transactionally to prevent concurrent over-allocation. Define pending invite, active, suspended, deactivated and seat-released states.

Authorization is layered: platform role → workspace membership/role → resource ownership/sharing → action permission/entitlement. Workspace admin sees only that workspace's users, usage and activity; cannot inspect another workspace. Platform owner/super-admin access is limited to approved platform purposes and existing legal/admin-console policy, with least privilege, audit trails, reason/context for sensitive access and controls already documented in applicable policies, Terms, DPA and DPDP materials. Do not expand admin visibility beyond those approved purposes.

### 11.7 Abuse prevention, IP intelligence and fair shared-network treatment

IP address is a risk signal, not a unique-person identity. Do not automatically ban all signups from an IP merely because several people share Wi-Fi, a hostel, office, family connection, carrier-grade NAT or VPN exit.

Use layered risk signals: email domain/disposable-email intelligence, verification status, signup velocity, IP/network reputation, ASN/hosting/VPN/Tor indicators where lawful, device/session signals with privacy minimization, repeated identity/payment patterns, failed challenges, account age, behavior and confirmed abuse. Apply progressive actions:
- low risk: allow;
- moderate risk: email verification, CAPTCHA/proof-of-work or step-up challenge, slower rate limits;
- elevated risk: temporary signup cooldown, limited trial/credit/outreach capability pending verification, manual review;
- confirmed abuse: account/device/session restrictions and narrowly scoped IP/network throttling or block with expiry and appeal path.

Use per-account, per-email-domain, per-IP and network-prefix velocity controls with configurable thresholds and decay. Shared-IP clusters receive friction or review—not blanket permanent bans—unless strong abuse evidence exists. Respect privacy, retention, DPDP and applicable law; minimize raw IP retention, protect it, restrict admin access, document purpose and provide appeal/recovery. Avoid invasive fingerprinting and do not infer identity from IP alone.

### 11.8 Product-wide output integrity and provenance

Every AI- or provider-generated output must be traceable to its inputs, sources, timestamps, model/provider/version, prompt/skill/workflow version, tool calls, transformation steps, confidence/uncertainty, validation results and human edits where applicable. Keep a clear distinction between observed facts, provider claims, model inferences and recommendations.

Applies to lead discovery/enrichment/scoring, sales coach, chatbot, competitor intelligence, company/contact research, website analysis, reports, data import/export, AI pipeline, normal workflows and autopilot. Implement schema validation, field-level provenance, deduplication, deterministic checks, freshness rules, contradiction detection, hallucination/unsupported-claim checks, injection-resistant source handling, safe rendering, export fidelity, import validation and auditability. AI confidence scores must be calibrated/evaluated—not fabricated as decorative percentages.

Autopilot must use explicit per-action permissions, spend/credit caps, rate limits, recipient suppression, approval thresholds, kill switch, pause/resume, idempotency and complete action logs. External side effects default to human approval until the workspace explicitly enables a narrowly scoped policy.

### 11.9 Data lifecycle and legal governance

All new data collection, enrichment, monitoring, support escalation, IP-risk signals, analytics and admin visibility must be mapped to existing Privacy Policy, Terms, user agreement, DPA, DPDP obligations, retention/deletion/export policies and consent/legal basis. This PRD does not authorize access beyond those documents. Before shipping a new category of personal data or admin access, perform a purpose/necessity/retention/access review and update legal documents where required.

## 12. Acceptance principle

A requirement is not complete because it appears in this document or has a UI control. Completion requires code-path evidence, tests, security review, integration behavior, data-quality evidence and—where applicable—authenticated multi-user/browser or real-provider verification. The roadmap defines the phase gates.



## 11. Locked platform decisions — 2026-12-10

These decisions are approved by the product owner and bind subsequent design and implementation. They supplement—not silently override—existing privacy, legal, security, pricing and admin-console policies.

### 11.1 External data-provider credentials: dual operating modes
Apollo and MillionVerifier MUST support both customer/team BYOK and Paragonel-managed service. Users may connect their own keys, or opt into Paragonel's managed credentials when entitled. Resolution order: valid workspace credential, then valid user credential where policy permits, then platform credential only with explicit managed-service opt-in. Never silently use platform credentials after BYOK failure. Show mode, expected credit/usage impact and quota. Encrypt credentials, scope them to tenant/user, support rotation/revocation, usage attribution, budgets and audit. Never expose secrets in logs, prompts, exports, analytics or support tickets.

### 11.2 Lead discovery
Apollo is the first-priority discovery source and default source when configured/eligible. Other configured sources remain secondary or parallel under user settings and cost policy. Preserve source record IDs, provenance, retrieval timestamps, query and field-level confidence. Apollo search and enrichment are distinct; never imply a search result contains an email unless returned. Respect API permissions, credits, rate limits and terms. Deduplicate by normalized domain/company/person identity and retain conflicting values with provenance.

### 11.3 Email verification
MillionVerifier is the second-stage email verification provider after contact discovery. Normalize candidate; check cached result/freshness; verify via workspace/user BYOK or opted-in managed service; store provider status/reason/timestamp/request ID/policy version. Cache and deduplicate to avoid repeated credit use; reverify stale/high-risk contacts under policy. Deliverable may proceed; risky/unknown/catch-all/accept-all requires policy; invalid is blocked from automated sending. Verification is not consent or guaranteed inbox placement. Independently suppress bounced, unsubscribed, complained and do-not-contact contacts.

### 11.4 Payments
Razorpay is preferred/default for India and INR. Stripe is secondary where Razorpay is unavailable, unsupported or not configured. Resolve and persist gateway before order creation; never silently switch after checkout starts. Both gateways use one canonical entitlement/credit ledger, server-side signature and webhook verification, idempotency/replay protection, amount/currency/order matching, reconciliation, refunds/chargebacks and audit. Browser callbacks alone never grant entitlements.

### 11.5 Skill-based chatbot and support
The existing chatbot is the front door and uses a versioned skill registry. Skills declare scope, schemas, permissions, data/tools, confidence thresholds, side-effect level and evaluations. In-scope/high-confidence/authorized queries execute skills. Ambiguous/low-confidence queries ask clarification or state uncertainty. Out-of-scope, repeated failure, explicit human request and sensitive billing/account/security matters route to the existing in-app/admin support queue. Create a ticket with summary and safe diagnostics; redact secrets/payment data; confirm ticket reference only after ticket creation. Support agents get least-privilege access and audited actions. Email notification is a future configurable channel, not a hard-coded address.

### 11.6 Workspace, RBAC and seats
Team access means separate individual identities inside a workspace—not shared credentials. Workspace owner/admin invites and deactivates members; every action is attributed to its user. Workspace subscription covers a seat allowance. Platform owner/super-admin controls plan catalog, seat caps, pricing/entitlements and exceptions; workspace admin allocates available seats. Enforce seats server-side and transactionally. Authorization layers: platform role → workspace membership/role → resource ownership/sharing → action permission/entitlement. Workspace admins see only their workspace. Platform owner access remains limited by approved platform purposes and existing legal/admin-console policy, with audit/reason controls. Do not expand visibility beyond approved policies.

### 11.7 Abuse prevention and shared IP
IP is a risk signal, not identity. Shared Wi-Fi, hostel, family, office, carrier-grade NAT or VPN exit must not trigger automatic blanket permanent bans. Use layered signals: disposable email/domain, verification, signup velocity, IP/network reputation, ASN/hosting/VPN/Tor where lawful, privacy-minimized device/session signals, repeated identity/payment patterns and behavior. Apply progressive controls: allow; step-up email/CAPTCHA; cooldown and limited trial/credits/outreach; manual review; confirmed-abuse restriction. Use account/email/IP/network-prefix limits with decay, expiry and appeal. Shared-IP clusters get friction/review, not blanket blocking absent strong abuse evidence. Minimize and protect IP retention under DPDP/legal policy; avoid invasive fingerprinting.

### 11.8 Output integrity across the product
Every AI/provider output across discovery, contact research, sales coach, chatbot, competitor intelligence, website analysis, reports, import/export, AI pipeline and normal/autopilot workflows must distinguish source facts, provider claims, model inference and recommendations. Preserve input/source provenance, timestamps, provider/model/skill/workflow versions, field-level confidence, uncertainty, validation and human edits. Unknown stays unknown; never fabricate contact/company facts or decorative confidence percentages. Validate schemas, freshness, duplicates/conflicts, imports/exports, prompt injection and authorization. Autopilot requires explicit scoped permissions, spend/credit caps, rate limits, suppression checks, approval thresholds, kill switch, pause/resume, idempotency and action logs. External side effects default to human approval unless explicitly enabled.

### 11.9 Legal and data lifecycle
Map all new collection, enrichment, support escalation, IP signals, analytics and admin visibility to existing Privacy Policy, Terms, user agreement, DPA, DPDP, consent/legal basis, retention, deletion and export rules. This PRD does not authorize access beyond those documents. New personal-data categories/admin access require purpose, necessity, retention and access review and legal-document updates where required.

## 12. Acceptance principle
Documentation or a UI control is not proof of implementation. Completion requires code-path evidence, tests, security review, integration behavior, data-quality evidence and, where applicable, authenticated multi-user/browser or real-provider verification.
