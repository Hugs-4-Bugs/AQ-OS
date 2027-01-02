// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — AI Provider Architecture
// Phase 8: Provider Abstraction + Failover + Retries + Usage Tracking
//
// CRITICAL RULES:
// - NEVER expose API keys
// - NEVER call AI from frontend
// - ALWAYS track usage
// - ALWAYS handle timeouts
// - ALWAYS implement retries
//
// Providers: z-ai (primary), OpenAI, Anthropic, OpenRouter, Local
// Each provider checks its API key from process.env before use
// ═══════════════════════════════════════════════════════════════════

import { randomUUID } from 'crypto';
import ZAI from 'z-ai-web-dev-sdk';
import { readZaiGatewayConfigStatus } from './zai-gateway-config';
import { getCircuitBreaker, BreakerOpenError } from '@/lib/resilience/circuit-breaker';
import { hasConsent } from '@/lib/compliance/consent-enforcement';
import { AI_CONSENT_REQUIRED_CODE } from '@/lib/ai/consent-gate';
import { warn as logWarn } from '@/lib/logger';
import { sanitizeProviderDiagnostic } from '@/lib/ai/provider-secret-redaction';
import {
  assertAICallAllowed,
  resolveUserPrimaryOrgId,
  AI_BUDGET_ERROR_CODES,
  type AIBudgetErrorCode,
} from '@/lib/ai/budget-enforcement';
import { recordProviderUsage } from '@/lib/lead-discovery/provider-usage';
import { db } from '@/lib/db';

// ===== TYPES =====

export type ProviderType = 'z-ai' | 'openai' | 'anthropic' | 'openrouter' | 'gemini' | 'deepseek' | 'local';

export interface AIProviderConfig {
  /** Omitted to let the environment-driven provider chain choose. */
  provider?: ProviderType;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  timeout?: number;
  retries?: number;
}

/** Internal adapter config; credential is never accepted in a client request body. */
interface ProviderRuntimeConfig extends AIProviderConfig {
  credential?: string;
}

/** Server-only, request-scoped credential passed separately from user configuration. */
export type AIUsageCredentialSource = 'byok' | 'managed' | 'platform' | 'unknown';

export interface AIProviderExecutionOptions {
  credential?: string;
  credentialSource?: AIUsageCredentialSource;
}

export interface AICompletionRequest {
  messages: AIMessage[];
  config?: AIProviderConfig;
  stream?: boolean;
}

export interface AIMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AICompletionResult {
  success: boolean;
  content: string;
  provider: ProviderType;
  model: string;
  tokensUsed: number;
  latencyMs: number;
  retries: number;
  error?: string;
  /** Machine-readable failure code, e.g. AI_CONSENT_REQUIRED when the
   *  call was blocked because the account lacks ai_processing consent. */
  errorCode?: string;
}

export interface AIStreamChunk {
  content: string;
  done: boolean;
  provider: ProviderType;
}

export interface AIUsageEntry {
  id: string;
  requestId: string;
  userId: string;
  provider: ProviderType;
  model: string;
  action: string;
  credentialSource: AIUsageCredentialSource;
  tokensUsed: number;
  latencyMs: number;
  attempt: number;
  success: boolean;
  createdAt: Date;
}

// ===== ENV-DRIVEN CONFIGURATION =====

function getEnvNumber(key: string, defaultValue: number): number {
  const val = process.env[key];
  if (!val) return defaultValue;
  const parsed = parseInt(val, 10);
  return isNaN(parsed) ? defaultValue : parsed;
}

function getEnvFloat(key: string, defaultValue: number): number {
  const val = process.env[key];
  if (!val) return defaultValue;
  const parsed = parseFloat(val);
  return isNaN(parsed) ? defaultValue : parsed;
}

const AI_CONFIG = {
  defaultTimeout: getEnvNumber('AI_DEFAULT_TIMEOUT_MS', 30000),
  maxRetries: getEnvNumber('AI_MAX_RETRIES', 2),
  maxTokens: getEnvNumber('AI_MAX_TOKENS', 4096),
  defaultTemperature: getEnvFloat('AI_DEFAULT_TEMPERATURE', 0.7),
  chatMaxMessages: getEnvNumber('AI_CHAT_MAX_MESSAGES_PER_SESSION', 50),
  chatCreditCost: getEnvNumber('AI_CHAT_CREDIT_COST', 1),
  analysisCreditCost: getEnvNumber('AI_ANALYSIS_CREDIT_COST', 5),
  analysisCacheHours: getEnvNumber('AI_ANALYSIS_CACHE_HOURS', 24),
  scoringCreditCost: getEnvNumber('AI_SCORING_CREDIT_COST', 3),
  scoringCacheHours: getEnvNumber('AI_SCORING_CACHE_HOURS', 12),
  outreachCreditCost: getEnvNumber('AI_OUTREACH_CREDIT_COST', 2),
  memoryMaxTokens: getEnvNumber('AI_MEMORY_MAX_TOKENS', 500),
  memoryMaxAgeHours: getEnvNumber('AI_MEMORY_MAX_AGE_HOURS', 72),
  memoryCacheSize: getEnvNumber('AI_MEMORY_CACHE_SIZE', 500),
  promptMaxInputLength: getEnvNumber('AI_PROMPT_MAX_INPUT_LENGTH', 10000),
};

export { AI_CONFIG };

// ===== PROVIDER FALLBACK CHAIN =====

