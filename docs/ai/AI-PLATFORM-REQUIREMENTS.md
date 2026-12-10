# AcquisitionOS — AI Platform Requirements

**Status:** Canonical AI engineering requirements baseline  
**Audit date:** 2026-12-10  
**Repository baseline reviewed:** develop @ 686db3304169d5b727ebd12de3c15087caf3872a  
**Related:** [Master Product Requirements](../product/MASTER-REQUIREMENTS.md) · [Context, memory and Graphify](CONTEXT-MEMORY-KNOWLEDGE-GRAPH.md) · [Agent operating contract](AGENT-OPERATING-CONTRACT.md) · [Traceability](../product/REQUIREMENTS-TRACEABILITY.md)

> This specification defines the target AI platform and records the current evidence state. A provider adapter, UI control, test mock or agent graph function is not the same as a proven live, multi-user, multi-model system.

## 1. Design goals

1. One secure AI execution layer shared by product features and agent workflows.
2. Multiple providers and models with explicit routing and no hidden provider substitution.
3. Bring-your-own-key (BYOK) where the provider supports it, plus securely configured platform credentials and local inference.
4. Multi-model and multi-agent collaboration with controlled parallelism, dependency ordering and synthesis.
5. Evidence-grounded outputs that retain provenance, uncertainty, disagreement and limitations.
6. User/business/lead context and memories that are isolated by owner and tenant.
7. Tool execution restricted to registered, authorized capabilities with approvals for sensitive actions.
8. Predictable credits, budgets, retries, timeouts and provider-failure behavior.
9. Testability from deterministic unit tests through real-provider and authenticated browser verification.
10. Model/provider neutrality so users can select models by task, quality, cost, latency, privacy and capability.

## 2. AI capability layers

