# AcquisitionOS — Master Documentation Index

**Branch:** `develop`
**Audit baseline SHA:** b4fa0f17cda7ee626e3cc93342adc4b9bf955a19 (selected product/AI files reviewed; not a full repository or local-workspace verification)
**Last Updated:** 2026-12-10 (post-PR #147 merge)
**Status:** CANONICAL PRODUCT + AI REQUIREMENTS CONSOLIDATION — IN PROGRESS

---

## Document Status Legend

| Label | Meaning |
|---|---|
| ✅ VERIFIED | Checked against current `develop` source code |
| ⚠️ UNVERIFIED | Claims not yet tested against running application |
| 🔶 PLANNED | Describes intended architecture, not yet implemented |
| 📜 HISTORICAL | Superseded — retained for reference only |
| ❌ STALE | Contains outdated information — needs update |

---

## 1. Core Documents (This Audit)

| Document | Path | Status |
|---|---|---|
| Master Documentation Index | `docs/MASTER-DOCUMENTATION-INDEX.md` | ✅ VERIFIED (this file) |
| Critical Issue Register | `docs/CRITICAL-ISSUE-REGISTER.md` | ✅ VERIFIED |
| Production Readiness Checklist | `docs/PRODUCTION-READINESS-CHECKLIST.md` | ✅ VERIFIED |
| Vercel Preview Deployment Runbook | `docs/VERCEL-PREVIEW-RUNBOOK.md` | ✅ VERIFIED |

## 2. Architecture & Codebase

| Document | Path | Status |
|---|---|---|
| System Architecture | `docs/02-architecture/SYSTEM-ARCHITECTURE.md` | ⚠️ UNVERIFIED |
| Database Schema | `docs/02-architecture/DATABASE-SCHEMA.md` | ⚠️ UNVERIFIED |
| File Structure | `docs/02-architecture/FILE-STRUCTURE.md` | ⚠️ UNVERIFIED |
| Architecture Diagram | `docs/02-architecture/ARCHITECTURE-DIAGRAM.md` | ⚠️ UNVERIFIED |
| Codebase Map | `docs/CODEBASE-MAP.md` | ⚠️ UNVERIFIED |
| Architecture Decision Records | `docs/technical/ARCHITECTURE-DECISION-RECORDS.md` | ⚠️ UNVERIFIED |
| Data Flow Diagrams | `docs/technical/DATA-FLOW-DIAGRAMS.md` | ⚠️ UNVERIFIED |
| LOCAL_ARCHITECTURE.md | `LOCAL_ARCHITECTURE.md` | 📜 HISTORICAL |

## 3. Authentication & Security

| Document | Path | Status |
|---|---|---|
| Authentication | `docs/05-features/AUTHENTICATION.md` | ⚠️ UNVERIFIED |
| Security Audit | `docs/security-audit.md` | ⚠️ UNVERIFIED |
| Threat Model | `docs/security/THREAT-MODEL.md` | ⚠️ UNVERIFIED |
| OWASP Compliance | `docs/security/OWASP-COMPLIANCE.md` | ⚠️ UNVERIFIED |
| Secrets Management | `docs/security/SECRETS-MANAGEMENT.md` | ⚠️ UNVERIFIED |
| Security Policy | `docs/security/SECURITY-POLICY.md` | ⚠️ UNVERIFIED |
| FINAL-SECURITY-HARDENING-REPORT.md | `FINAL-SECURITY-HARDENING-REPORT.md` | 📜 HISTORICAL |
| SECURITY.md | `SECURITY.md` | ⚠️ UNVERIFIED |

## 4. Deployment & Infrastructure

| Document | Path | Status |
|---|---|---|
| Vercel Preview Runbook | `docs/VERCEL-PREVIEW-RUNBOOK.md` | ✅ VERIFIED (this audit) |
| Vercel Deployment | `docs/03-setup-and-deployment/DEPLOYMENT-VERCEL.md` | ⚠️ UNVERIFIED |
| Railway Deployment | `docs/03-setup-and-deployment/DEPLOYMENT-RAILWAY.md` | ⚠️ UNVERIFIED |
| GLM Deployment | `docs/03-setup-and-deployment/DEPLOYMENT-GLM.md` | 📜 HISTORICAL |
| Deployment Runbook | `docs/DEPLOYMENT-RUNBOOK.md` | ⚠️ UNVERIFIED |
| Local Setup | `docs/03-setup-and-deployment/LOCAL-SETUP.md` | ⚠️ UNVERIFIED |
| DEPLOYMENT.md | `DEPLOYMENT.md` | ⚠️ UNVERIFIED |

## 5. Environment & Secrets

| Document | Path | Status |
|---|---|---|
| All Secrets | `docs/04-secrets-and-configuration/ALL-SECRETS.md` | ⚠️ UNVERIFIED |
| ENV-SECRETS-REFERENCE | `docs/ENV-SECRETS-REFERENCE.md` | ⚠️ UNVERIFIED |
| Environment Variables | `ENVIRONMENT-VARIABLES.md` | ⚠️ UNVERIFIED |
| Gmail SMTP Setup | `docs/04-secrets-and-configuration/GMAIL-SMTP-SETUP.md` | ⚠️ UNVERIFIED |
| Google Cloud Setup | `docs/04-secrets-and-configuration/GOOGLE-CLOUD-SETUP.md` | ⚠️ UNVERIFIED |

## 6. Operations & Recovery

| Document | Path | Status |
|---|---|---|
| Incident Runbook | `docs/INCIDENT-RUNBOOK.md` | ⚠️ UNVERIFIED |
| Incident Response | `docs/INCIDENT_RESPONSE.md` | ⚠️ UNVERIFIED |
| Disaster Recovery | `docs/DISASTER_RECOVERY.md` | ⚠️ UNVERIFIED |
| Monitoring Guide | `docs/MONITORING_GUIDE.md` | ⚠️ UNVERIFIED |
| Database DR Runbook | `DATABASE-DR-RUNBOOK.md` | ⚠️ UNVERIFIED |
| Database Recovery | `DATABASE-RECOVERY-AND-SAFETY.md` | ⚠️ UNVERIFIED |

## 7. Testing & QA

| Document | Path | Status |
|---|---|---|
| Production Readiness Checklist | `docs/PRODUCTION-READINESS-CHECKLIST.md` | ✅ VERIFIED (this audit) |
| Critical Issue Register | `docs/CRITICAL-ISSUE-REGISTER.md` | ✅ VERIFIED (this audit) |
| Load Report | `docs/LOAD_REPORT.md` | ⚠️ UNVERIFIED |
| Performance Benchmarks | `docs/technical/PERFORMANCE-BENCHMARKS.md` | ⚠️ UNVERIFIED |

## 8. Product & Business

| Document | Path | Status |
|---|---|---|
| Product Overview | `docs/01-overview/PRODUCT-OVERVIEW.md` | ⚠️ UNVERIFIED |
| Feature List | `docs/01-overview/FEATURE-LIST.md` | ⚠️ UNVERIFIED |
| Product Vision | `docs/product/PRODUCT-VISION.md` | ⚠️ UNVERIFIED |
| Pricing Strategy | `docs/product/PRICING-STRATEGY.md` | ⚠️ UNVERIFIED |
| Go/No-Go | `docs/GO_NO_GO.md` | ⚠️ UNVERIFIED |
| Go Live | `docs/GO_LIVE.md` | ⚠️ UNVERIFIED |

## 9. Duplicate/Conflicting Documents Identified

| Conflict | Files | Resolution |
|---|---|---|
| Launch checklist duplicated | `docs/LAUNCH-CHECKLIST.md`, `docs/LAUNCH_CHECKLIST.md`, `docs/10-kt-knowledge-transfer/LAUNCH-CHECKLIST.md` | Retain all; mark duplicates as HISTORICAL |
| Database schema docs duplicated | `docs/02-architecture/DATABASE-SCHEMA.md`, `docs/technical/DATABASE-SCHEMA.md` | Retain both; mark older as HISTORICAL |
| Incident response duplicated | `docs/INCIDENT-RUNBOOK.md`, `docs/INCIDENT_RESPONSE.md`, `docs/security/INCIDENT-RESPONSE-PLAN.md` | Retain all; consolidate in future |
| Penetration testing duplicated | `docs/security/PENETRATION-TESTING-REPORT.md`, `docs/security/PENTEST-REPORT.md` | Retain both; mark older as HISTORICAL |
| README duplicated | `README.md`, `README 2.md` | `README 2.md` is HISTORICAL |
| Deployment docs scattered | Root-level `DEPLOYMENT.md`, `LOCAL-TO-PRODUCTION-DEPLOYMENT.md`, `docs/03-setup-and-deployment/`, `docs/DEPLOYMENT-RUNBOOK.md` | Retain all; consolidate in future |

## 10. Knowledge Graph Artifacts

| Artifact | Path | Status |
|---|---|---|
| Graphify report | `graphify-out/GRAPH_REPORT.md` | ❌ STALE — generated 2026-10-19 from b1eb92e0; audited develop baseline is b4fa0f17cda7ee626e3cc93342adc4b9bf955a19 |
| Graph JSON | `graphify-out/graph.json` | ⚠️ UNVERIFIED |
| Graph HTML | `graphify-out/graph.html` | ⚠️ UNVERIFIED |
| Agent context files | `agent-ctx/` (10+ files) | 📜 HISTORICAL — session-specific |
| ACQUISITIONOS_CONTROL_CENTER | `ACQUISITIONOS_CONTROL_CENTER/` | 📜 HISTORICAL |
| Worklog | `worklog.md` (445KB) | 📜 HISTORICAL — development log |

**Graphify assets exist but the committed graph is stale.** The report identifies source commit b1eb92e0 (2026-10-19), not the audited develop baseline. Rebuild in the verified local workspace and verify the report SHA before using it for code navigation. See docs/ai/CONTEXT-MEMORY-KNOWLEDGE-GRAPH.md.

---

## Previously documented system summary (from 2026-11-06; NOT re-verified in the 2026-12-10 audit)

| Property | Value |
|---|---|
| Framework | Next.js 16.1.3 (App Router) |
| Runtime | Node.js v24+ |
| Database | SQLite (Prisma 6.19.2, `provider = "sqlite"`) |
| Auth | JWT (15-min access, 30-day refresh) + TOTP MFA + Google OAuth |
| Admin Security | `super_admin` role, mandatory MFA, 10-min inactivity timeout |
| Deployment | Vercel (configured), Railway/Docker/K8s (configs exist) |
| Build | `prisma generate && next build --webpack` |
| Output | `standalone` |
| Region | `sin1` (Singapore) |
| Total tracked files | 5,189 |
| Total docs/ files | 230+ |

## 11. Canonical Product and AI Requirements (added 2026-12-10)

| Document | Path | Status |
|---|---|---|
| Master Product Requirements | docs/product/MASTER-REQUIREMENTS.md | Canonical intent baseline; implementation status is in traceability |
| AI Platform Requirements | docs/ai/AI-PLATFORM-REQUIREMENTS.md | Canonical AI architecture and verification requirements |
| Context, Memory and Knowledge Graph | docs/ai/CONTEXT-MEMORY-KNOWLEDGE-GRAPH.md | Defines application memory vs Graphify boundaries and known gaps |
| AI Agent Operating Contract | docs/ai/AGENT-OPERATING-CONTRACT.md | Mandatory companion to AGENTS.md |
| Requirements Traceability | docs/product/REQUIREMENTS-TRACEABILITY.md | Initial map to sources, tests, issues and PRs |

## 12. Audit limitations and live blockers (2026-12-10)

- This audit inspected selected GitHub source/docs and metadata on develop. It did not inspect the user's local Mac working tree, database or local Graphify executable.
- PR #140 merged into develop at 684339e3; live provider/graph/browser verification remains pending.
- PR #143's original branch was closed as superseded; its observability work was merged through PR #146 at 96719caff4659074d84fd5eaa6feb7a7313c2b35.
- PR #145 merged into develop at 017e7d45; canonical product/AI requirements are present.
- PR #147 merged at 686db330; post-merge status, requirements traceability and GitHub audit manifest were refreshed. Exact-head CI run 48472136962 passed; local workspace parity remains unverified.
- Graphify report remains stale; freshness check now rejects dirty worktrees.
- GitHub Discussions are disabled for this repository; use issue and PR conversation comments.
- The October 4 root current-state and manifest content is retained as historical workspace evidence. A GitHub-only audit addendum must not be interpreted as local workspace parity.