function getFallbackChain(): ProviderType[] {
  const chain: ProviderType[] = ['z-ai'];

  // Add providers based on available env keys — only add if key is actually set
  // Phase 26 v2: added Gemini + DeepSeek to the auto-fallback chain.
  if (process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim().length > 0) {
    chain.push('openai');
  }
  if (process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim().length > 0) {
    chain.push('anthropic');
  }
  if (process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY.trim().length > 0) {
    chain.push('openrouter');
  }
  // Google Gemini (Generative Language API) — uses GEMINI_API_KEY.
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0) {
    chain.push('gemini');
  }
  // DeepSeek — uses DEEPSEEK_API_KEY (OpenAI-compatible API).
  if (process.env.DEEPSEEK_API_KEY && process.env.DEEPSEEK_API_KEY.trim().length > 0) {
    chain.push('deepseek');
  }
  // Local provider uses a local LLM endpoint
  if (process.env.AI_LOCAL_ENDPOINT && process.env.AI_LOCAL_ENDPOINT.trim().length > 0) {
    chain.push('local');
  }

  return chain;
}

// ===== DEFAULT CONFIG =====

const DEFAULT_CONFIG: AIProviderConfig = {
  provider: 'z-ai',
  maxTokens: AI_CONFIG.maxTokens,
  temperature: AI_CONFIG.defaultTemperature,
  timeout: AI_CONFIG.defaultTimeout,
  retries: AI_CONFIG.maxRetries,
};

// ===== IN-MEMORY USAGE TRACKING (with DB persistence) =====

const usageStore: AIUsageEntry[] = [];
const MAX_USAGE_ENTRIES = 10000;

/** Internal: a provider attempt blocked by the pre-call budget gate. */
class AIBudgetBlockedError extends Error {
  constructor(
    public readonly budgetCode: AIBudgetErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'AIBudgetBlockedError';
  }
}

async function recordUsage(params: {
  requestId: string;
  userId: string;
  orgId?: string | null;
  provider: ProviderType;
  model: string;
  action: string;
  credentialSource: AIUsageCredentialSource;
  tokensUsed: number;
  tokensEstimated?: boolean;
  latencyMs: number;
  attempt: number;
  success: boolean;
}): Promise<void> {
  const entry: AIUsageEntry = {
    id: params.requestId,
    createdAt: new Date(),
    requestId: params.requestId,
    userId: params.userId,
    provider: params.provider,
    model: params.model,
    action: params.action,
    credentialSource: params.credentialSource,
    tokensUsed: params.tokensUsed,
    latencyMs: params.latencyMs,
    attempt: params.attempt,
    success: params.success,
  };
  usageStore.unshift(entry);
  if (usageStore.length > MAX_USAGE_ENTRIES) {
    usageStore.length = MAX_USAGE_ENTRIES;
  }

  // Persist detailed provider usage separately from the legacy monthly
  // request counter. requestId is unique per provider attempt, so a retry
  // cannot overwrite a different attempt and a repeated write is idempotent.
  try {
    if (db.aiUsageEvent?.upsert) {
      await db.aiUsageEvent.upsert({
        where: { requestId: params.requestId },
        create: {
          requestId: params.requestId,
          userId: params.userId,
          action: params.action,
          provider: params.provider,
          model: params.model,
          credentialSource: params.credentialSource,
          totalTokens: Math.max(0, Math.floor(params.tokensUsed || 0)),
          latencyMs: Math.max(0, Math.floor(params.latencyMs || 0)),
          attempt: Math.max(1, Math.floor(params.attempt || 1)),
          success: params.success,
        },
        update: {},
      });
    }
  } catch (dbError) {
    // Usage telemetry is not yet the hard-spend enforcement ledger; do not
    // turn a completed provider response into a different provider failure.
    console.warn('[AIProvider] Failed to persist detailed usage event:', dbError);
  }

  // Org-attributable usage ledger (ProviderUsageEvent). One row per
  // provider ATTEMPT, idempotent on the same requestId (UNIQUE index
  // swallows duplicate inserts). Managed/platform-funded spend is
  // instead ledgered atomically by the budget reservation rows
  // (provider 'managed-ai') — never double-counted here.
  if (params.credentialSource !== 'managed' && params.credentialSource !== 'platform') {
    await recordProviderUsage({
      requestId: params.requestId,
      userId: params.userId,
      orgId: params.orgId ?? null,
      provider: params.provider,
      operation: String(params.action).slice(0, 120),
      units: 1,
      creditCost: 0,
      success: params.success,
      detail: {
        model: params.model,
        tokensUsed: Math.max(0, Math.floor(params.tokensUsed || 0)),
        tokensEstimated: params.tokensEstimated === true,
        attempt: params.attempt,
        credentialSource: params.credentialSource,
      },
    });
  }

  // Preserve the existing monthly request counter for current UI
  // consumers. Counted ONCE PER INVOCATION (attempt 1): retries within
  // the same invocation must not inflate the monthly request count.
  if (params.attempt > 1) {
    return;
  }
  try {
    const periodStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const periodEnd = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0);
    await db.usageTracking.upsert({
      where: {
        userId_feature_periodStart: {
          userId: params.userId,
          feature: 'ai_provider',
          periodStart,
        },
      },
      create: {
        userId: params.userId,
        feature: 'ai_provider',
        action: params.action,
        count: 1,
        periodStart,
        periodEnd,
      },
      update: {
        count: { increment: 1 },
        periodEnd,
      },
    });
  } catch (dbError) {
    // DB write is best-effort, don't break the flow
    console.warn('[AIProvider] Failed to persist usage to DB:', dbError);
  }
}

// ===== PROVIDER IMPLEMENTATIONS =====

/** Result of a single provider adapter call. `tokensEstimated` is true
 *  when the provider did NOT report token usage and a length-based
 *  approximation was used (never counted as measured cost). */
type ProviderCallResult = {
  content: string;
  tokensUsed: number;
  model: string;
  tokensEstimated?: boolean;
};

