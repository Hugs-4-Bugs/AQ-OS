import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockUpdate = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({
  db: { modelInvocation: { update: mockUpdate } },
}));

import { failInvocation } from '@/lib/model-invocation';

describe('model invocation failure storage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdate.mockResolvedValue({});
  });

  it.each([
    ['HTTP 401: Bearer provider-secret and raw response body', 'provider_authentication'],
    ['HTTP 429: rate limit response with customer payload', 'provider_rate_limited'],
    ['HTTP 503: upstream response body', 'provider_server_error'],
    ['Provider timed out after 15000ms', 'provider_timeout'],
    ['fetch failed ECONNRESET', 'provider_network_error'],
    ['OPENAI_API_KEY is not configured', 'provider_configuration_error'],
    ['unclassified upstream failure with private body', 'provider_error'],
  ])('stores only a bounded failure code for %s', async (rawError, expectedCode) => {
    await failInvocation('invocation-1', rawError);

    const data = mockUpdate.mock.calls[0][0].data;
    expect(data.error).toBe(expectedCode);
    expect(data.error).not.toContain('provider-secret');
    expect(data.error).not.toContain('private body');
  });
});
