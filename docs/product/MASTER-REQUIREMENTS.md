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

- Discover businesses by niche, geography, industry, keywords and supported sources.
- Support AI-assisted intent parsing/query generation where configured.
- Normalize and deduplicate records; preserve source URLs and provenance.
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