async function callZAI(
  messages: AIMessage[],
  config: ProviderRuntimeConfig
): Promise<ProviderCallResult> {
  // Pre-flight credential check (RCA 2026-09-26: 401 "missing X-Token header").
  // The gateway requires the X-Token header on every request; the SDK only
  // attaches it when the resolved .z-ai-config contains a non-empty `token`
  // field. Fail fast with an actionable message instead of sending a doomed
  // request that surfaces as a cryptic 401. Read-only — no values are logged.
  const gatewayStatus = readZaiGatewayConfigStatus();
  if (!gatewayStatus.resolved) {
    throw new Error(
      'CONFIGURATION_ERROR: z-ai gateway is not configured. ' +
        (gatewayStatus.reason || 'No valid .z-ai-config found.') +
        " Required fields: 'baseUrl', 'apiKey', 'token' (token supplies the mandatory X-Token auth header)."
    );
  }
  if (!gatewayStatus.hasToken) {
    throw new Error(
      "CONFIGURATION_ERROR: z-ai gateway credentials are incomplete — the 'token' field is missing or blank in " +
        `${gatewayStatus.path}. The gateway rejects every request without the X-Token header (401). ` +
        'Re-provision the gateway config file with the token field set.'
    );
  }

  try {
    const zai = await ZAI.create();

    const zaiMessages = messages.map((m) => ({
      role: m.role === 'system' ? 'assistant' : m.role,
      content: m.content,
    }));

    // Phase 26 — model routing: a configured model id is passed through to
    // the gateway (undefined → SDK default, unchanged legacy behavior for
    // every existing caller that does not set config.model).
    const createParams: Record<string, unknown> = {
      messages: zaiMessages,
      thinking: { type: 'disabled' },
    };
    if (config.model) {
      createParams.model = config.model;
    }

    const completion = await zai.chat.completions.create(createParams as Parameters<typeof zai.chat.completions.create>[0]);

    const content = completion.choices?.[0]?.message?.content || '';
    const reportedTokens = completion.usage?.total_tokens;
    const tokensUsed = reportedTokens || Math.ceil(content.length / 4);
    const model = completion.model || config.model || 'z-ai-default';

    return { content, tokensUsed, model, tokensEstimated: !reportedTokens };
  } catch (error) {
    // Translate gateway auth rejections (token present but invalid/expired)
    // into an actionable message. Never include credential values.
    const rawMessage = error instanceof Error ? error.message : String(error);
    if (/\bstatus 40[13]\b/.test(rawMessage)) {
      throw new Error(
        `AUTH_ERROR: the z-ai gateway rejected the configured credentials (${rawMessage.slice(0, 120)}). ` +
          `The 'token' field in ${gatewayStatus.path} is invalid or expired — re-provision it. ` +
          'This is not a transient failure; retries will not help.'
      );
    }
    throw error;
  }
}

/**
 * OpenAI provider — uses fetch directly against OpenAI API.
 * Requires process.env.OPENAI_API_KEY to be set.
 * Waiting for production secret injection.
 */
async function callOpenAI(
  messages: AIMessage[],
  config: ProviderRuntimeConfig
): Promise<ProviderCallResult> {
  const apiKey = config.credential || process.env.OPENAI_API_KEY;
  // Phase 26 v2: explicit error instead of silent Z-AI fallback — the
  // selected provider must determine the real API invocation (per user
  // spec Part 3). The orchestrator's failover chain handles fallback;
  // an individual callOpenAI must NOT silently swap providers.
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error('OpenAI provider selected but OPENAI_API_KEY is not set. Configure the key in environment or select a different provider.');
  }

  const model = config.model || process.env.OPENAI_MODEL || 'gpt-4o';
  const baseUrl = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      max_tokens: config.maxTokens || AI_CONFIG.maxTokens,
      temperature: config.temperature ?? AI_CONFIG.defaultTemperature,
      // DPDP / privacy: opt out of OpenAI's 30-day prompt retention and
      // model training. Enforces the company position that user data is
      // NOT used to train AI models at the API contract level.
      // Ref: https://platform.openai.com/docs/api-reference/chat/create#chat-create-store
      store: false,
    }),
    signal: AbortSignal.timeout(config.timeout || AI_CONFIG.defaultTimeout),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => 'Unknown error');
    throw new Error(`OpenAI API error ${response.status}: ${errorText}`);
  }

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content || '';
  const reportedTokens = data.usage?.total_tokens;
  const tokensUsed = reportedTokens || Math.ceil(content.length / 4);

  return { content, tokensUsed, model: data.model || model, tokensEstimated: !reportedTokens };
}

/**
 * Anthropic provider — uses fetch directly against Anthropic API.
 * Requires process.env.ANTHROPIC_API_KEY to be set.
 * Waiting for production secret injection.
 */
async function callAnthropic(
  messages: AIMessage[],
  config: ProviderRuntimeConfig
): Promise<ProviderCallResult> {
  const apiKey = config.credential || process.env.ANTHROPIC_API_KEY;
  // Phase 26 v2: explicit error instead of silent Z-AI fallback.
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error('Anthropic provider selected but ANTHROPIC_API_KEY is not set. Configure the key in environment or select a different provider.');
  }

  const model = config.model || process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-20250514';
  const baseUrl = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com/v1';

  // Anthropic uses a different message format — system is a separate parameter
  const systemMessage = messages.find((m) => m.role === 'system')?.content || '';
  const nonSystemMessages = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role, content: m.content }));

  const response = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model,
      max_tokens: config.maxTokens || AI_CONFIG.maxTokens,
      system: systemMessage,
      messages: nonSystemMessages,
    }),
    signal: AbortSignal.timeout(config.timeout || AI_CONFIG.defaultTimeout),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => 'Unknown error');
    throw new Error(`Anthropic API error ${response.status}: ${errorText}`);
  }

  const data = await response.json();
  const content = data.content?.[0]?.text || '';
  const reportedTokens = (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0);
  const tokensUsed = reportedTokens || Math.ceil(content.length / 4);

  return { content, tokensUsed, model: data.model || model, tokensEstimated: !reportedTokens };
}

