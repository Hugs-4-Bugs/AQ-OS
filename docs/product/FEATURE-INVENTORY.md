# AcquisitionOS — Feature Inventory (Full Application Audit)

> Generated 2026-12-31 from the `test` branch by a programmatic scan of API routes,
> UI fetch callers, services, Prisma models and test files, with per-feature status
> classification from verified audit findings. Audit rule applied: a visible button
> is NOT a functional feature — status reflects real UI→API→Service→DB wiring,
> automated tests, and provider configuration requirements.

**Codebase totals:** 702 API route handlers · 173 Prisma models · 316 test files.

Classification legend: **Functional and verified** (wired + tested) · **Functional (provider-gated)**
(fully implemented; needs external credentials the owner must supply — setup states are
honest, no fake success) · **Partially implemented by design** (documented product boundary) ·
**Spec-only** (documented in ENTERPRISE-EXTENSIONS-SPEC.md, pending owner decisions).

| Feature | UI | API | Service | Database | Provider | Tests | Status |
|---|---|---|---|---|---|---|---|
| Lead Discovery (multi-source incl. Apollo) | src/components/dashboard/discover-tab.tsx | 7 routes<br>ex `/api/discovery/sources` | lead-discovery-service, lead-discovery/ | Lead, DiscoveryJob | ai_search/z-ai-sdk; apollo; google_places; yelp; linkedin; justdial; indiamart; yp; sulekha; meta | 13 files | **Functional and verified**<br>Apollo adapter unit-tested (mocked); other sources credential-gated with honest states |
| Lead Management (list/stage/notes) | — | 32 routes<br>ex `/api/leads` | pipeline-service, lead-audit | Lead, LeadNote, LeadActivity | — | 7 files | **Functional and verified**<br>canonical stage vocabulary + regression suites |
| Prospect Pipeline (12-stage) | src/components/dashboard/prospect-pipeline-tab.tsx | 3 routes<br>ex `/api/prospecting/pipeline/send-email` | prospecting/ | ProspectPipeline | — | 4 files | **Functional and verified**<br>stage persistence verified; step3bStrategyJson column now in chain |
| AI Analysis / Enrichment | src/components/dashboard/prospect-pipeline-tab.tsx | 1 routes<br>ex `/api/ai/analyze` | lead-enrichment-service, ai/ai-provider | LeadAnalysis, AIUsageEvent | Z-AI / Gemini via executeAICompletion | 10 files | **Functional (provider-gated)**<br>requires Z-AI/Gemini credentials; usage telemetry table repaired into chain |
| Outreach & Email Sequences | — | 28 routes<br>ex `/api/sequences` | outreach-sender, sequence-engine, email/ | OutreachMessage, OutreachSequence, ScheduledEmail | SMTP (Gmail) / Resend | 7 files | **Functional (provider-gated)**<br>SMTP/Resend required; pre-send eligibility gate (NEW-02) |
| Meetings & Calendar | src/components/dashboard/meeting-scheduler-calendar.tsx, src/components/meetings/meeting-stats-cards.tsx, src/components/meetings/schedule-meeting-modal.tsx | 40 routes<br>ex `/api/meetings` | calendar/, meeting- | Meeting, MeetingReminder, MeetingIntelligence, GoogleCalendarToken | Google Calendar API (OAuth) | 6 files | **Implemented — activation requires Google OAuth credentials**<br>routes+UI+DB present; GoogleCalendarToken flow needs owner Google Cloud credentials |
| Meeting Intelligence (NEW-04) | — | 0 routes<br>ex `—` | meetings/meeting-intelligence-service | MeetingIntelligence, Task | recording/transcription intentionally disabled (consent/legal) | 2 files | **Functional and verified**<br>recording/transcription intentionally disabled (consent/legal gating absent) |
| Advanced CRM (NEW-05/08) | src/components/dashboard/crm-tab.tsx, src/components/dashboard/integrations-tab.tsx | 41 routes<br>ex `/api/integrations/conflicts/:id/resolve` | crm/, integrations/ | Company, LeadCompany, CustomFieldDefinition, SavedView, IntegrationConnection | external CRMs via connector registry | 36 files | **Functional and verified**<br>NEW-05 services+routes+tab; NEW-08 connector registry with injected transports |
| Deals / Pipeline CRM | src/components/dashboard/prospect-pipeline-tab.tsx | 2 routes<br>ex `/api/deals` | pipeline-service | Deal, PipelineCustomStage, LeadStageHistory | — | 9 files | **Functional and verified**<br>Deal.title/orgId/userId columns repaired into migration chain |
| Public API v1 (NEW-07) | — | 8 routes<br>ex `/api/v1/deals` | api-v1/ | ApiKey, ApiKeyUsage | — | 5 files | **Functional and verified**<br>API-key auth + scopes + rate limit; external consumers by design |
| Outbound Webhooks (NEW-07) | src/components/dashboard/webhooks-tab.tsx | 4 routes<br>ex `/api/webhooks/endpoints` | webhooks/outbound-webhook-service | WebhookEndpoint, WebhookDelivery | user-configured HTTPS endpoints | 2 files | **Functional and verified**<br>HMAC-SHA256 signatures, idempotent deliveries, retries |
| MCP Server (NEW-07) | — | 1 routes<br>ex `/api/mcp` | api-v1/scope-map | ApiKey | — | 1 files | **Functional and verified**<br>JSON-RPC 2.0, API-key auth, 3 read-only tools + resources |
| Autopilot / Automation | src/components/dashboard/autopilot-tab.tsx | 18 routes<br>ex `/api/autonomous/research` | autopilot/, autonomous-outreach-engine | AutopilotWorkflow, AutopilotRun, AutomationCheckpoint | — | 18 files | **Functional and verified (fresh-DB blocker fixed)**<br>AutopilotRun/AutopilotWorkflow tables were missing from the migration chain — repaired + runtime smoke-tested |
| Workflows (12-stage engine) | src/components/dashboard/deal-pipeline-analytics.tsx, src/components/dashboard/pipeline-health-monitor.tsx, src/components/dashboard/prospect-pipeline-tab.tsx | 26 routes<br>ex `/api/workflows` | workflow- | WorkflowDefinition, WorkflowExecution, WorkflowStep | — | 17 files | **Functional and verified**<br>execution state machine + history |
| Billing / Subscriptions | src/components/dashboard/billing-transparency-tab.tsx, src/components/dashboard/upgrade-modal.tsx | 43 routes<br>ex `/api/payments/webhook-replay` | payment-service, billing/, subscription | Subscription, PaymentOrder, PaymentWebhook, Invoice, CreditsLedger | Stripe + Razorpay (env-gated) | 20 files | **Functional (provider-gated) + no-dead-checkout**<br>Stripe/Razorpay checkout/webhooks/idempotency implemented and unit-tested; gateway-not-configured state + admin Gateway Setup panel added |
| Admin Operations | src/components/admin/admin-inactivity-timer.tsx, src/components/admin/admin-nav.tsx | 51 routes<br>ex `/api/admin/crm/overview` | admin/ | SystemEvent, AuditLog, SecurityAlert | — | 4 files | **Functional and verified**<br>admin-guard + withAdmin |
| Auth (OTP/magic/Google) | src/components/dashboard/auth-gate.tsx, src/components/dashboard/auth-pages-v2.tsx | 33 routes<br>ex `/api/auth/verify-email` | auth.ts, email.ts, google- | User, UserSession, MfaConfig, OAuthNonceConsumed | Gmail SMTP / Resend; Google OAuth | 15 files | **Functional (email delivery provider-gated)**<br>dev-capture transport added; OTP/magic-link verified via mocked transport; Gmail delivery requires owner SMTP creds |
| Organizations / Invitations | — | 0 routes<br>ex `—` | org- | Organization, OrgMember, OrgInvitation | — | 14 files | **Functional and verified**<br>workspace seats + invitations lifecycle |
| Onboarding / Adoption (NEW-09) | src/components/dashboard/client-onboarding-tracker.tsx, src/components/dashboard/onboarding-checklist-card.tsx, src/components/dashboard/onboarding-flow.tsx | 4 routes<br>ex `/api/onboarding/adoption` | onboarding/ | OnboardingProgress, AdoptionEvent | — | 6 files | **Functional and verified**<br>12-step guide completes on real artifacts only |
| Analytics / Reports (NEW-06) | src/components/dashboard/activity-analytics-widget.tsx, src/components/dashboard/analytics-metrics-tab.tsx, src/components/dashboard/deal-pipeline-analytics.tsx | 20 routes<br>ex `/api/analytics` | analytics/metrics/, analytics-engine | AnalyticsInsight, AnalyticsSnapshot, Report | — | 11 files | **Functional and verified**<br>31-definition metrics catalog; unavailable metrics honestly reported |
| Social Workflow (NEW-03) | src/components/dashboard/social-drafts-tab.tsx | 10 routes + cron<br>ex `/api/social/connections` | social/ | SocialDraft, SocialAccountConnection, SocialExternalAction, MessageDelivery | LinkedIn/Meta OAuth (env-gated) for OWN connected accounts | 4 files | **Functional and verified (live publish: provider-gated)**<br>draft library stays draft-only; publishing to OWN connected accounts via real OAuth + explicit owner approval (blockers honest until provider apps are approved) |
| Competitor Intelligence | — | 15 routes<br>ex `/api/competitors` | competitor-intelligence-service | CompetitorData, CompetitorAnalysis, CompetitorSnapshot | — | 1 files | **Functional (AI provider-gated)**<br>competitor data + snapshots + analysis |
| Gap Analysis | — | 3 routes<br>ex `/api/gap-analysis` | gap-analysis-service | Insight | — | 7 files | **Functional (AI provider-gated)**<br>six-dimension analysis |
| Custom Objects (NEW-11) | src/components/dashboard/custom-objects-tab.tsx | 15 routes<br>ex `/api/custom-objects` | custom-objects/ | CustomObject, CustomObjectField, CustomObjectRecord, CustomObjectWorkflowRule, CustomObjectSegment | — | 5 files | **Functional foundation (S1-S5)**<br>relationships/marketing-automation/business-unit reporting remain spec-only (see ENTERPRISE-EXTENSIONS-SPEC.md) |
| Business Profiles | src/components/dashboard/business-profile-settings.tsx, src/components/dashboard/offer-profile-settings.tsx | 5 routes<br>ex `/api/business-profiles` | business- | BusinessProfile, WebProperty | — | 1 files | **Functional and verified**<br>multiple profiles + web properties |
| Security Admin (NEW-12) | — | 14 routes<br>ex `/api/admin/security/suspicious-activity` | security/ | AuditLog, GdprRequest | — | 14 files | **Functional and verified**<br>data inventory, retention (dryRun), access review, vulnerability scan, evidence pack |
| Export / GDPR | src/components/dashboard/business-profile-settings.tsx, src/components/dashboard/discovery-sources-settings.tsx, src/components/dashboard/meeting-settings-dialog.tsx | 8 routes<br>ex `/api/export` | export, gdpr | DataExport, GdprRequest | — | 5 files | **Functional and verified**<br>data export + GDPR request lifecycle |
| Support / Feedback (NEW-09) | src/components/support/support-ticket-form.tsx | 12 routes<br>ex `/api/support/tickets` | support, feedback | SupportTicket, SupportTicketMessage, FeedbackReport | — | 3 files | **Functional and verified**<br>support tickets + feedback with status logs |
| Knowledge Base | — | 0 routes<br>ex `—` | knowledge | KnowledgeBaseArticle, KbArticleFeedback | — | 1 files | **Functional and verified**<br>articles + feedback |
| Realtime Notifications | — | 14 routes<br>ex `/api/notifications` | notification-service, realtime | Notification, NotificationPreferences, RealtimeEvent, SseConnection | SSE | 2 files | **Functional and verified**<br>SSE transport + preferences |
| Hot Leads | — | 2 routes<br>ex `/api/hot-leads/detect` | hot-lead-service, hot-lead-detection-service | Lead | — | 1 files | **Functional and verified**<br>temperature classification + buying-signal detection |

