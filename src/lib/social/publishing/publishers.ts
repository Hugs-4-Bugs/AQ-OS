// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Social Publishers: LinkedIn + Instagram (W4-A)
//
// The REAL authorized-provider publish adapters behind the governed
// execution choke point (executeExternalAction). Capability matrix
// (honest, per provider public surface):
//
//   linkedin  + publish  → Posts API (w_member_social) — IMPLEMENTED
//   instagram + publish  → Content Publishing API (image or carousel
//                          required by the platform) — IMPLEMENTED
//   linkedin  + message  → Messaging API is a partner-only program
//                          → governed refusal (no public grant)
//   instagram + message  → Messaging API (Messenger Platform) requires
//                          partner approval → governed refusal
//   *         + follow   → no public follow API on either platform
//                          → governed refusal
//
// All HTTP goes through the injected FetchLike (tests mock it; live
// runs use global fetch). LIVE VERIFICATION of these endpoints is an
// EXTERNAL DEPENDENCY: provider app approval (see provider-config.ts).
// ═══════════════════════════════════════════════════════════════════

import {
  resolveProviderConfig,
} from '@/lib/social/publishing/provider-config';
import { isTokenExpired, type FetchLike, type ProviderTokenBundle } from '@/lib/social/publishing/oauth';

export type PublishDeliveryStatus = 'sent' | 'failed' | 'refused';

export type PublishErrorCategory =
  | 'auth_failure'
  | 'rate_limit'
  | 'network_error'
  | 'content_rejected'
  | 'provider_error'
  | 'approval_required'
  | 'unknown';

export interface PublishResult {
  status: PublishDeliveryStatus;
  providerMessageId: string | null;
  deliveryStatus: string; // MessageDelivery-compatible status
  errorCategory: PublishErrorCategory | null;
  retryable: boolean;
  detail: string;
}

export const LINKEDIN_MESSAGING_BLOCKER =
  'LinkedIn direct messaging is only available through the LinkedIn Messaging partner program — no public API grant exists for this product. Draft approval + manual hand-off remains the supported messaging workflow.';

export const INSTAGRAM_MESSAGING_BLOCKER =
  'Instagram direct messaging requires the Messenger Platform / Instagram Messaging API with app review and a Business conversation — no such grant exists for this product. Draft approval + manual hand-off remains the supported messaging workflow.';

export const SOCIAL_FOLLOW_BLOCKER =
  'Neither LinkedIn nor Instagram exposes a public follow API. Draft approval + manual hand-off remains the supported follow workflow.';

export const INSTAGRAM_MEDIA_REQUIRED_BLOCKER =
  'Instagram posts require media (image or carousel) via the Content Publishing API — a text-only draft cannot be published. Attach a mediaUrl to the external action request.';

function ok(providerMessageId: string): PublishResult {
  return {
    status: 'sent',
    providerMessageId,
    deliveryStatus: 'sent',
    errorCategory: null,
    retryable: false,
    detail: 'Published via the provider API.',
  };
}