/**
 * OpenRouter provider — uses fetch against OpenRouter API.
 * Requires process.env.OPENROUTER_API_KEY to be set.
 * Waiting for production secret injection.
 */
async function callOpenRouter(
  messages: AIMessage[],
  config: ProviderRuntimeConfig
): Promise<ProviderCallResult> {
  const apiKey = config.credential || process.env.OPENROUTER_API_KEY;
  // Phase 26 v2: explicit error instead of silent Z-AI fallback.
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error('OpenRouter provider selected but OPENROUTER_API_KEY is not set. Configure the key in environment or select a different provider.');
  }

  const model = config.model || process.env.OPENROUTER_MODEL || 'openai/gpt-4o';
  const baseUrl = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
      'HTTP-Referer': process.env.NEXT_PUBLIC_APP_URL || 'https://acquisitionos.com',
      'X-Title': 'AcquisitionOS',
    },
    body: JSON.stringify({
      model,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      max_tokens: config.maxTokens || AI_CONFIG.maxTokens,
      temperature: config.temperature ?? AI_CONFIG.defaultTemperature,
    }),
    signal: AbortSignal.timeout(config.timeout || AI_CONFIG.defaultTimeout),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => 'Unknown error');
    throw new Error(`OpenRouter API error ${response.status}: ${errorText}`);
  }

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content || '';
  const reportedTokens = data.usage?.total_tokens;
  const tokensUsed = reportedTokens || Math.ceil(content.length / 4);

  return { content, tokensUsed, model: data.model || model, tokensEstimated: !reportedTokens };
}

/**
 * Local provider — uses a local LLM endpoint (e.g., Ollama, LM Studio).
 * Requires process.env.AI_LOCAL_ENDPOINT to be set.
 * Waiting for production secret injection.
 */
async function callLocal(
  messages: AIMessage[],
  config: ProviderRuntimeConfig
): Promise<ProviderCallResult> {
  const endpoint = config.credential || process.env.AI_LOCAL_ENDPOINT;
  // Phase 26 v2: explicit error instead of silent Z-AI fallback.
  if (!endpoint || endpoint.trim().length === 0) {
    throw new Error('Local LLM provider selected but AI_LOCAL_ENDPOINT is not set. Configure the endpoint URL in environment or select a different provider.');
  }

  const model = config.model || process.env.AI_LOCAL_MODEL || 'local-default';

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      max_tokens: config.maxTokens || AI_CONFIG.maxTokens,
      temperature: config.temperature ?? AI_CONFIG.defaultTemperature,
      stream: false,
    }),
    signal: AbortSignal.timeout(config.timeout || AI_CONFIG.defaultTimeout),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => 'Unknown error');
    throw new Error(`Local LLM error ${response.status}: ${errorText}`);
  }

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content || data.content?.[0]?.text || data.response || '';
  const reportedTokens = data.usage?.total_tokens;
  const tokensUsed = reportedTokens || Math.ceil(content.length / 4);

  return { content, tokensUsed, model, tokensEstimated: !reportedTokens };
}

/**
 * Google Gemini provider — uses fetch against the Generative Language API.
 * Requires process.env.GEMINI_API_KEY to be set.
 * Phase 26 v2: explicit error instead of silent Z-AI fallback.
 */
async function callGemini(
  messages: AIMessage[],
  config: ProviderRuntimeConfig
): Promise<ProviderCallResult> {
  const apiKey = config.credential || process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error('Gemini provider selected but GEMINI_API_KEY is not set. Configure the key in environment or select a different provider.');
  }

  const model = config.model || process.env.GEMINI_MODEL || 'gemini-1.5-flash';
  const baseUrl = process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta';

  // Gemini uses a different message shape: a single `contents` array,
  // with each entry having a `role` ('user' | 'model') and `parts` (text
  // segments). System messages become `systemInstruction`.
  const systemMessage = messages.find((m) => m.role === 'system')?.content || '';
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents,
      ...(systemMessage ? { systemInstruction: { parts: [{ text: systemMessage }] } } : {}),
      generationConfig: {
        maxOutputTokens: config.maxTokens || AI_CONFIG.maxTokens,
        temperature: config.temperature ?? AI_CONFIG.defaultTemperature,
      },
    }),
    signal: AbortSignal.timeout(config.timeout || AI_CONFIG.defaultTimeout),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => 'Unknown error');
    throw new Error(`Gemini API error ${response.status}: ${errorText}`);
  }

  const data = await response.json();
  const content = data.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || '').join('') || '';
  const reportedTokens = (data.usageMetadata?.promptTokenCount || 0) + (data.usageMetadata?.candidatesTokenCount || 0);
  const tokensUsed = reportedTokens || Math.ceil(content.length / 4);

  return { content, tokensUsed, model: data.modelVersion || model, tokensEstimated: !reportedTokens };
}

/**
 * DeepSeek provider — uses fetch against the DeepSeek API (OpenAI-compatible).
 * Requires process.env.DEEPSEEK_API_KEY to be set.
 * Phase 26 v2: explicit error instead of silent Z-AI fallback.
 */
