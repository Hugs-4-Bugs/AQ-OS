// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — AI Provider Validate (Workstream B — Decisions 2+5)
//
// POST /api/integrations/ai-providers/validate
//   Body: { provider: string }
//
// Tests the user's stored credential by performing a real provider
// model-list call (live discovery) or, for providers that don't expose
// a list endpoint, by making a minimal "ping" completion request.
//
// Side effects:
//   · Persists discovered models to the DiscoveredModel table (per
//     user, per provider, with full capability metadata).
//   · On credential failure (401/403/429/5xx): marks the
//     UserAIProvider row as 'invalid' + records lastValidationError
//     (with the failure category so the UI can render the right badge).
//   · On success: marks the UserAIProvider row as 'active' + lastValidatedAt.
//
// Response shape:
// {
//   provider: string,
//   valid: boolean,
//   source: 'user' | 'platform' | 'none',
//   failureCategory?: 'credential_rejected' | 'rate_limited' |
//                      'provider_unavailable' | 'network' |
//                      'credential_unavailable' | null,
//   models: DiscoveredModelInfo[],    // normalized + persisted
//   message: string,
//   error?: string
// }
//
// Security:
//   · Auth required
//   · The decrypted key never leaves the server (resolved via
//     resolveProviderApiKey, used only for the API call)
//   · Per-user isolation enforced throughout
//   · lastValidationError is capped at 500 chars (no full provider
//     error body, which may include request echo)
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import {
  resolveProviderApiKeyForValidation,
  markProviderValidated,
  markProviderInvalid,
} from '@/lib/ai/user-ai-provider-service';
import {
  discoverModelsForProvider,
  type DiscoveredModelInfo,
} from '@/lib/ai/model-discovery';
import { providerSupportsLiveDiscovery } from '@/lib/ai/model-catalog';
import { executeAICompletion, type ProviderType } from '@/lib/ai/ai-provider';
import { readZaiGatewayConfigStatus } from '@/lib/ai/zai-gateway-config';
import { sanitizeProviderDiagnostic } from '@/lib/ai/provider-secret-redaction';

export const dynamic = 'force-dynamic';

type FailureCategory =
  | 'credential_rejected'   // HTTP 401/403 — provider rejected the key
  | 'rate_limited'          // HTTP 429 — too many requests
  | 'provider_unavailable'  // HTTP 5xx — provider down
  | 'network'               // fetch error / timeout — unreachable
  | 'credential_unavailable' // no user credential AND no platform env var
  | 'unknown';

interface ValidateResponse {
  provider: string;
  valid: boolean;
  source: 'user' | 'platform' | 'none';
  failureCategory: FailureCategory | null;
  models: DiscoveredModelInfo[];
  exercisedCredential?: boolean;
  message: string;
  error?: string;
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const provider = body.provider as string | undefined;
    if (!provider) {
      return NextResponse.json({ error: 'provider is required' }, { status: 400 });
    }

    const supportedProviders = ['z-ai', 'openai', 'anthropic', 'openrouter', 'gemini', 'deepseek', 'local'];
    if (!supportedProviders.includes(provider)) {
      return NextResponse.json({ error: 'Unsupported provider' }, { status: 400 });
    }

    // Z-AI is a platform SDK gateway, not a conventional API-key provider.
    let source: 'user' | 'platform' = 'platform';
    let apiKey: string | null = null;
    let credentialVersion: string | undefined;
    if (provider === 'z-ai') {
      const gateway = readZaiGatewayConfigStatus();
      if (!gateway.resolved || !gateway.hasToken) {
        const message = gateway.resolved
          ? 'Z-AI gateway config is missing the required token field'
          : gateway.reason || 'Z-AI gateway config unavailable';
        const response: ValidateResponse = {
          provider, valid: false, source: 'none',
          failureCategory: 'credential_unavailable', models: [],
          message: 'Z-AI gateway is not configured',
          error: message,
        };
        return NextResponse.json(response, { status: 200 });
      }
    } else {
      try {
        const resolved = await resolveProviderApiKeyForValidation(user.id, provider);
        apiKey = resolved.apiKey;
        source = resolved.source;
        credentialVersion = resolved.credentialVersion;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const resp: ValidateResponse = {
          provider, valid: false, source: 'none',
          failureCategory: 'credential_unavailable', models: [],
          message: `No credential available for ${provider}`,
          error: sanitizeProviderDiagnostic(msg),
        };
        return NextResponse.json(resp, { status: 200 });
      }
    }

