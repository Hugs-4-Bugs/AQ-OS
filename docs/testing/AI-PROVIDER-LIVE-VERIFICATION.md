# AI provider live verification (local Ollama)

This is an opt-in integration check. It is skipped during normal CI and makes no cloud-provider requests.

## 1. Install and verify one local model

For a small local smoke-test model:

```bash
ollama pull qwen2.5:3b
ollama list
curl -fsS http://127.0.0.1:11434/api/tags
```

The tags response must include `qwen2.5:3b`. An empty `models` array is a hard blocker, not a successful provider test.

## 2. Run the real provider, graph, and synthesis checks

From the AQ-OS repository root:

```bash
AQOS_LIVE_PROVIDER_TESTS=1 \
AQOS_LOCAL_MODEL=qwen2.5:3b \
AQOS_LOCAL_ENDPOINT=http://127.0.0.1:11434/v1/chat/completions \
OLLAMA_BASE_URL=http://127.0.0.1:11434 \
npx vitest run tests/live/local-ai-live.test.ts
```

The test first verifies three overlapping HTTP inference requests through the real `executeAICompletion` Local adapter. It then calls the real `POST /api/agents/[id]/run` graph handler, which runs a dependency-aware agent graph (two independent agents plus a dependent agent) and cross-agent synthesis through the real Ollama HTTP adapter. The auth identity, consent decision, Prisma access, and durable invocation/activity persistence are isolated with test doubles; AI inference itself is not mocked. The test checks returned content, selected provider/model, request count, and observed network overlap.

The test uses a synthetic test user ID, mocks consent approval and persistence boundaries, and does not touch the application database, credits, cloud API keys, or outreach integrations. The actual HTTP requests to Ollama are not mocked.

## 3. Dashboard component interaction test

Normal CI runs the React component test for the AI Providers panel:

```bash
npx vitest run tests/unit/ai-providers-panel.test.tsx
```

This covers provider state rendering, masked-key input behavior, metadata-only execution history, and saving a local model preference. It is not a substitute for a signed-in browser test across two real user sessions; that remains a separate acceptance check.