async function callDeepSeek(
  messages: AIMessage[],
  config: ProviderRuntimeConfig
): Promise<ProviderCallResult> {
  const apiKey = config.credential || process.env.DEEPSEEK_API_KEY;
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error('DeepSeek provider selected but DEEPSEEK_API_KEY is not set. Configure the key in environment or select a different provider.');
  }

  const model = config.model || process.env.DEEPSEEK_MODEL || 'deepseek-chat';
  const baseUrl = process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1';

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      max_tokens: config.maxTokens || AI_CONFIG.maxTokens,
      temperature: config.temperature ?? AI_CONFIG.defaultTemperature,
    }),
    signal: AbortSignal.timeout(config.timeout || AI_CONFIG.defaultTimeout),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => 'Unknown error');
    throw new Error(`DeepSeek API error ${response.status}: ${errorText}`);
  }

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content || '';
  const reportedTokens = data.usage?.total_tokens;
  const tokensUsed = reportedTokens || Math.ceil(content.length / 4);

  return { content, tokensUsed, model: data.model || model, tokensEstimated: !reportedTokens };
}

const PROVIDER_CALL_MAP: Record<ProviderType, typeof callZAI> = {
  'z-ai': callZAI,
  openai: callOpenAI,
  anthropic: callAnthropic,
  openrouter: callOpenRouter,
  gemini: callGemini,
  deepseek: callDeepSeek,
  local: callLocal,
};

const PROVIDER_FAILURE_LOG_WINDOW_MS = Math.max(
  10000,
  Math.min(10 * 60 * 1000, Number(process.env.AI_PROVIDER_FAILURE_LOG_WINDOW_MS) || 60000)
);
const providerFailureLogState = new Map<string, { lastLoggedAt: number; suppressed: number }>();

export function _takeProviderFailureLogSlot(key: string, now: number = Date.now()): { shouldLog: boolean; suppressedCount: number } {
  const current = providerFailureLogState.get(key);
  if (current && now - current.lastLoggedAt < PROVIDER_FAILURE_LOG_WINDOW_MS) {
    current.suppressed += 1;
    return { shouldLog: false, suppressedCount: current.suppressed };
  }
  const suppressedCount = current?.suppressed ?? 0;
  providerFailureLogState.set(key, { lastLoggedAt: now, suppressed: 0 });
  if (providerFailureLogState.size > 500) {
    const cutoff = now - PROVIDER_FAILURE_LOG_WINDOW_MS * 2;
    for (const [entryKey, entry] of providerFailureLogState) {
      if (entry.lastLoggedAt < cutoff) providerFailureLogState.delete(entryKey);
    }
    while (providerFailureLogState.size > 500) {
      const oldestKey = providerFailureLogState.keys().next().value;
      if (oldestKey === undefined) break;
      providerFailureLogState.delete(oldestKey);
    }
  }
  return { shouldLog: true, suppressedCount };
}

export function _resetProviderFailureLogState(): void {
  providerFailureLogState.clear();
}

function summarizeProviderFailure(error: unknown): { failureClass: string; statusCode?: number } {
  const message = error instanceof Error ? error.message : String(error);
  const statusMatch = message.match(/(?:status|HTTP)\s*[:=]?\s*(\d{3})/i);
  const statusCode = statusMatch ? Number(statusMatch[1]) : undefined;
  const failureClass = statusCode === 401 || statusCode === 403 ? 'authentication'
    : statusCode === 429 ? 'rate_limited'
    : statusCode && statusCode >= 500 ? 'provider_server_error'
    : /timeout|timed out|abort/i.test(message) ? 'timeout'
    : /network|fetch failed|econn|enotfound/i.test(message) ? 'network'
    : /not set|missing|not configured|invalid credential/i.test(message) ? 'configuration'
    : 'provider_error';
  return { failureClass, ...(statusCode ? { statusCode } : {}) };
}

// ===== CORE COMPLETION WITH FAILOVER =====

/**
 * Execute AI completion with:
 * - Provider fallback chain
 * - Automatic retries with exponential backoff
 * - Timeout handling
 * - Usage tracking (in-memory + DB)
 * - Error recovery
 */
function isNonRetryableProviderConfigurationError(message: string): boolean {
  return /(?:API[_ ]?KEY|API key|credential|endpoint).*(?:not set|missing|not configured|invalid|unavailable)|(?:not set|missing|not configured|invalid|unavailable).*(?:API[_ ]?KEY|API key|credential|endpoint)|\b(?:401|403)\b/i.test(message);
}

