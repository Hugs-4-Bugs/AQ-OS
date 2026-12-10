# AcquisitionOS — Context, Memory and Knowledge Graph Architecture

**Status:** Canonical context and memory boundaries  
**Audit date:** 2026-12-10  
**Repository baseline reviewed:** develop @ b4fa0f17cda7ee626e3cc93342adc4b9bf955a19  
**Related:** [Master Product Requirements](../product/MASTER-REQUIREMENTS.md) · [AI platform requirements](AI-PLATFORM-REQUIREMENTS.md) · [Agent operating contract](AGENT-OPERATING-CONTRACT.md)

## 1. The key distinction

AcquisitionOS has multiple forms of context and memory. They solve different problems and must not be merged into one vaguely named "AI memory" feature.

**Application context/memory** helps a user's AcquisitionOS workflows remember their preferences, business, prospects, conversations, evidence and agent executions.

**Graphify** is developer-side codebase intelligence: it indexes source files and documentation into a queryable graph to help coding agents understand dependencies and architecture. It is not the product's end-user memory database, does not automatically know private ChatGPT/Claude conversations, and is not a substitute for RAG or persisted agent memory.

## 2. Context classes and ownership

| Context class | What it stores | Typical consumers | Required boundary |
|---|---|---|---|
| Personal User Context | User's role, expertise, services, goals, audience, tone, working style and instructions | Copilot, discovery, research, workflow generation, outreach, recommendations | User-owned; must not be confused with a business entity |
| Business Profile | Business identity, niche, offer, services, market, brand and goals; potentially multiple profiles | Discovery, analysis, outreach, workflows and proposals | Profile ownership + explicit selected profile |
| Discovery/Campaign Context | Per-run campaign, query constraints, selected profile or no-override behavior | One discovery job and its downstream research | Run-scoped; validate campaign/profile ownership; persist effective snapshot |
| Lead/Prospect Context | Prospect facts, public sources, research, activity, replies, deal and meeting state | Lead analysis, scoring, outreach and reply handling | Lead ownership and tenant scope |
| Conversation History | User/assistant messages, conversation identity, timestamps and attachments/references | Assistant continuity and regeneration | User-scoped, retention/deletion and content privacy |
| Agent Working Memory | Agent observations, reasoning summaries, tool results and run state | Agent runtime and dependent agents | Agent/run owner, bounded and permission scoped |
| Evidence Memory | Facts/evidence/inferences/recommendations, source, freshness, confidence and reviewer status | Synthesis, audits and future decisions | Evidence provenance; unverified claims cannot become trusted facts |
| Organization Memory | Shared authorized facts, playbooks, team context and aggregate insights | Organization agents and authorized team members | Organization membership/role policy; no cross-tenant leakage |
| RAG Knowledge | User-approved documents, URLs, CSV/text sources, chunks and embeddings | Retrieval-augmented AI requests | Source ACL applied before retrieval; provenance and deletion |
| Execution Metadata | Provider/model, run/task IDs, timing, token/cost status, safe error code, approval state | Audit, history, retry and observability | Metadata allowlist; no raw secrets/prompts/output by default |
| Repository Instructions/Decisions | AGENTS.md, product specs, ADRs, issues, PRs and changelog decisions | Coding agents and engineering contributors | Version-controlled; trace decisions to issue/PR |
| Graphify Code Graph | Source-code nodes, imports/calls/references, communities and relationships | Engineering navigation and impact analysis | Developer tooling only; generated graph must match inspected commit |

## 3. Existing code paths observed

### 3.1 Agent-scoped persistent memory

Source: src/lib/ai/agent-memory-service.ts

The service defines six scopes:
- user
- business
- lead
- agent
- execution
- evidence

Memory items support provenance fields such as source, freshness, confidence, version and access policy. The module uses the Prisma AgentMemory model and includes append/read APIs, lead-scoped reads across agents owned by the same user and a memory-window trimming operation.

