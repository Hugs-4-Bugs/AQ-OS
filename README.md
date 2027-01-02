<div align="center">

<br/>

# AcquisitionOS

### AI-native customer acquisition platform

**From discovering prospects to closing opportunities — in one connected workspace.**

[![Next.js 16](https://img.shields.io/badge/Next.js-16-black?style=flat-square&logo=next.js)](https://nextjs.org/)
[![TypeScript 5](https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript)](https://www.typescriptlang.org/)
[![React 19](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react)](https://react.dev/)
[![Prisma](https://img.shields.io/badge/Prisma-ORM-2D3748?style=flat-square&logo=prisma)](https://www.prisma.io/)
[![Tailwind CSS 4](https://img.shields.io/badge/Tailwind_CSS-4-06B6D4?style=flat-square&logo=tailwindcss)](https://tailwindcss.com/)
[![License](https://img.shields.io/badge/License-Proprietary-8B0000?style=flat-square)](LICENSE)

<br/>

</div>

---

## What is AcquisitionOS?

AcquisitionOS is an AI-native customer acquisition platform for businesses that need to discover prospects, understand opportunities, personalize engagement, manage conversations, and move deals through a measurable pipeline.

The product brings the core client-acquisition lifecycle into one workspace:

**Discover → Research → Identify Gaps → Score → Personalize → Outreach → Replies → Meetings → Pipeline → Proposals → Close**

It is being built for agencies, consultancies, B2B service providers, and sales teams that run structured outbound and relationship-led acquisition.

## Product capabilities

The status labels below describe the intended state of the current codebase, not a guarantee that every integration is configured or production-operational.

### Lead discovery and intelligence

- Prospect discovery by industry, niche, and geography.
- Source adapters, lead normalization, verification, and deduplication.
- Website research, enrichment, and lead activity history.
- Lead qualification and composite scoring with supporting context.
- Persistent lead records, notes, tags, and import/export workflows.

### Business context and personalization

- Business profile, offer, and saved context for each workspace.
- AI-assisted research and outreach generation.
- Personalization architecture combining business context, offer details, prospect information, and lead-specific signals.
- Deeper per-lead personalization remains under active development.

### Workflows and automation

- Visual workflow definitions and configurable steps.
- Workflow execution records, logs, templates, and triggers.
- Lead-based execution and execution history.
- Advanced multi-lead targeting, execution reliability, and Autopilot coverage remain in development.

### Outreach and integrations

- Email delivery through configured SMTP and Gmail integrations.
- Email sequences, scheduled enrollment, tracking, bounce, and unsubscribe handling.
- WhatsApp and Telegram integration code with provider credentials and configuration.
- Google Calendar integration.
- LinkedIn and Instagram outreach are roadmap items; do not assume they are currently available.

### Pipeline and analytics

- Kanban-style pipeline and deal-stage management.
- Funnel, velocity, win/loss, and aging insights.
- Meeting scheduling and calendar integration.
- Conversion trends, lead scoring distributions, dashboards, and activity views.

### Platform foundation

- Authentication and account security flows.
- Organizations, teams, and role-based access control.
- Plans, entitlements, credits, billing, and payment-provider integrations.
- Notifications, real-time updates, feature flags, internationalization, and theming.

Availability of individual features depends on configuration, provider credentials, and completion of the remaining integration and production-hardening work.

## AI, research, and retrieval

The application contains an AI gateway and supporting services for research, lead analysis, scoring, outreach generation, reply intelligence, meeting assistance, and insights.

The repository also contains foundational retrieval-augmented generation (RAG) services for document ingestion and contextual retrieval. RAG capabilities and provider behavior are still subject to implementation and integration validation.

No fixed model, provider count, accuracy, or autonomous-performance claim is made here. Actual behavior depends on the configured providers, credentials, and enabled features.

## Architecture

AcquisitionOS is currently structured as a **Next.js modular monolith**: the web interface, API routes, and application services are maintained in one primary application.

```text
AcquisitionOS
│
├── Frontend       React · TypeScript · Tailwind CSS · shadcn/ui
├── API            Next.js App Router and route handlers
├── Auth           Credentials · OAuth · OTP · sessions · MFA · RBAC
├── Discovery      Prospect sourcing · normalization · verification
├── Intelligence   Enrichment · scoring · research · analytics
├── Workflows      Definitions · execution · logs · triggers
├── Automation     Autopilot models and scheduling capabilities
├── AI             Provider gateway · prompts · cost tracking · RAG
├── Integrations   Email · Google · WhatsApp · Telegram · payments
└── Data           Prisma ORM · SQLite development database
```

### Database and deployment status

- Local development currently uses SQLite through Prisma.
- A PostgreSQL production schema variant exists, but it does not yet cover the complete application schema.
- Production database compatibility and migration strategy must be completed and verified before production deployment.
- The backend is not represented as production-live in this repository documentation. A successful local build or a configured deployment file is not proof of a live production service.

## Technology stack

| Area | Technologies |
|---|---|
| Application | Next.js 16, React 19 |
| Language | TypeScript 5 |
| UI | Tailwind CSS 4, shadcn/ui, Radix UI, Framer Motion |
| State and data | TanStack Query, TanStack Table, Zustand, React Hook Form, Zod |
| ORM and database | Prisma ORM, SQLite for development |
| Authentication | NextAuth, jose, jsonwebtoken, bcryptjs |
| AI | AI provider gateway, prompt services, RAG foundations |
| Email and messaging | Nodemailer, Resend, Gmail OAuth, WhatsApp, Telegram |
| Payments | Stripe, Razorpay |
| Realtime | WebSocket, Server-Sent Events |
| Observability | OpenTelemetry and health endpoints |
| Testing | Vitest, Testing Library, MSW |
| Deployment tooling | Vercel configuration, Docker and Docker Compose |

The exact dependency versions are maintained in [package.json](package.json).

## Repository structure

```text
/
├── src/app/          # Application pages and API routes
├── src/components/   # Product UI and shared components
├── src/lib/          # Domain services, integrations, and infrastructure
├── prisma/           # Prisma schemas and migrations
├── scripts/          # Database safety, backups, and operational scripts
├── docs/             # Architecture, product, security, and runbook documentation
├── tests/            # Unit, integration, and compliance tests
├── public/           # Static assets
├── README.md
└── LICENSE
```

## Local development

### Prerequisites

- Node.js 20 or later.
- Bun (recommended) or npm.
- Git.

### Clone and install

```bash
git clone https://github.com/Hugs-4-Bugs/AQ-OS.git
cd AQ-OS
git switch develop
bun install
```

### Configure environment

Create a local `.env` file. The following is an illustrative, non-secret starting point; actual required variables depend on the features being run.

```env
DATABASE_URL="file:./db/custom.db"

# Configure only when using the corresponding features.
ZAI_API_KEY=
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
SMTP_HOST=
SMTP_PORT=
SMTP_USER=
SMTP_PASSWORD=

# Use independently generated secrets for local development.
AUTH_SECRET=
ENCRYPTION_KEY=
JWT_SECRET=
OAUTH_STATE_SECRET=
```

Never commit real credentials. Consult [docs/ENV-SECRETS-REFERENCE.md](docs/ENV-SECRETS-REFERENCE.md) and the configuration documentation under [docs/](docs/) for the current environment-variable inventory. Do not copy production secrets into local development.

### Generate the Prisma client and prepare the local database

```bash
bun run db:generate
bun run db:push
```

Database safety scripts are part of the repository workflow. Before running database commands, understand their target and confirm that the configured database is an isolated local development database. Never run reset, destructive migration, or bulk deletion commands against shared or production data.

### Run the application

```bash
bun run dev
```

The development server is configured for [http://localhost:3000](http://localhost:3000).

### Quality checks

```bash
bun run lint
bun test
bun run build
```

Run the relevant focused tests while developing, then run the complete required quality gates before proposing a merge. Record failures accurately; do not label a check as passing if it was skipped, blocked, or not executed.

## Security and data safety

Security-sensitive changes must preserve fail-closed behavior, least privilege, and explicit consent boundaries.

- Never commit API keys, passwords, tokens, private keys, or production environment files.
- Do not silently fall back to insecure production secrets or encryption keys.
- Preserve OAuth state integrity, expiry, flow binding, and durable replay protection.
- Treat database schema changes and migrations as compatibility-sensitive work.
- Back up and verify restore procedures before production data operations.
- Do not run destructive database operations as part of normal development or testing.
- Report security findings and unresolved risks before release.

See [SECURITY.md](SECURITY.md), the security documentation under [docs/security/](docs/security/), and the operational runbooks where applicable.

## Product status and roadmap

The repository contains substantial foundations for lead discovery, lead intelligence, outreach, workflows, pipeline management, analytics, authentication, billing, and integrations. Feature presence in source code does not by itself establish end-to-end readiness.

Current engineering priorities include:

1. Complete encryption-key remediation and validate production key configuration.
2. Confirm the production database provider and complete a compatible schema/migration strategy.
3. Stabilize the full test suite, TypeScript checks, and production build.
4. Establish CI quality gates and protected integration workflows.
5. Verify backup and restore procedures.
6. Complete integration, consent, rate-limiting, and operational hardening.
7. Validate complete end-to-end workflows before production release.

The issue tracker and project milestones are the source of truth for task-level status. This README is a high-level product and engineering overview.

## Ownership and license

AcquisitionOS is a product of **Paragonel Technologies Pvt. Ltd.**

This repository contains proprietary software. Use, copying, modification, and distribution are governed by the repository's [LICENSE](LICENSE). No rights are granted beyond those expressly provided by that license.

Copyright © 2026 **Paragonel Technologies Pvt. Ltd.** All rights reserved.

> Note: no production deployment is currently live; the PostgreSQL production schema variant covers a subset of the full model set (see Architecture).

---

## Status & Roadmap

### Current Product (implemented)
Lead discovery pipeline · lead intelligence & scoring · persistent lead database · pipeline & deal management · email outreach (SMTP/Gmail, sequences, tracking) · workflows engine with executions & logs · My Context / Business Profile / My Offer · authentication suite (password, Google, OTP, magic link) · organizations & RBAC · plans, entitlements, credits, billing (Stripe/Razorpay) · analytics & insights · notifications & realtime · RAG foundation · admin foundation · i18n & theming

### In Progress
Workflow step-execution reliability hardening · multi-lead selection and advanced workflow targeting · Autopilot completion (targeting breadth, dynamic workflow selection, schedule granularity) · per-lead personalization depth · admin operations expansion · full production database migration

### Planned
Additional outreach channels (LinkedIn, Instagram) · CRM sync (HubSpot, Salesforce) · A/B testing for outreach · advanced opportunity analysis

---

<div align="center">

**AI-native customer acquisition infrastructure for modern sales teams.**

</div>