export async function executeAICompletion(
  request: AICompletionRequest,
  userId: string,
  action: string,
  options: AIProviderExecutionOptions = {}
): Promise<AICompletionResult> {
  const requestedProvider = request.config?.provider;
  let config: AIProviderConfig = {
    ...DEFAULT_CONFIG,
    ...request.config,
    provider: requestedProvider || DEFAULT_CONFIG.provider,
  };
  let requestCredential = options.credential;
  let requestCredentialSource: AIUsageCredentialSource = options.credentialSource || 'unknown';

  // ── Phase 7 — Consent enforcement for AI processing ────────────
  // Check the initiating user's ai_processing consent before sending
  // any prompts or user data to an AI provider. Fail-closed: if consent
  // is absent, declined, withdrawn, or cannot be retrieved, the AI call
  // is blocked. No credit deduction occurs for blocked calls.
  // This is the central boundary — all AI calls through executeAICompletion
  // are covered, including background jobs and internal service calls.
  try {
    const aiConsentGranted = await hasConsent(userId, 'ai_processing');
    if (!aiConsentGranted) {
      return {
        success: false,
        content: '',
        provider: config.provider || 'z-ai',
        model: config.model || 'unknown',
        tokensUsed: 0,
        latencyMs: 0,
        retries: 0,
        error: 'AI processing consent is not granted. Please grant AI processing consent in Privacy Settings to use AI-powered features.',
        errorCode: AI_CONSENT_REQUIRED_CODE,
      };
    }
  } catch (consentErr) {
    // Fail-closed: if consent check itself fails, block the AI call
    return {
      success: false,
      content: '',
      provider: config.provider || 'z-ai',
      model: config.model || 'unknown',
      tokensUsed: 0,
      latencyMs: 0,
      retries: 0,
      error: `AI processing consent check failed: ${sanitizeProviderDiagnostic(consentErr instanceof Error ? consentErr.message : 'unknown error')}`,
      errorCode: AI_CONSENT_REQUIRED_CODE,
    };
  }

  // Resolve omitted provider calls through the user's explicit account
  // preference. Managed mode remains the backwards-compatible platform
  // default; BYOK mode resolves only the user's own validated credential.
  // This is intentionally separate from product-action credits: those are
  // enforced by their existing action gates, not treated as token balance.
  if (!requestedProvider && !requestCredential) {
    try {
      const { resolveDefaultAIProvider } = await import('@/lib/ai/user-ai-provider-service');
      const resolved = await resolveDefaultAIProvider(userId);
      config = {
        ...config,
        provider: resolved.provider,
        model: request.config?.model || resolved.model || config.model,
      };
      requestCredential = resolved.credential;
      requestCredentialSource = resolved.source === 'user' ? 'byok' : 'managed';
    } catch (routingError) {
      const error = sanitizeProviderDiagnostic(
        routingError instanceof Error ? routingError.message : 'Unable to resolve the configured AI provider'
      );
      return {
        success: false,
        content: '',
        provider: config.provider || 'z-ai',
        model: config.model || 'unknown',
        tokensUsed: 0,
        latencyMs: 0,
        retries: 0,
        error,
      };
    }
  }

  const runtimeConfig: ProviderRuntimeConfig = { ...config, credential: requestCredential };
  const invocationId = randomUUID();
  // Resolve the governance org once per invocation: budget checks and
  // org-attributed usage events both key off the caller's workspace.
  const budgetOrgId = await resolveUserPrimaryOrgId(userId);

  // ── Phase 26 v2 — provider routing (strict) ──
  // When a provider is EXPLICITLY configured, it is the ONLY provider
  // attempted. No silent fallback to Z-AI (per user spec Part 3:
  //   "If a workflow says GPT → it must actually call GPT."
  //   "The selected model must determine the real API invocation."
  //   "Do NOT merely echo the selected model in response metadata."
  // ). If the configured provider fails due to a missing API key, the
  // call surfaces the explicit error so the operator can fix the
  // configuration.
  //
  // When NO provider is configured (legacy callers that pass
  // `config.provider = undefined`), the env-driven fallback chain
  // remains available — this preserves backwards compatibility for
  // callers that just want "best available provider".
  const envChain = getFallbackChain();
  const configured = config.provider;
  let chain: ProviderType[];
  if (configured) {
    if (!PROVIDER_CALL_MAP[configured]) {
      return {
        success: false,
        content: '',
        provider: configured,
        model: config.model || 'unknown',
        tokensUsed: 0,
        latencyMs: 0,
        retries: 0,
        error: `Unknown AI provider "${configured}" — supported: ${Object.keys(PROVIDER_CALL_MAP).join(', ')}`,
      };
    }
    // Phase 26 v2 STRICT mode: explicit provider = single-provider chain.
    // chain = [configured, ...envChain.filter((p) => p !== configured)];  // OLD (silent fallback)
    chain = [configured];
  } else {
    chain = envChain;
  }
  const maxRetries = config.retries ?? AI_CONFIG.maxRetries;
  let lastError: string = '';
  let lastErrorCode: string | undefined;
  let totalRetries = 0;

  // Try each provider in the fallback chain
  let lastProviderTried: ProviderType | null = null;
  for (const provider of chain) {
    const caller = PROVIDER_CALL_MAP[provider];
    if (!caller) continue;
    lastProviderTried = provider;

    // Resolve BYOK at the canonical execution boundary as well as in
    // orchestrator/agent callers. Older direct service callers otherwise
    // bypass saved credentials and could spend against a platform key even
    // when a user's BYOK row exists. The resolver is request-scoped; no
    // credential is ever written to process.env.
    let providerRuntimeConfig = runtimeConfig;
    let providerCredentialSource = requestCredentialSource;
    if (provider === 'z-ai' && !requestCredential) {
      providerCredentialSource = 'managed';
    }
    let credentialResolved = Boolean(requestCredential) || provider === 'z-ai';

    // Retry logic for each provider
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const startTime = Date.now();

      try {
        if (!credentialResolved) {
          const { resolveProviderApiKey } = await import('@/lib/ai/user-ai-provider-service');
          const resolved = await resolveProviderApiKey(userId, provider);
          providerRuntimeConfig = { ...config, credential: resolved.apiKey };
          providerCredentialSource = resolved.source === 'user' ? 'byok' : 'platform';
          credentialResolved = true;
        }

        // ── Pre-call AI budget gate (Mandate 5.3/5.5, fail-closed) ──
        // Runs per PROVIDER ATTEMPT — after credential resolution so the
        // funding source is known, and immediately before the billable
        // call so an exhausted budget can never be bypassed by a retry
        // or raced past by concurrent requests (managed spend reserves
        // its slot atomically inside this check).
        const budgetDecision = await assertAICallAllowed({
          userId,
          orgId: budgetOrgId,
          provider,
          model: config.model,
          credentialSource: providerCredentialSource,
          action,
          attempt: attempt + 1,
        });
        if (!budgetDecision.allowed) {
          throw new AIBudgetBlockedError(budgetDecision.code, budgetDecision.message);
        }

        // Phase 6 resilience: per-provider circuit breaker
        // Wraps the actual provider HTTP call so that when a provider is
        // consistently failing, the breaker opens and subsequent calls
        // short-circuit with BreakerOpenError instead of each one waiting
        // the full timeout. Prevents cascading latency when AI is down.
        const aiBreaker = getCircuitBreaker(`ai:${provider}`, {
          failureThreshold: Number(process.env.AI_BREAKER_FAILURE_THRESHOLD || 5),
          cooldownMs: Number(process.env.AI_BREAKER_COOLDOWN_MS || 30_000),
          timeoutMs: config.timeout || AI_CONFIG.defaultTimeout,
        });

        const timeoutMs = config.timeout || AI_CONFIG.defaultTimeout;
        const result = await aiBreaker.exec(() => {
          let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(
              () => reject(new Error(`Provider ${provider} timed out after ${timeoutMs}ms`)),
              timeoutMs
            );
          });
          return Promise.race([caller(request.messages, providerRuntimeConfig), timeout]).finally(() => {
            if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
          });
        });

        const latencyMs = Date.now() - startTime;

        // Validate response
        if (!result.content || result.content.trim().length === 0) {
          throw new Error(`Empty response from provider ${provider}`);
        }

        // Record successful usage
        await recordUsage({
          requestId: `${invocationId}:${provider}:${attempt + 1}`,
          userId,
          orgId: budgetOrgId,
          provider,
          model: result.model,
          action,
          credentialSource: providerCredentialSource,
          tokensUsed: result.tokensUsed,
          tokensEstimated: result.tokensEstimated === true,
          latencyMs,
          attempt: attempt + 1,
          success: true,
        });

        return {
          success: true,
          content: result.content,
          provider,
          model: result.model,
          tokensUsed: result.tokensUsed,
          latencyMs,
          retries: totalRetries,
        };
      } catch (error) {
        // Budget blocks are deterministic enforcement decisions, not
        // provider failures: the attempt made NO provider call, so no
        // usage event is recorded, no retry is counted, and the provider
        // is never retried past a hard limit.
        if (error instanceof AIBudgetBlockedError) {
          lastError = error.message;
          lastErrorCode = error.budgetCode;
          logWarn('AI call blocked by budget gate', { service: 'ai-provider' }, {
            provider,
            action,
            budgetCode: error.budgetCode,
            attempt: attempt + 1,
          });
          if (error.budgetCode.startsWith('AI_MANAGED_')) {
            // Managed-budget state is scope-wide (workspace/account).
            // Failing over to another platform-funded provider would
            // bypass the block, so the invocation fails closed here.
            return {
              success: false,
              content: '',
              provider,
              model: config.model || 'unknown',
              tokensUsed: 0,
              latencyMs: 0,
              retries: totalRetries,
              error: error.message,
              errorCode: error.budgetCode,
            };
          }
          // Per-provider workspace governance: skip to the next provider
          // in the fallback chain (each gets its own gate check).
          break;
        }
        lastError = sanitizeProviderDiagnostic(error instanceof Error ? error.message : 'Unknown error');
        const latencyMs = Date.now() - startTime;

        const failureSummary = summarizeProviderFailure(error);
        const failureLog = _takeProviderFailureLogSlot([
          provider,
          config.model || 'unknown',
          failureSummary.failureClass,
          failureSummary.statusCode ?? 'none',
        ].join(':'));
        if (failureLog.shouldLog) {
          logWarn('AI provider attempt failed', { service: 'ai-provider' }, {
            provider,
            model: config.model || 'unknown',
            action,
            attempt: attempt + 1,
            maxAttempts: maxRetries + 1,
            latencyMs,
            suppressedIdenticalFailures: failureLog.suppressedCount,
            ...failureSummary,
          });
        }

        // Record failed usage
        await recordUsage({
          requestId: `${invocationId}:${provider}:${attempt + 1}`,
          userId,
          orgId: budgetOrgId,
          provider,
          model: config.model || 'unknown',
          action,
          credentialSource: providerCredentialSource,
          tokensUsed: 0,
          latencyMs,
          attempt: attempt + 1,
          success: false,
        });

        // Phase 6 resilience: BreakerOpenError handling
        // If the per-provider circuit breaker is open, do NOT keep retrying
        // this provider — break out of the per-provider retry loop and
        // move on to the next provider in the fallback chain.
        if (error instanceof BreakerOpenError) {
          logWarn('AI provider circuit breaker is open; skipping retries', { service: 'ai-provider' }, {
            provider,
            retryAfterMs: error.retryAfterMs,
          });
          break;
        }

        // Missing/rejected credentials and endpoint configuration errors are
        // deterministic. Retrying them only adds latency and noisy logs.
        if (isNonRetryableProviderConfigurationError(lastError)) {
          console.warn(`[AIProvider] ${provider} configuration/authentication failed; retries skipped`);
          break;
        }

        // Count only actual retries, not the initial failed attempt.
        if (attempt < maxRetries) {
          totalRetries++;
          const backoffMs = Math.min(1000 * Math.pow(2, attempt), 10000);
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        }
      }
    }
  }

  // All providers failed
  // Workstream B §8 fix: preserve the configured provider in the
  // failure response. The previous code hardcoded `provider: 'z-ai`
  // here — which silently substituted Z-AI for the configured provider
  // in failure responses. This violated Workstream B §8: "If the user
  // selects Local, the workflow/agent MUST NOT silently execute
  // through Z-AI." Now we report the ACTUAL configured provider (or,
  // when no provider was configured, the last-tried provider from the
  // env-driven fallback chain).
  const reportProvider: ProviderType =
    (configured as ProviderType | undefined) ?? lastProviderTried ?? 'z-ai';
  return {
    success: false,
    content: '',
    provider: reportProvider,
    model: config.model || 'unknown',
    tokensUsed: 0,
    latencyMs: 0,
    retries: totalRetries,
    error: `All AI providers failed. Last error: ${lastError}`,
    errorCode: lastErrorCode,
  };
}