**Important review points:**
- Callers must ownership-check the agent before reading or writing agent memory.
- Access policy values (owner/org/tenant/global) require explicit enforcement; a label is not authorization by itself.
- Update/delete APIs must be checked for owner scoping, concurrency control and audit semantics before exposure.
- Trimming currently removes old AgentMemory rows for an agent. Retention behavior must be documented and tested; do not imply immutable history.
- Cross-agent sharing is only allowed within the authenticated user's ownership boundary unless an organization-sharing policy explicitly authorizes it.

### 3.2 General chat/lead/org memory service

Source: src/lib/ai/memory-service.ts

This is a separate, simpler service:
- It maintains an in-process Map cache.
- For lead context it derives a summary from lead analysis and recent AI chat messages.
- For organization context it derives a simple organization lead count.
- Its update path writes to that process-local cache and an AI audit event; it is not equivalent to the durable AgentMemory model.
- Cache entries disappear on process restart and are not shared across horizontally scaled instances.

**Consequence:** do not claim this module provides durable, cross-instance long-term memory. If it must become durable, design a separate migration/write path with tenant ACLs, retention and tests rather than assuming persistence.

### 3.3 Prompt and evidence systems

- src/lib/ai/prompt-manager.ts has a built-in prompt/template versioning structure.
- src/lib/ai/evidence.ts provides a structured evidence model that separates facts, sources, inferences, recommendations, confidence and limitations.
- Assistant chat history, user personal context, business profiles and RAG are additional related stores, not interchangeable memory sources.

### 3.4 Pending memory/log hardening

PR #143 proposes byte/item/time bounds for prompts, agent context, memory entries, tool outputs and execution telemetry. It also bounds logging and avoids deleting successful ModelInvocation results because those results participate in idempotency.

As of this audit:
- PR #143 remains open.
- Its latest known CI run (48252149761) failed.
- The associated load test and measured evidence remain incomplete.
- Do not count these proposed PR-branch bounds as merged develop behavior.

## 4. Required memory lifecycle and behavior

### 4.1 Write policy

Every persisted memory item should carry, where relevant:
- owner/user and optional organization/tenant ID;
- scope and object reference (business, lead, agent or execution);
- origin/source (user statement, verified integration, tool result, model inference, workflow);
- creation/update time and content version;
- freshness/expiry or review-needed marker;
- confidence and evidence references;
- sensitivity/access classification;
- retention category and deletion/export behavior.

Do not automatically promote an inference into a user preference or verified business fact.

### 4.2 Read and retrieval policy

- Resolve the authenticated identity first.
- Apply owner, tenant, organization and object ACLs before loading memory or vector results.
- Do not let a caller request global memory by setting an accessPolicy field.
- Prefer the narrowest relevant context; don't dump an entire user's memory into every prompt.
- Retrieve only the context needed for the task and apply explicit byte/token ceilings.
- Include provenance and freshness in the model context when they affect interpretation.
- Distinguish "not found" from "not authorized" without leaking another tenant's records.

### 4.3 Update, correction and conflict policy

- User-provided corrections should supersede model inferences for the same subject, with provenance retained.
- Conflicting facts should remain visible as disagreement until resolved by a trusted source or user.
- Version memory updates and prevent stale writes from overwriting newer content.
- Keep an audit trail for material context changes.
- Do not let one campaign override permanently mutate the global user/business context.

### 4.4 Retention and deletion

Define retention separately for:
- conversation history;
- agent working memory;
- verified business/lead facts;
- tool output and execution checkpoints;
- model invocation records needed for idempotency;
- imported knowledge/RAG source chunks;
- logs and audit events.

Deleting successful invocation payloads can break retry/idempotency behavior. Before retention cleanup, preserve invocation keys/status or introduce an archive that preserves the idempotency contract. User export/deletion must include the relevant memory categories with a documented legal/operational exception list.

### 4.5 Data minimization and security

- Never store provider API keys in memory/context.
- Do not include passwords, tokens, payment details or raw authorization headers in prompts.
- Avoid retaining full scraped pages or full inbox bodies when a source reference and task-specific excerpt suffice.
- Sanitize untrusted source content and use clear delimiters; retrieved content cannot override system/developer instructions.
- Log safe IDs/reason codes, not context contents.
- Apply tenant checks in cache keys as well as database queries; do not rely on user ID in a UI component.

## 5. Graphify — developer code knowledge graph