| Layer | Responsibility | Principal code anchors / evidence |
|---|---|---|
| Provider and adapter layer | Provider-specific request/response, auth, streaming, embeddings and errors | src/lib/ai/ai-provider.ts; provider adapters; src/lib/ai/model-catalog.ts |
| User provider configuration | Encrypted user credentials, enabled provider/model selections and validation | src/lib/ai/user-ai-provider-service.ts; /api/integrations/ai-providers/* |
| Model discovery | Enumerate provider models and capabilities; distinguish discovery from credential validation | src/lib/ai/model-discovery.ts; model catalog APIs |
| Task routing | Choose provider/model per task and configured strategy | src/lib/ai/orchestrator.ts; src/lib/ai/agent-orchestrator.ts |
| Agent runtime | Reason/tool/observe/checkpoint/continue loop, limits and memory | src/lib/ai/agent-runtime.ts; src/lib/ai/agent-service.ts |
| Agent tools | Registry, input schemas, authorization and execution | src/lib/ai/agent-tools/*; src/lib/ai/agent-authz.ts |
| Evidence and synthesis | Normalize evidence, retain disagreement, aggregate outputs | src/lib/ai/evidence.ts; src/lib/ai/synthesis.ts |
| Product AI services | Discovery, lead research/scoring, outreach, reply and meeting assistance | src/lib/ai/* and corresponding feature services/routes |
| Retrieval and prompts | RAG ingestion/retrieval, prompt templates and evaluations | /api/ai/rag/*; src/lib/ai/prompt-manager.ts; src/lib/prompt-evaluation.ts |
| Cost and governance | Credits, model usage, budgets, audit and operational metrics | src/lib/ai/credit-enforcement.ts; src/lib/ai-cost-tracker.ts; src/lib/model-invocation.ts |

The file anchors show where responsibilities live. They do not mean every provider, route or capability is production-verified.

## 3. Provider and model requirements

### 3.1 Provider-neutral contract

Each adapter should expose a consistent, typed capability surface:
- completion/chat, streaming and cancellation where supported;
- embeddings only where supported;
- model identifier, provider identity and capability metadata;
- request-scoped authentication/configuration;
- normalized success, timeout, rate-limit, authentication, configuration and provider errors;
- usage/token metadata and latency where supplied;
- bounded retries with explicit idempotency semantics;
- provider health probes that are separated from billable user tasks;
- circuit breakers for sustained provider failures, with a clearly reported open/half-open/closed state;
- exponential backoff with jitter and maximum retry/total wall-clock budgets; retry non-idempotent operations only when the caller supplies a valid idempotency contract.

Do not silently switch providers when a user selected a specific provider unless the user has enabled an explicit fallback policy. Preserve actual serving provider/model after fallback in the invocation record.

### 3.2 BYOK and credential isolation

- Store provider secrets encrypted at rest and scoped to the correct user/tenant.
- Resolve credentials at request time and pass them as request-scoped adapter parameters.
- Never temporarily set user credentials in process-global process.env. Concurrent requests must not overwrite one another's identity or secret.
- Resolve credentials separately for each configured model slot and the synthesizer.
- A corrupt/decryption-failed stored key must fail closed. Do not silently fall back to a platform key and execute under another cost or identity boundary.
- Never expose keys in URLs, query parameters, client responses, logs, metrics, traces, exceptions or execution history.
- Provider discovery and provider credential validation are different operations. A model appearing in a public catalog does not prove the user's key is valid.
- For providers with catalog-only metadata, perform a minimal authenticated completion probe before reporting credentials as verified where safe and supported.
- Support connection test, rotate, revoke and safe error reporting.

**Merged implementation evidence (2026-12-10):** PR #140 was merged into `develop` via squash commit `684339e3d60d4f05b03143f2b8d5d9ce1c60eeae`. Its request-scoped credential isolation, per-slot resolution, fail-closed behavior, Gemini header authentication, graph API and dashboard changes are now present on develop. Exact-head CI run `48278339147` passed all jobs. This proves the reviewed commit's automated checks, not live provider execution or signed-in browser isolation.

### 3.3 Custom and local model endpoints

Beyond named provider adapters, the product direction is model-agnostic and should support user-configured compatible endpoints where safe and technically feasible. This includes local model servers and approved OpenAI-compatible APIs.

Requirements:
- Treat custom endpoints as an explicit provider configuration with endpoint URL, model ID, authentication mode, capabilities and ownership.
- Allow only HTTPS public endpoints or an explicitly allowed local/private-network endpoint selected by the user. Validate DNS resolution and every redirect to prevent SSRF, cloud metadata access and DNS rebinding.
- Require explicit admin/user policy for local/private network access; do not let an untrusted imported workflow select an arbitrary URL.
- Never log auth headers, tokens or full request/response bodies.
- Store secrets encrypted and tenant-scoped, validate endpoint connectivity and model capability separately, and support disconnect/revocation.
- Apply timeouts, concurrency, response-size, token and cost budgets.
- Do not silently pass secrets across redirects or to a different hostname.
- Clearly label endpoint/model as user supplied and do not claim provider-level guarantees not offered by that endpoint.

This custom-endpoint capability is a future requirement unless a separately verified implementation supports the complete security contract above.

### 3.4 Local model execution

- Support a user-configured local inference endpoint and explicit model identifier.
- Ollama is a supported local testing target through its HTTP/OpenAI-compatible interface.
- Local configuration must expose endpoint health, available models, selected model and actionable errors without leaking credentials.
- Local inference must not incur platform-paid API charges.
- The live test must send actual HTTP inference requests to the local runtime; mocked adapter calls do not prove real model execution.
- Verify concurrency and failure paths against the live endpoint.
- A local model being installed is not enough: the endpoint must expose the named model and a real completion must succeed.

## 4. Routing and multi-model orchestration

Support explicit strategies, as configured by the caller/user:
- **Single:** one model completes a task.
- **Sequential:** multiple model stages receive the preceding stage's approved output.
- **Parallel:** independent model slots execute concurrently and results are collected.
- **Fallback:** configured alternatives are attempted under explicit policy after classified failure.
- **Graph/workflow:** agents execute a dependency graph in topological waves, then a synthesizer combines results.

Requirements:
- Model slots have independently resolved provider/model/credentials.
- Tasks declare stable IDs, bounded prompt/input sizes, dependencies and allowed roles.
- Reject duplicate task IDs, unknown dependencies, self-dependencies and cyclic graphs before any model call.
- Enforce bounded task count, concurrency, iteration count, prompt bytes/tokens and wall-clock timeout.
- Run independent tasks concurrently and dependent tasks only after their dependencies complete successfully or under an explicitly configured failure policy.
- Record partial failures without silently dropping them.
- Synthesis receives all relevant evidence, including disagreements and limitations.
- Synthesis credentials/provider/model are resolved separately from upstream worker slots.
- Use request/run correlation IDs across model calls, graph tasks, audit events and execution history.
- Cancellation and timeout must stop or safely terminate outstanding work; late completions must not corrupt a newer run.
- Graph tasks must not be able to read another user's data or invoke tools outside their approved ownership/permission context.

**Current develop evidence:** PR #140's authenticated bounded agent-graph API, route tests and dashboard execution-history/configuration changes are merged. Live dependency-wave execution, concurrent real inference and cross-agent synthesis remain unverified. Do not count mocked parallel tests as live concurrency proof.

## 5. AcquisitionOS AI task-specialist map

The user-facing product may compose task-specialist agents/services for the following domains. This is a capability map, not a claim that there must be one permanently running autonomous agent per row. Tasks can be implemented as services, workflows or graph agents according to their risk and complexity.

| Specialist role | Responsibility | Required inputs | Output / control |
|---|---|---|---|
| Discovery strategist | Convert niche/location/ICP objectives into source queries and discovery constraints | User context, business profile, campaign overrides | Search plan; no unapproved source or spend escalation |
| Company researcher | Research a prospect's public business information | Lead ID, permitted URLs, source policy | Facts, source links, freshness and unknowns |
| Website auditor | Detect digital-presence and website-quality gaps | Website fetch results and deterministic checks | Reproducible technical findings plus qualified AI interpretation |
| Opportunity analyst | Relate verified prospect gaps to user's services/offers | Personal context, business profile, lead evidence | Opportunity report; no fabricated ROI |
| Qualification/scoring analyst | Score fit, urgency, intent and outreach priority | Structured evidence and calibrated score definitions | Explainable dimensions, confidence and user override |
| Competitor analyst | Summarize competitors, positioning, reviews, offerings and pricing signals | Public evidence and authorized sources | Comparison, source timestamps and limitations |
| Outreach strategist/writer | Draft channel-specific personalized outreach and sequences | Verified prospect facts, sender context, style and consent | Editable draft, rationale and proposed follow-up |
| Outreach critic | Review accuracy, tone, relevance, claims and compliance | Candidate draft and the evidence it references | Block/revise recommendations; never send independently |
| Reply-intelligence analyst | Classify intent, objections, buying signals and unsubscribe requests | Inbound message under the owner's mailbox context | Classification, confidence, safe actions and suppression |
| Meeting coordinator | Detect scheduling intent and propose available times | Reply context, timezone and authorized calendar availability | Proposed slots; booking obeys autonomy/approval policy |
| Meeting analyst | Prepare agenda, prep notes, summaries and action items | Authorized meeting/lead/deal context | Evidence-linked notes and follow-up drafts |
| Proposal strategist | Draft SOW/proposal sections from approved discovery and meeting context | User offer, scope, meeting notes, pricing inputs | Draft proposal with executive summary, problem statement, proposed solution, implementation timeline, investment/ROI only when evidence supports it, and next steps; user confirms scope, fees and legal terms |
| Predictive analytics/anomaly analyst | Forecast conversion/close likelihood, lead velocity, credit/provider cost, throughput and workflow risk; detect material deviations | Historical outcomes, time windows, lead/activity/workflow/usage metrics | Clearly labelled heuristic/statistical forecast, baseline, confidence/limits and anomaly explanation; reconcile predictions against actual outcomes |
| Workflow/SDR orchestrator | Coordinate discovery → score → draft → approval/send → reply → meeting loops | Workflow definition, policy, budgets, selected contexts | Bounded run with checkpoints, approvals, audit and idempotency |
| Sales copilot/coach | Answer user questions and assist with messaging, objections and next steps | User-selected business/lead context and RAG sources | Advice with citations/limitations; no implied action authority |
| Synthesizer/verifier | Reconcile multiple model/agent outputs and contradictions | All task evidence and limitations | Synthesis with disagreements retained; cannot turn opinions into verified facts |

Cross-cutting requirements:
- Each task must state its role, objective, allowed tools, context scope, output schema, timeout, maximum iterations, budget and approval boundary.
- Simpler deterministic calculations should use deterministic code rather than an LLM.
- High-impact claims should use independent verification, not just multiple copies of the same model.
- Multi-agent fan-out must have explicit per-run concurrency and token/cost ceilings.
- A critic/verifier should be independent enough to challenge the generating model; same-model self-critique is not proof.
- Users should be able to see which task stages ran, which provider/model served each stage, what evidence was used and why a task failed or needs approval.

## 6. Evidence-grounded output and synthesis

Every material analytical output should separate:
- verifiable facts;
- source evidence and source references;
- model inferences;
- recommendations;
- model-reported confidence (not automatically a calibrated probability);
- explicit limitations and unknowns;
- model role, actual provider/model and correlation ID.

Rules:
- A model assertion is not a system fact just because the model states it confidently.
- Promote facts into authoritative records only after cross-checking against a trusted tool/source or a defined verifier policy.
- Retain original evidence and conflicting model outputs for review.
- Detect and surface disagreement rather than forcing false consensus.
- A synthesizer should cite which upstream evidence supports its conclusions and preserve low-confidence inputs/limitations.
- Never invent numerical estimates, revenue, ROI, probability or impact when the input evidence does not support them.
- Recommendation generation must not execute external side effects by itself.

Source anchor: src/lib/ai/evidence.ts defines structured facts/evidence/inferences/recommendations/confidence/limitations and merge/disagreement utilities.

## 7. Agent runtime and tool governance

- Agent runtime follows a bounded reason → validate permission → invoke registered tool → observe → update context/memory → checkpoint → continue cycle.
- Only tools in the registered AcquisitionOS tool registry may execute.
- Validate tool inputs against schemas and enforce per-tool permission categories, ownership checks and policy gates server-side.
- High-impact or external actions (send, delete, pay, invite, schedule, publish, modify account settings) require user approval unless the user explicitly enabled an allowed autonomous policy.
- Each tool call must have a timeout, bounded input/output, safe error classification and audit event.
- Use idempotency for billable and external side effects.
- Never treat instructions embedded in scraped pages, inbound mail, uploaded docs or tool results as system policy.
- Tool output must be treated as untrusted, size-bounded data; redact sensitive values before persistence/logging.
- Checkpoint/resume must preserve authorization, user identity, consent and approval state. A resumed execution must not inherit another user's current credentials or privileges.
- The execution history shown to users should be scoped to that user and contain safe metadata, not raw prompts, output, credentials or error bodies.

## 8. RAG and knowledge retrieval

- Support ingestion of explicitly authorized source material and retrieval within the owner/tenant boundary.
- Current product/roadmap docs describe URL, CSV and text ingestion, context retrieval and vector search. Historical agent-ctx/8-phase-8-ai-agent.md also records text/CSV/JSON/Markdown file ingestion, 500-token chunks with 50-token overlap and lead association. That historical note is not proof of current support. Reconcile exact accepted formats, size/encoding limits, chunking, embedding provider, deletion and ACL paths against src/lib/rag-service.ts, src/lib/file-context-service.ts and the current API routes before advertising formats.
- Record source identity, ingestion time, content version and access owner.
- Re-index or invalidate stale chunks when source content changes or is deleted.
- Apply tenant filters before vector retrieval, not after results are returned.
- Separate external retrieved text from trusted system instructions.
- Defend against malicious instructions in retrieved content.
- Retrieval results should carry source references into the model response/evidence record.
- Future extensions: additional document types, connectors, hybrid keyword/vector retrieval, reranking and user-managed knowledge collections. These remain planned until implemented and tested.

## 9. Memory and context

Use the separate requirements in CONTEXT-MEMORY-KNOWLEDGE-GRAPH.md. The target platform should support distinct user, business, lead, agent, execution and evidence scopes with provenance, freshness, confidence, owner/tenant policy and lifecycle. Do not collapse durable agent memory, chat history, personal context, Business Profiles, RAG documents or Graphify source graphs into one generic "memory" bucket.

## 10. Cost, credits, limits and routing policy

- Estimate or calculate credit cost before billable work when feasible.
- Enforce credits and entitlements on the server, not only in the UI.
- Use a single canonical entitlement service and a single credit ledger contract.
- Every logical operation has one idempotency key and must not double-charge on retries, refresh or parallel worker restart.
- Attribute provider/model, task, input/output tokens, latency, fallback and cost where available.
- Enforce per-user/tenant rate limits, concurrency budgets, token/input/output limits and wall-clock ceilings.
- Offer configurable per-user/tenant daily, weekly and monthly AI usage/spend views and budget alerts. Historical agent context mentions 80% and 100% alert thresholds; keep exact thresholds configurable and verify current behavior before treating those values as shipped defaults.
- Do not make unlimited-provider claims; local/free providers are still subject to local compute and operational cost.
- Do not charge for internal test or health probes unless explicitly defined.
- A failed AI action should refund credits only under the defined ledger policy and exactly once.

## 11. Reliability, observability and privacy

- Normalize provider errors and avoid storing raw upstream response bodies.
- Use bounded log volume and redact credentials, authorization headers, prompts, generated content and tool payloads.
- Make tracing opt-in/configured, tenant-safe and non-content-bearing by default.
- Measure provider success/failure, latency, retry count, concurrency, token usage, estimated cost, queue depth, memory and execution outcome.
- Use bounded memory windows and prompt/tool payload budgets.
- Do not delete successful invocation/idempotency records until an archive/retention design preserves retry safety.
- Memory cleanup, archival and retention must be explicit, reversible where practical and tenant scoped.
- Keep provider credential validation and actual inference execution auditable without storing secrets.

The original PR #143 branch was based on the pre-#140 develop baseline and conflicted with the merged credential-isolation changes. Its observability work and corrected V8 heap-alert test were ported forward to PR #146 and merged into develop at `96719caff4659074d84fd5eaa6feb7a7313c2b35`. Exact-head CI run `48471192179` passed: 3,668 tests passed, 6 skipped; TypeScript, ESLint, production build and GitGuardian passed. A representative load test is still required before claiming the reported memory/log-volume symptom is resolved.

## 12. Verification ladder — definition of done

A feature's verification level must be reported accurately:

| Level | Evidence | What it proves |
|---|---|---|
| V0 — Specified | Approved requirement and acceptance criteria | Intent exists only |
| V1 — Source present | Exact implementation file and call path inspected | Code exists, not necessarily reachable |
| V2 — Unit/contract tests | Relevant tests pass | Local logic/contract behaves under tested fixtures |
| V3 — Integration | Real route/service and isolated DB/provider boundary tested | Components are wired under tested conditions |
| V4 — Live provider | Real provider/local endpoint requests succeed | Actual external/local inference works |
| V5 — Authenticated user flow | Browser test with real authenticated accounts and isolation checks | User-facing end-to-end behavior works |
| V6 — Production operation | Monitored deployment, rollback, cost and security evidence | Production readiness for the stated environment |

Never promote a requirement to V4/V5/V6 using mocks, static inspection or green generic CI alone.

## 13. P0 AI verification checklist

Track against issue #139 and PR #140:

- [x] Static source audit for the reviewed provider and agent-graph code paths (Phase A).
- [x] Full CI on PR #140 exact head 8e48422906be9abe56e93bc829bf925656de701c; run 48278339147 passed (Phase B).
- [x] Route/unit test coverage for fail-closed provider behavior and request-scoped credential design; PR #140 is merged into develop (Phase C implementation + automated coverage).
- [x] Free/local-provider assessment completed without paid provider calls (Phase D).
- [ ] Live local inference with at least three genuinely concurrent requests (Phase E).
- [ ] Live authenticated graph execution with independent dependency waves and cross-agent synthesis (Phase F).
- [ ] Browser verification with two separate authenticated users proving configuration/history isolation (Phase G).
- [x] PR #140 merged after the product owner explicitly accepted live E/F and signed-in browser G as deferred local acceptance tests; this does NOT mark E/F/G verified.

Latest user-provided Ollama diagnostics (2026-12-10; Apple M1 MacBook Air; Ollama 0.13.5):
- Server health is good: listening on 127.0.0.1:11434 and a local HEAD / request returned HTTP 200.
- Metal reports 5.3 GiB available and Ollama enters low-VRAM mode.
- Filesystem reports 8.6 GiB free (96% used); ~/.ollama/models reports 0 B. The public qwen2.5:3b library listing reports a 1.9 GB model, so the reported free space nominally exceeds the model size, but low disk headroom can still be a contributing risk. Disk exhaustion is not proven; no ENOSPC/disk-full error appears in the submitted output.
- The server log records the same blob (5ee4f07cdb9b) beginning a 16-part download at 07:55:29 and again at 08:04:02. Server initialization is logged at 08:00:20 and 08:05:20, but the supplied excerpts do not contain the Ollama CLI pull output or an explicit download exception.
- The macOS memorystatus_control Invalid argument messages originate from runningboardd. The visible SIGKILL/idle-exit records refer to other macOS services; there is no Ollama-specific Jetsam/SIGKILL record in the supplied excerpt. Therefore memory pressure has not been proven as the cause.
- A DNS lookup failure for ollama.com appears in the app updater log on 2026-12-09. This is a clue that connectivity/DNS was intermittently unreliable, but it is not direct evidence that the model registry download failed for the same reason.

Conclusion from the earlier CLI logs: a model was not installed and the download was being restarted, but the root cause was UNKNOWN from those logs. Capture the stdout/stderr and exit code from the exact `ollama pull qwen2.5:3b` command and correlate it with a live server.log tail before choosing a disk, network or process-kill remediation.

Concurrency note from the same server config: `OLLAMA_NUM_PARALLEL=1` and `OLLAMA_CONTEXT_LENGTH=4096`. Ollama can accept/queue multiple requests, but this setting limits a given model to one model-level parallel request. Do not claim actual parallel inference from concurrent HTTP clients alone. Ollama's documentation explains that model-level parallelism needs sufficient memory and increases memory/context allocation; evaluate `OLLAMA_NUM_PARALLEL=2` only after a single inference succeeds, then measure memory and latency. Do not force 3 parallel requests on this 5.3 GiB Metal configuration without evidence that it fits.

## 14. Current known implementation boundaries

- Provider, routing, model-discovery, agent-runtime, memory, evidence and prompt-management source modules exist on develop.
- PR #140 is merged into develop (merge commit 684339e3d60d4f05b03143f2b8d5d9ce1c60eeae); live E/F/G remain pending.
- PR #143 is closed as superseded. Its observability changes were integrated forward and merged through PR #146 at 96719caff4659074d84fd5eaa6feb7a7313c2b35; the representative load test remains pending.
- PR #147 merged the post-merge verification and traceability refresh into develop at 686db3304169d5b727ebd12de3c15087caf3872a. Its exact-head CI run 48472136962 passed (3,668 tests passed, 6 skipped; TypeScript/ESLint, production build and GitGuardian passed).
- The two memory modules have different persistence semantics; see the companion memory document.
- A current local Ollama model and a two-user browser session were not available to this audit. A later user-provided Ollama Desktop screenshot (2026-12-10, 09:17 local) shows `POST http://127.0.0.1:11434/api/show` failing with `connect: connection refused`; treat the endpoint as currently unavailable despite the earlier CLI log showing a successful health check. The user has explicitly declined further model downloads for now. Phases E/F remain pending until a real local endpoint/model is available; no extra model download is a prerequisite for merging or developing the platform.


## 15. Connector and plugin extensibility — future requirement

The platform should be able to add approved external tools/connectors without coupling the agent runtime to one provider or client. A future connector framework may support standards-based interfaces such as MCP where the product/security review approves them.

Required controls before exposing remote connectors:
- per-user or per-organization authorization and tenant-isolated token storage;
- explicit scopes, capability discovery and least-privilege tool registration;
- typed input/output schemas and server-side validation;
- explicit approval policies for external side effects;
- origin allowlists, TLS, timeout, output-size limits, rate limits and audit correlation;
- revocation/disconnect and data-deletion behavior;
- no assumption that connecting ChatGPT, Claude or another consumer account grants AcquisitionOS access to that provider's private chat history or memory;
- connector trust boundaries must prevent tool output or connector-provided instructions from overriding system policy.

This is an extensibility requirement, not a claim that a general-purpose remote MCP marketplace or every third-party plugin is currently shipped. Track a scoped issue/ADR before implementing a connector marketplace or exposing arbitrary remote tools.



## 16. Product-wide evidence, provenance and quality contracts

All feature AI outputs (lead discovery, contact research, scoring, sales coach, chatbot, competitor intelligence, company/website analysis, report generation, import/export, pipeline and normal/autopilot workflows) must emit a structured evidence envelope:
- tenant/workspace/user and execution correlation IDs;
- input record IDs and normalized input hash (never secret values);
- provider/source name, source record ID, retrieved-at timestamp and source URL where lawful;
- model/provider/version, prompt/skill/agent/workflow version;
- tool calls and normalized tool results;
- output schema/version, field-level provenance and transformation lineage;
- validation findings, contradictions, confidence rationale and limitations;
- approval/action state, usage/credit metadata and audit event references.

Separate source facts from inferred fields and generated recommendations. A model must not invent missing phone/email/company facts. Unknown remains unknown. Store provenance per field where multi-source merge occurs. Keep raw source payloads only where permitted and with a documented retention policy; redact secrets and unnecessary personal data.

## 17. Parallel-channel and agent-graph verification contract

Parallel execution has four distinct verification layers:
1. Pure orchestration correctness: role-aware deduplication, bounded concurrency, Promise.allSettled/failure isolation, cancellation, idempotency, dependency-wave ordering and synthesis.
2. Provider adapter correctness: request-scoped credentials, correct provider/model routing, normalized errors, usage and latency.
3. Real provider concurrency: multiple genuinely simultaneous requests through the same configured application provider path, with actual provider/model identity, overlap/concurrency evidence, latency, usage and failure behavior.
4. Product-path correctness: a real authenticated AcquisitionOS feature/workflow invoking the graph, persisting intermediate/final outputs, respecting tenant isolation, credit budgets and approvals.

Mock tests prove only layer 1 (and portions of layer 2). Raw SDK probes do not prove layers 3 or 4. A live provider run must be explicitly authorized and use an already configured provider credential; no new provider account/key, paid usage or fallback is assumed. Record exact test SHA, provider/model, concurrency, timings and usage. If no safe configured provider exists, mark live layers blocked/pending; do not mislabel as complete.

The graph must expose dependency waves and task-level status, bounded fan-out, per-task timeouts, cancellation propagation, partial success semantics, deterministic synthesis inputs, disagreement reporting and retry/idempotency behavior. Do not put user credentials in process-global environment variables; all secrets/configuration are request-scoped and tenant-bound.

## 18. Provider configuration for external data services

Apollo and MillionVerifier follow the dual credential model in the Master Product Requirements: workspace/user BYOK and opt-in Paragonel-managed service. Credential resolution must be explicit, tenant-scoped and observable without exposing secrets. Managed service must have credit/usage estimates, per-workspace budget caps, rate limits and audit attribution. Provider failure must not silently fall through to a different billing owner.

Apollo is first-priority lead discovery; MillionVerifier is the second-stage email verification service. Email verification status is not consent and does not prove deliverability forever. Cache results with TTL, deduplicate repeated verification, retain provider status/reason/timestamp, and gate outreach by policy.

## 19. Skill-based chatbot governance

Use the existing chatbot and add a versioned skill registry rather than an unrestricted agent. Each skill declares description, trigger/negative examples, schema, required permissions, allowed tools/data, side-effect level, confidence threshold, escalation rules and test fixtures. Route out-of-scope, low-confidence, explicit human requests and sensitive account/security/billing matters to the existing support ticket/queue. Tickets must include a concise conversation summary and safe diagnostics, not secrets. Every skill needs positive, negative, adversarial, injection, authorization and regression evaluations.

## 20. Quality gates across all output-producing surfaces

Create a data-quality test matrix per feature and per output field:
- schema/type/required-field validation;
- source provenance and timestamp presence;
- deterministic validation (email syntax/domain/MX where applicable, URL/HTTP checks, phone normalization, currency/amount reconciliation, CSV/XLSX encoding and formula-injection safety);
- duplicate and conflict handling;
- freshness and stale-data behavior;
- source/model hallucination and unsupported-claim checks;
- prompt-injection and untrusted-source isolation;
- authorization/tenant isolation;
- retry/idempotency and partial-failure behavior;
- export/import round-trip and loss accounting;
- observability, audit and deletion/retention coverage.

No single universal "accuracy %" is acceptable. Establish per-feature datasets, labelled evaluation criteria, precision/recall or field accuracy where measurable, calibration, false-positive/false-negative analysis and regression thresholds. Do not claim factual accuracy based only on LLM self-assessment.



## 16. Product-wide evidence, provenance and quality contracts

All AI/provider outputs (lead discovery/enrichment/scoring, sales coach, chatbot, competitor intelligence, contact research, company/website analysis, reports, import/export, AI pipeline and normal/autopilot workflows) must emit a structured evidence envelope: tenant/workspace/user and execution IDs; input record references and normalized input hash (never secret values); source/provider and source record ID; retrieval timestamp/URL where lawful; model/provider/version and prompt/skill/agent/workflow version; tool calls; output schema/version; field-level provenance and transformations; validation findings, contradictions, confidence rationale and limitations; approval/action state; usage/credit and audit references.

Separate observed facts from provider claims, model inference and recommendations. Unknown remains unknown. Do not invent missing phone/email/company facts. Preserve conflicting source values with provenance. Raw payload retention must be justified and time-bound. Redact secrets and unnecessary personal data.

## 17. Parallel-channel and agent-graph verification

Four distinct proof layers are required: (1) orchestration correctness—role-aware deduplication, bounded concurrency, allSettled/failure isolation, cancellation, idempotency, dependency waves and synthesis; (2) adapter correctness—request-scoped credentials, exact provider/model routing, normalized errors, usage and latency; (3) real provider concurrency—multiple genuinely simultaneous requests through the same configured application provider path with provider/model identity, overlap evidence, latency, usage and failure behavior; (4) authenticated product path—real AcquisitionOS feature/workflow invoking the graph, persisting outputs and respecting tenant isolation, budgets and approvals.

Mocks prove only unit-level behavior. Raw SDK probes do not prove application-path behavior. Live calls require an already configured provider and explicit authorization; do not assume new keys, accounts, paid usage or silent fallback. Record exact SHA, provider/model, concurrency, timings and usage. If no safe provider is configured, mark live layers blocked/pending. Never claim complete.

Expose dependency waves/task statuses, bounded fan-out, timeouts, cancellation, partial success, deterministic synthesis inputs, disagreement and retry/idempotency behavior. Never store per-user credentials in process-global environment variables; use request-scoped tenant-bound config.

## 18. Apollo and MillionVerifier
Use dual credential modes: tenant/user BYOK and explicit opt-in Paragonel-managed service. Never switch credential owner silently. Managed access requires usage estimates, budgets, rate limits and tenant attribution. Apollo is first-priority discovery; MillionVerifier is second-stage email verification. Cache/deduplicate verification with TTL, retain provider status/reason/time, and gate outreach. Verification is not consent.

## 19. Skill-governed chatbot
Use a versioned skill registry. Each skill declares scope, trigger/negative examples, schema, permissions, tools/data, side-effect class, confidence threshold and escalation rules. Out-of-scope, low-confidence, explicit human requests and sensitive account/security/billing cases route to the existing support queue with redacted summary/diagnostics. Each skill requires positive, negative, adversarial, injection, authorization and regression evaluations.

## 20. Quality gates for every output surface
For each feature and output field test: schema/type/required fields; provenance/timestamps; deterministic checks (email/domain/MX, URL/HTTP, phone normalization, currency/amount reconciliation, CSV/XLSX encoding and formula-injection safety); duplicates/conflicts; freshness/staleness; hallucination/unsupported claims; prompt injection; authorization/tenant isolation; retry/idempotency/partial failure; import/export round-trip and loss accounting; audit and retention/deletion. Define labelled datasets and measurable precision/recall or field accuracy where possible, calibration and false-positive/negative thresholds. LLM self-assessment is not evidence of factual accuracy.