    // Model catalog presence is not validation: catalog-only providers must
    // pass one real, minimal completion before the credential is marked valid.
    const discovery = await discoverModelsForProvider({
      userId: user.id,
      provider,
      validateSavedCredential: true,
    });
    let valid = discovery.source === 'live' && discovery.models.length > 0;
    let exercisedCredential = discovery.exercisedCredential;
    let failureCategory: FailureCategory | null = null;
    let errorMessage: string | null = discovery.error ?? null;
    let validationBlocked = false;

    if (discovery.source === 'catalog' && discovery.models.length > 0) {
      let model: string | undefined;
      if (provider === 'z-ai') {
        model = process.env.ZAI_MODEL || 'glm-4.6';
      } else {
        const row = await db.userAIProvider.findUnique({
          where: { userId_provider: { userId: user.id, provider } },
          select: { modelPreferences: true },
        });
        let preferences: { defaultModel?: string } = {};
        try {
          preferences = row?.modelPreferences ? JSON.parse(row.modelPreferences) : {};
        } catch {
          preferences = {};
        }
        if (provider === 'anthropic') {
          model = preferences.defaultModel || process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-20250514';
        } else if (provider === 'local') {
          model = preferences.defaultModel || process.env.AI_LOCAL_MODEL || undefined;
        }
      }

      if (!model) {
        validationBlocked = true;
        failureCategory = 'unknown';
        errorMessage = 'Set AI_LOCAL_MODEL or the local provider model preference before validating this endpoint.';
      } else {
        const ping = await executeAICompletion({
          messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
          config: {
            provider: provider as ProviderType,
            model,
            maxTokens: 8,
            temperature: 0,
            timeout: 15000,
            retries: 0,
          },
        }, user.id, 'provider_validation',
        apiKey && provider !== 'z-ai' ? { credential: apiKey } : undefined);

        exercisedCredential = !/consent/i.test(ping.error || '');
        valid = ping.success && ping.content.trim().length > 0;
        if (!valid) {
          errorMessage = ping.error || 'Provider validation completion returned no content';
          validationBlocked = /consent/i.test(errorMessage);
        }
      }
    }

    if (!valid && errorMessage && !failureCategory) {
      const err = errorMessage.toLowerCase();
      if (/401|403|rejected|invalid api key|unauthorized/.test(err)) {
        failureCategory = 'credential_rejected';
      } else if (/429|rate limit/.test(err)) {
        failureCategory = 'rate_limited';
      } else if (/5\d\d|server error|unavailable|internal/.test(err)) {
        failureCategory = 'provider_unavailable';
      } else if (/network|timeout|unreachable|abort/.test(err)) {
        failureCategory = 'network';
      } else {
        failureCategory = 'unknown';
      }
    }

    if (providerSupportsLiveDiscovery(provider) && discovery.source === 'live' && discovery.models.length === 0 && !failureCategory) {
      valid = false;
      failureCategory = 'unknown';
      errorMessage = `Live discovery returned 0 models for ${provider}`;
    }

    // Step 4 — persist UserAIProvider status update (when user-scoped).
    if (source === 'user') {
      if (valid) {
        await markProviderValidated({ userId: user.id, provider, credentialVersion });
      } else if (!validationBlocked) {
        await markProviderInvalid({
          userId: user.id,
          provider,
          error: errorMessage || 'Validation failed',
          credentialVersion,
        });
      }
    }

    // Step 5 — build response.
    const response: ValidateResponse = {
      provider,
      valid,
      source,
      failureCategory,
      exercisedCredential,
      models: valid ? discovery.models : [],
      message: valid
        ? discovery.message
        : `${provider} validation failed${failureCategory ? ` (${failureCategory})` : ''}`,
      ...(errorMessage ? { error: sanitizeProviderDiagnostic(errorMessage) } : {}),
    };

    return NextResponse.json(response, { status: 200 });
  });
}
