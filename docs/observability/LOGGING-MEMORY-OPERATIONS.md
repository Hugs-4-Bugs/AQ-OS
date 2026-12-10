# Logging and memory operations

This document describes the current guardrails added for the Next.js 16 application. It supersedes older monitoring documents that describe the abandoned multi-service architecture.

## Log levels

The structured logger accepts `debug`, `info`, `warn`, `error`, and `fatal`.

- Production default: `warn`.
- Development default: `info`.
- Set `LOG_LEVEL=debug` only while actively diagnosing a problem.
- Invalid values are ignored and the environment default is used.
- Structured fields with sensitive names (credentials, authorization, API keys, prompts, generated content, headers, and tool input/output) are redacted. Strings are bounded before emission.
- Provider retry logs contain provider/model/attempt/latency and a failure classification/status code, not the raw upstream response body. Identical provider/model/failure-class/status combinations are rate-limited to one log per minute by default; suppressed repeats are counted and included in the next emitted summary. Override with `AI_PROVIDER_FAILURE_LOG_WINDOW_MS` (10 seconds–10 minutes).
- Successful scheduler heartbeat summaries are debug-level. Scheduler failures remain errors.

Do not add prompt text, generated model content, tool arguments/results, authorization headers, API keys, or raw provider bodies to logs.

## OpenTelemetry

OpenTelemetry instrumentation is opt-in to avoid producing a large stream of console span records or adding HTTP auto-instrumentation overhead during ordinary local development.

To enable it deliberately, set:
- `OTEL_ENABLED=true`
- `OTEL_EXPORTER=otlp` for OTLP export, or `OTEL_EXPORTER=console` only for short-lived local debugging.
- `OTEL_EXPORTER_OTLP_ENDPOINT` when using OTLP (defaults to `http://localhost:4318`).

The default exporter is `none`; the SDK is not initialized unless both the enable flag and a supported exporter are explicitly configured.

## Development log files

The development script no longer pipes all output into `dev.log`. This prevents the repository root from accumulating an unbounded log file during long-running sessions.

For temporary diagnostics, prefer terminal output and a narrow filter. If a persistent file is required, use an operating-system log rotation tool with both a size limit and retention count. Do not use an unbounded `tee dev.log` pipeline.

## Agent memory and tool payload limits

The runtime enforces byte limits in addition to item-count limits:

| Surface | Bound |
|---|---:|
| Initial user prompt | 16 KiB |
| System prompt | 16 KiB |
| In-memory context | 16 KiB total |
| One context memory item | 6 KiB |
| Persisted memory item | 8 KiB |
| Agent memory window | 1–40 items |
| Memory query limit | 100 rows |
| Tool result stored/added to context | 4 KiB |
| Approval tool input stored | 4 KiB |
| Agent runtime timeout | 1–300 seconds |
| Agent max iterations | 1–50 |

The bounds truncate oversized text with an explicit marker. These are safety ceilings, not a guarantee that every agent prompt fits its configured model context window; provider/model token limits still apply.

## Activity and model invocation persistence

- Execution activity lifecycle events remain durable and best-effort.
- Activity metadata is allowlisted to operational fields such as provider, model, attempt, duration, token count, status, and error code.
- Free-form activity details are converted to safe reason codes; raw text is not persisted.
- Activity detail is capped at 4 KiB and metadata at 2 KiB.
- Model invocation failure records store a classification such as `provider_timeout`, `provider_rate_limited`, or `provider_authentication`, not raw provider bodies.
- Successful model invocation results remain durable because they are the idempotency source used to avoid duplicate model calls and duplicate spend on retries/resumes.

**Retention is intentionally not automated yet.** Deleting completed ModelInvocation rows can break the idempotency contract and cause duplicate model charges. Before adding cleanup, define an archival/retention policy, preserve invocation keys/status needed for idempotency, and verify backups/restore. No activity or invocation rows are deleted by these changes.

## Memory health alerts

Memory metrics and alerts compare `heapUsed` against Node/V8's `heap_size_limit`, not the dynamically allocated `heapTotal`. The metrics scrape's `process_heap_total_bytes` now reports the V8 limit.

- High memory alert: fires above 80% of V8 heap limit; resolves below 70%.
- Critical memory alert: fires above 90%; resolves below 80%.
- Health endpoints also consider RSS.
- `HEALTH_MAX_RSS_MB` sets the RSS ceiling; default is 4096 MiB. It must be a positive integer.

The hysteresis prevents alert flapping near a single threshold. It does not replace load testing or prove a memory leak has been fixed.

## Notification polling

The notification bell is mounted in multiple shell locations. Initial notification fetches are throttled across instances, and the 30-second polling fallback is reference-counted so there is only one active poller per browser session rather than one timer per mounted bell. The SSE connection remains the primary real-time path; polling is retained as a fallback.

## Optional alert delivery

Telegram and WhatsApp are optional delivery channels. When a channel is not configured, the delivery audit records `not configured` without emitting a repeated error for every alert. Once configured, actual delivery failures remain logged with bounded summaries.

## Verification still required

The code-level guardrails need CI and workload evidence. Before claiming the reported high-memory/log-volume symptom is fully resolved, run a repeatable heavy-operation load test and record:

1. process RSS, heap used, and V8 heap limit over time;
2. log bytes emitted per execution;
3. execution-activity and ModelInvocation rows written per execution;
4. p95 latency and concurrency;
5. behavior during repeated provider failures and tool-output-heavy runs.

Do not infer a memory leak from one snapshot. Compare repeated measurements under the same workload, and inspect heap snapshots if RSS/heap grows monotonically.