// ===== STREAMING COMPLETION (SSE) =====

/**
 * Execute streaming AI completion using ReadableStream for SSE.
 * Uses z-ai-web-dev-sdk for generation, then streams the result
 * in SSE format for real-time UI updates.
 */
export function executeAIStream(
  request: AICompletionRequest,
  userId: string,
  action: string
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let cancelled = false;

  return new ReadableStream({
    async start(controller) {
      try {
        // Execute the completion
        const result = await executeAICompletion(request, userId, action);

        if (!result.success || !result.content) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ error: result.error || 'AI generation failed', done: true })}\n\n`
            )
          );
          controller.close();
          return;
        }

        // Stream the response in chunks for real-time feel
        const content = result.content;
        const words = content.split(/(\s+)/);
        let accumulated = '';
        const chunkSize = 4;

        for (let i = 0; i < words.length; i++) {
          if (cancelled) break;

          accumulated += words[i];

          const isChunkBoundary = (i + 1) % chunkSize === 0;
          const isLast = i === words.length - 1;

          if (isChunkBoundary || isLast) {
            const chunk: AIStreamChunk = {
              content: accumulated,
              done: isLast,
              provider: result.provider,
            };
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)
            );

            accumulated = '';

            // Small delay for natural streaming feel
            await new Promise((resolve) => setTimeout(resolve, 18));
          }
        }

        // Send any remaining content
        if (accumulated.trim()) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ content: accumulated, done: true, provider: result.provider })}\n\n`)
          );
        }

        // Send final done event
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ done: true, content: '', provider: result.provider })}\n\n`)
        );
        controller.close();
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : 'Stream error';
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ error: errMsg, done: true })}\n\n`)
        );
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });
}