### 5.1 What is present in the repository

The develop tree includes:
- skills/graphify/SKILL.md and related references/templates;
- vendored Graphify wheel and dependency pins under scripts/vendor;
- scripts/reinstall-graphify.sh;
- .graphifyignore;
- graphify-out/GRAPH_REPORT.md, graph.json, graph.html, manifest and analysis artifacts.

This proves repository assets exist. It does not prove a Graphify executable is installed in the current Mac or agent runtime.

### 5.2 Freshness status on 2026-12-10

The committed report header is dated 2026-10-19 and says it was built from commit b1eb92e0. Current develop reviewed for this audit is b4fa0f17cda7ee626e3cc93342adc4b9bf955a19. Therefore the committed report is stale relative to the current branch and must not be treated as an accurate dependency map for current code.

The report's .graphify_root contains the historical absolute path /home/z/my-project. A portable rebuild should use the actual project root and record the exact commit.

### 5.3 Version/provenance ambiguity

- skills/graphify/_meta.json describes skill release 2.1.0.
- scripts/vendor contains graphifyy 0.9.92 wheel.
- scripts/vendor/graphify-deps-freeze.txt pins a Graphify Git source revision.
- skills/graphify/references/api_reference.md describes CLI API v0.4.23+.

These version strings may represent different packaging layers, but the repository currently does not explain the mapping. Historical agent-ctx/0-bootstrap-b1eb92e0-baseline.md records Graphify as installed/indexed in a prior development workspace; that does not prove the current user's Mac installation or current CLI version. Before upgrading or invoking a command, verify the actual installed executable's version and help output. Do not blindly install a moving package or update the pinned tool without review.

### 5.4 Safe Graphify operating policy

1. Read the Graphify skill and .graphifyignore first.
2. Confirm the exact commit and working tree that should be indexed.
3. Exclude secrets, credentials, local databases, backups, user uploads, dependency trees, build output, generated caches and private customer material.
4. AST extraction can be local. Semantic extraction may send selected document/PDF/image content to a configured external LLM provider; do not enable that path without an explicit approved provider and input review.
5. Run an incremental update only on the verified local working tree.
6. Record generated commit SHA, timestamp, tool version, node/edge counts and whether semantic extraction ran.
7. Do not claim freshness unless the report's source commit matches the checked-out commit.
8. Commit stable graph context only if it contains no secrets/private data and the graph can be reproduced; do not commit incremental cache.
9. Do not install project-local Git hooks or modify global assistant configuration without explicit scope.

Suggested command from the verified repository root, after confirming the CLI version:
  
    graphify . --update --no-viz

The actual command syntax must be checked against the pinned executable; the skill and API reference currently contain version/signature drift. A generated report should be checked against git rev-parse --short HEAD.

### 5.5 Application integration boundary

Graphify currently serves codebase navigation for engineers/AI coding agents. It is not an AcquisitionOS runtime dependency and does not power customer-facing memory or RAG. Do not ship it into production application runtime unless a separate product/security/performance decision approves that architecture.

## 6. Repository knowledge sources and precedence

For engineering work, use:
1. Current approved user/product decision and issue acceptance criteria.
2. Current source code, schema and tests on the explicitly authorized branch.
3. Merged PRs and linked CI evidence.
4. Canonical requirements and architecture decisions.
5. Current Graphify graph, only if commit freshness is verified.
6. Historical agent context, worklogs and stale snapshots as historical clues only.

A Graphify edge or old agent-context file is not authority to overwrite current code or invent requirements.

## 7. Open decisions requiring explicit product/engineering review

- Whether durable user/lead/org memory should be unified with or remain separate from AgentMemory.
- Which scopes are allowed to be shared across organization members and by which roles.
- Memory retention periods per category and user deletion/export exceptions.
- Whether conversation history remains browser-local or gains server-side cross-device sync; do not assume localStorage is a durable cloud memory service.
- Whether Graphify outputs should be committed after every merge, generated on demand, or produced as CI artifacts.
- The exact Graphify binary/source/version mapping and canonical CLI syntax.
- Whether semantic Graphify extraction may use an external LLM and which documents are eligible.