function failure(
  status: number | null,
  detail: string,
  fallbackCategory: PublishErrorCategory
): PublishResult {
  let errorCategory: PublishErrorCategory = fallbackCategory;
  let retryable = false;
  if (status !== null) {
    if (status === 401 || status === 403) errorCategory = 'auth_failure';
    else if (status === 429) {
      errorCategory = 'rate_limit';
      retryable = true;
    } else if (status >= 500) {
      errorCategory = 'provider_error';
      retryable = true;
    } else if (status === 400 || status === 422) errorCategory = 'content_rejected';
  }
  return {
    status: 'failed',
    providerMessageId: null,
    deliveryStatus: 'failed',
    errorCategory,
    retryable,
    detail,
  };
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

// ── LinkedIn Posts API ──────────────────────────────────────────────

/**
 * Publish text commentary as a LinkedIn member post via the Posts API
 * (POST /rest/posts, author urn:li:person:{sub}, Bearer token).
 * The post URN arrives in the `x-restli-id` response header.
 */
export async function publishToLinkedIn(params: {
  bundle: ProviderTokenBundle;
  text: string;
  fetchImpl?: FetchLike;
}): Promise<PublishResult> {
  const availability = resolveProviderConfig('linkedin');
  if (!availability.configured || !availability.config) {
    return {
      status: 'refused',
      providerMessageId: null,
      deliveryStatus: 'refused',
      errorCategory: 'approval_required',
      retryable: false,
      detail: availability.blocker ?? 'LinkedIn provider not configured.',
    };
  }
  const config = availability.config;
  if (!params.bundle.providerSubjectId) {
    return failure(
      null,
      'LinkedIn token bundle has no author subject (sub) — reconnect the account.',
      'auth_failure'
    );
  }
  const fetchImpl = params.fetchImpl ?? (fetch as FetchLike);
  let response: Response;
  try {
    response = await fetchImpl(`${config.apiBaseUrl}/rest/posts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.bundle.accessToken}`,
        'Content-Type': 'application/json',
        'X-Restli-Protocol-Version': '2.0.0',
        'LinkedIn-Version': config.apiVersion,
      },
      body: JSON.stringify({
        author: `urn:li:person:${params.bundle.providerSubjectId}`,
        commentary: params.text,
        visibility: 'PUBLIC',
        lifecycleState: 'PUBLISHED',
        isReshareDisabledByAuthor: false,
        distribution: {
          feedDistribution: 'MAIN_FEED',
          targetEntities: [],
          thirdPartyDistributionChannels: [],
        },
      }),
    });
  } catch (error) {
    return failure(
      null,
      `LinkedIn posts endpoint unreachable: ${error instanceof Error ? error.message : 'network error'}`,
      'network_error'
    );
  }
  if (response.ok || response.status === 201) {
    const headerId = response.headers?.get?.('x-restli-id');
    const body = await readJson(response);
    const bodyId =
      typeof body.id === 'string'
        ? body.id
        : typeof (body as { value?: unknown }).value === 'string'
          ? ((body as { value: string }).value as string)
          : null;
    const providerMessageId = headerId ?? bodyId;
    if (!providerMessageId) {
      return failure(
        response.status,
        'LinkedIn accepted the post but returned no post URN — delivery status could not be tracked.',
        'provider_error'
      );
    }
    return ok(providerMessageId);
  }
  const json = await readJson(response);
  return failure(
    response.status,
    `LinkedIn publish failed (${response.status}): ${String(json.message ?? 'unknown error')}`,
    'provider_error'
  );
}

// ── Instagram Content Publishing API ────────────────────────────────

/**
 * Two-step Instagram publish: create a media container (image +
 * caption) then publish it. Text-only posts are impossible on the
 * platform — the caller enforces mediaUrl beforehand (see
 * INSTAGRAM_MEDIA_REQUIRED_BLOCKER).
 */