// ===== USAGE QUERIES =====

export function getAIUsageHistory(params: {
  userId?: string;
  action?: string;
  limit?: number;
  offset?: number;
}): AIUsageEntry[] {
  let results = [...usageStore];

  if (params.userId) {
    results = results.filter((e) => e.userId === params.userId);
  }
  if (params.action) {
    results = results.filter((e) => e.action === params.action);
  }

  const limit = params.limit || 50;
  const offset = params.offset || 0;
  return results.slice(offset, offset + limit);
}

export function getAIUsageSummary(userId: string): {
  totalCalls: number;
  totalTokens: number;
  avgLatencyMs: number;
  successRate: number;
  byAction: Record<string, { calls: number; tokens: number; avgLatency: number }>;
  byProvider: Record<string, { calls: number; tokens: number }>;
} {
  const userEntries = usageStore.filter((e) => e.userId === userId);
  const totalCalls = userEntries.length;
  const successCalls = userEntries.filter((e) => e.success).length;
  const totalTokens = userEntries.reduce((sum, e) => sum + e.tokensUsed, 0);
  const avgLatencyMs = totalCalls > 0 ? Math.round(userEntries.reduce((sum, e) => sum + e.latencyMs, 0) / totalCalls) : 0;

  const byAction: Record<string, { calls: number; tokens: number; avgLatency: number }> = {};
  const byProvider: Record<string, { calls: number; tokens: number }> = {};

  for (const entry of userEntries) {
    // By action
    if (!byAction[entry.action]) {
      byAction[entry.action] = { calls: 0, tokens: 0, avgLatency: 0 };
    }
    byAction[entry.action].calls++;
    byAction[entry.action].tokens += entry.tokensUsed;

    // By provider
    if (!byProvider[entry.provider]) {
      byProvider[entry.provider] = { calls: 0, tokens: 0 };
    }
    byProvider[entry.provider].calls++;
    byProvider[entry.provider].tokens += entry.tokensUsed;
  }

  // Calculate average latencies
  for (const action of Object.keys(byAction)) {
    const actionEntries = userEntries.filter((e) => e.action === action);
    byAction[action].avgLatency = actionEntries.length > 0
      ? Math.round(actionEntries.reduce((sum, e) => sum + e.latencyMs, 0) / actionEntries.length)
      : 0;
  }

  return {
    totalCalls,
    totalTokens,
    avgLatencyMs,
    successRate: totalCalls > 0 ? Math.round((successCalls / totalCalls) * 100) : 0,
    byAction,
    byProvider,
  };
}

// ===== CANCELLATION TOKENS (in-memory) =====

const cancellationTokens = new Map<string, boolean>();

export function setCancelToken(sessionId: string): void {
  cancellationTokens.set(sessionId, true);
}

export function isCancelled(sessionId: string): boolean {
  return cancellationTokens.get(sessionId) === true;
}

export function clearCancelToken(sessionId: string): void {
  cancellationTokens.delete(sessionId);
}

// ===== INITIALIZATION =====

export async function initializeAIProviders(): Promise<{
  available: ProviderType[];
  primary: ProviderType;
}> {
  const chain = getFallbackChain();

  // Test primary provider
  try {
    const zai = await ZAI.create();
    if (zai) {
      console.log('[AIProvider] Primary provider (z-ai) available');
    }
  } catch (error) {
    console.error('[AIProvider] Primary provider test failed:', error);
  }

  // Log which providers are available
  const availableKeys = {
    openai: !!(process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim()),
    anthropic: !!(process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim()),
    openrouter: !!(process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY.trim()),
    local: !!(process.env.AI_LOCAL_ENDPOINT && process.env.AI_LOCAL_ENDPOINT.trim()),
  };

  console.log('[AIProvider] Provider availability:', { 'z-ai': true, ...availableKeys });
  console.log('[AIProvider] Fallback chain:', chain.join(' → '));

  return {
    available: chain,
    primary: chain[0] || 'z-ai',
  };
}