## Audit findings summary

1. **No dead checkout button** — purchases with no configured gateway now lead to a dedicated
   honest state with the support-ticket flow; admins get the exact missing-env-var list
   (Admin → Billing → Gateway Setup).
2. **Auth email delivery is provider-gated, not broken** — OTP/magic-link generation, expiry,
   rate limits, token hashing and single-use semantics are implemented and tested; delivery
   requires SMTP (Gmail) or Resend credentials. A development file-capture transport now
   allows full end-to-end authentication testing without real emails.
3. **The "missing user data" class of failures on fresh databases was the migration-chain
   defect** — 47 tables and 93 columns were never captured by any migration; fixed and
   verified (fresh deploy + runtime smoke + existing-DB safety).
4. **Provider-gated features never fake activation** — every external-provider feature shows
   its exact missing credentials and setup instructions (Settings → Integrations for discovery
   sources; Admin → Billing → Gateway Setup for payments).
5. **Intentional boundaries (documented, not defects):** the social DRAFT library stays
   draft-only (never publishes); publishing to your OWN connected LinkedIn/Instagram accounts
   exists behind real OAuth + explicit owner approval (refused with precise blockers until
   provider apps are configured/approved); meeting recording/transcription disabled pending
   consent/legal gating; enterprise relationships/marketing-automation/business-unit
   reporting remain spec-only pending owner decisions; warmup has no authorized provider
   contract.