export async function publishToInstagram(params: {
  bundle: ProviderTokenBundle;
  caption: string;
  mediaUrl: string;
  fetchImpl?: FetchLike;
}): Promise<PublishResult> {
  const availability = resolveProviderConfig('instagram');
  if (!availability.configured || !availability.config) {
    return {
      status: 'refused',
      providerMessageId: null,
      deliveryStatus: 'refused',
      errorCategory: 'approval_required',
      retryable: false,
      detail: availability.blocker ?? 'Instagram provider not configured.',
    };
  }
  const config = availability.config;
  if (!params.bundle.providerSubjectId) {
    return failure(
      null,
      'Instagram token bundle has no IG user id — reconnect the account.',
      'auth_failure'
    );
  }
  const fetchImpl = params.fetchImpl ?? (fetch as FetchLike);
  const igUserId = params.bundle.providerSubjectId;

  // Step 1: create the media container.
  let createResponse: Response;
  try {
    createResponse = await fetchImpl(`${config.apiBaseUrl}/${igUserId}/media`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        image_url: params.mediaUrl,
        caption: params.caption,
        access_token: params.bundle.accessToken,
      }),
    });
  } catch (error) {
    return failure(
      null,
      `Instagram media container endpoint unreachable: ${error instanceof Error ? error.message : 'network error'}`,
      'network_error'
    );
  }
  const createJson = await readJson(createResponse);
  if (!createResponse.ok) {
    return failure(
      createResponse.status,
      `Instagram media container creation failed (${createResponse.status}): ${String(createJson.error_message ?? 'unknown error')}`,
      'provider_error'
    );
  }
  const creationId = typeof createJson.id === 'string' ? createJson.id : null;
  if (!creationId) {
    return failure(
      createResponse.status,
      'Instagram media container creation returned no creation id.',
      'provider_error'
    );
  }

  // Step 2: publish the container.
  let publishResponse: Response;
  try {
    publishResponse = await fetchImpl(`${config.apiBaseUrl}/${igUserId}/media_publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        creation_id: creationId,
        access_token: params.bundle.accessToken,
      }),
    });
  } catch (error) {
    return failure(
      null,
      `Instagram publish endpoint unreachable: ${error instanceof Error ? error.message : 'network error'}`,
      'network_error'
    );
  }
  if (publishResponse.ok) {
    const publishJson = await readJson(publishResponse);
    const mediaId = typeof publishJson.id === 'string' ? publishJson.id : null;
    if (!mediaId) {
      return failure(
        publishResponse.status,
        'Instagram published but returned no media id — delivery status could not be tracked.',
        'provider_error'
      );
    }
    return ok(mediaId);
  }
  const publishJson = await readJson(publishResponse);
  return failure(
    publishResponse.status,
    `Instagram publish failed (${publishResponse.status}): ${String(publishJson.error_message ?? 'unknown error')}`,
    'provider_error'
  );
}

// ── Governed dispatch (capability matrix + token expiry) ───────────

export interface DispatchPublishParams {
  actionType: string;
  platform: string;
  bundle: ProviderTokenBundle;
  content: string;
  mediaUrl?: string | null;
  fetchImpl?: FetchLike;
}

/**
 * The capability-matrix dispatch used by the execution choke point.
 * Refusals (status 'refused') are the honest governed refusals for
 * action types whose provider path is partner-only or nonexistent.
 */
export async function dispatchPublish(params: DispatchPublishParams): Promise<PublishResult> {
  if (params.actionType !== 'publish') {
    if (params.actionType === 'message') {
      return {
        status: 'refused',
        providerMessageId: null,
        deliveryStatus: 'refused',
        errorCategory: 'approval_required',
        retryable: false,
        detail:
          params.platform === 'linkedin'
            ? LINKEDIN_MESSAGING_BLOCKER
            : INSTAGRAM_MESSAGING_BLOCKER,
      };
    }
    return {
      status: 'refused',
      providerMessageId: null,
      deliveryStatus: 'refused',
      errorCategory: 'approval_required',
      retryable: false,
      detail: SOCIAL_FOLLOW_BLOCKER,
    };
  }
  if (isTokenExpired(params.bundle)) {
    return failure(null, 'Provider token expired — refresh or reconnect the account.', 'auth_failure');
  }
  if (params.platform === 'linkedin') {
    return publishToLinkedIn({
      bundle: params.bundle,
      text: params.content,
      fetchImpl: params.fetchImpl,
    });
  }
  if (params.platform === 'instagram') {
    if (!params.mediaUrl) {
      return {
        status: 'refused',
        providerMessageId: null,
        deliveryStatus: 'refused',
        errorCategory: 'content_rejected',
        retryable: false,
        detail: INSTAGRAM_MEDIA_REQUIRED_BLOCKER,
      };
    }
    return publishToInstagram({
      bundle: params.bundle,
      caption: params.content,
      mediaUrl: params.mediaUrl,
      fetchImpl: params.fetchImpl,
    });
  }
  return failure(null, `Unsupported publishing platform: ${params.platform}.`, 'unknown');
}
