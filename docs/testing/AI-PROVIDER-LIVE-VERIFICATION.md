# AI provider live verification

> **Status: BLOCKED / OWNER-RESTRICTED — historical local Ollama procedure retired (2026-12-15).**
>
> The former Ollama setup and test steps below are not an active runbook. Do not install Ollama, download a local model, run `ollama pull`, change `OLLAMA_NUM_PARALLEL`, or troubleshoot a local inference runtime as part of this project continuation. The owner decision is to use only an already-configured, approved provider (prefer the existing Z-AI Gateway if its configuration is already valid), with no new credentials, provider signup, or unapproved paid usage.
>
> This document does not assert that a live provider is configured or verified. If no already-approved provider configuration is available in the authorized test environment, the live-provider gate remains **BLOCKED** and must be reported as such. Do not substitute mocked adapter tests for a real-provider result.

## Approved verification path

1. Use an existing, owner-approved provider configuration already present in the authorized test environment. Do not print, copy, export, rotate, or disclose credentials in logs or test output.
2. Confirm the configured provider/model identity and safe health/metadata status using the application's existing provider-status/configuration path. A listed model or configured endpoint is not proof of a successful completion.
3. With explicit existing authorization and budget, run one bounded synthetic completion through the real provider adapter. Use non-sensitive synthetic input; do not invoke discovery, outreach, email, payment, credits, or customer data paths.
4. Record the actual serving provider/model, response success/failure category, duration, request correlation ID and usage metadata only where the provider returns it. Redact secrets and user content.
5. Verify timeout, authentication failure, rate limiting, and provider-unavailable behavior without retry storms or silent provider substitution. A fallback is permitted only where the user has explicitly enabled that policy.
6. Mark the live-provider gate PASS only when an actual successful provider response and the associated failure-path evidence are available. Otherwise leave it BLOCKED.

## What ordinary CI proves

Normal CI covers mocked/unit adapter behavior, routing and failure semantics, graph structure, dashboard components, and the bounded integration harness. It does not prove that a real approved provider credential is valid, that a live model completed an inference, or that real parallel network calls succeeded.

The signed-in browser check across two distinct user sessions is a separate acceptance gate. Do not claim it from component tests.

## Historical diagnostic record

The former local Ollama instructions are intentionally removed from the active runbook. The owner decision supersedes the previous opt-in local model procedure. Historical test descriptions or filenames may remain in source control, but must not be interpreted as approval to download models or to access unapproved provider/runtime resources.
