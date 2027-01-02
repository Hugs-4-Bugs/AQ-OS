// ═══════════════════════════════════════════════════════════════════
// Unit Tests: Apollo discovery source (src/lib/lead-discovery/source-adapters.ts)
//
// *** MOCKED PROVIDER TESTS — the network is fully mocked. ***
// These tests verify request construction, response normalization,
// pagination, dedup-relevant fields and error classification against
// the documented Apollo.io Organization Search API contract
// (POST https://api.apollo.io/api/v1/mixed_companies/search,
//  X-Api-Key header, pagination{page,per_page,total_pages}).
// They do NOT claim the Apollo provider is operational — live
// verification requires a real APOLLO_API_KEY and is reported
// separately.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));
vi.stubGlobal('fetch', mockFetch);

describe('apollo source adapter (MOCKED provider tests)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.APOLLO_API_KEY = 'test-apollo-key';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  async function load() {
    vi.resetModules();
    return import('@/lib/lead-discovery/source-adapters');
  }

  function apolloPage(orgs: object[], pagination = { page: 1, per_page: 10, total_entries: orgs.length, total_pages: 1 }) {
    return { organizations: orgs, pagination };
  }

  it('returns not_configured with setup instructions when APOLLO_API_KEY is missing', async () => {
    delete process.env.APOLLO_API_KEY;
    const { searchApollo } = await load();
    const result = await searchApollo('restaurants', 'Mumbai', 10);
    expect(result.leads).toHaveLength(0);
    expect(result.error?.kind).toBe('not_configured');
    expect(result.error?.message).toContain('APOLLO_API_KEY');
  });

  it('builds the documented request: POST /api/v1/mixed_companies/search with X-Api-Key, keyword tags and location', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify(apolloPage([])), { status: 200 })
    );
    const { searchApollo } = await load();
    await searchApollo('dental clinics', 'Hyderabad', 10);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.apollo.io/api/v1/mixed_companies/search');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Api-Key']).toBe('test-apollo-key');
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['Cache-Control']).toBe('no-cache');
    const body = JSON.parse(init.body as string);
    expect(body['q_organization_keyword_tags[]']).toEqual(['dental clinics']);
    expect(body['organization_locations[]']).toEqual(['Hyderabad']);
    expect(body.per_page).toBe(10);
    expect(body.page).toBe(1);
  });

  it('normalizes Apollo organizations to DiscoveredLead with provenance', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify(
          apolloPage([
            {
              id: '615d029256de500001bdb460',
              name: 'Nikkei Asia',
              website_url: 'http://www.nikkei.com',
              phone: '+81 576-95-0781',
              linkedin_url: 'http://www.linkedin.com/company/nikkeiasia',
              primary_domain: 'nikkei.com',
              city: 'Tokyo',
              state: null,
              country: 'Japan',
              estimated_num_employees: 1200,
            },
          ])
        ),
        { status: 200 }
      )
    );
    const { searchApollo } = await load();
    const result = await searchApollo('media', 'Japan', 10);

    expect(result.error).toBeUndefined();
    expect(result.leads).toHaveLength(1);
    const lead = result.leads[0];
    expect(lead.businessName).toBe('Nikkei Asia');
    expect(lead.website).toBe('http://www.nikkei.com');
    expect(lead.phone).toBe('+81 576-95-0781');
    expect(lead.linkedin).toBe('http://www.linkedin.com/company/nikkeiasia');
    expect(lead.source).toBe('apollo');
    expect(lead.sourceUrl).toBe('http://www.linkedin.com/company/nikkeiasia');
    expect(lead.employeeCount).toBe(1200);
    expect(lead.city).toBe('Tokyo');
    expect(lead.country).toBe('Japan');
  });

  it('classifies HTTP 401 as not_configured (invalid key) with regeneration guidance', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{"message":"Invalid api key"}', { status: 401 }));
    const { searchApollo } = await load();
    const result = await searchApollo('x', 'y', 5);
    expect(result.error?.kind).toBe('not_configured');
    expect(result.error?.message).toContain('401');
  });

  it('classifies HTTP 403 as api_error (scoped key / plan limits)', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{"message":"Forbidden"}', { status: 403 }));
    const { searchApollo } = await load();
    const result = await searchApollo('x', 'y', 5);
    expect(result.error?.kind).toBe('api_error');
    expect(result.error?.message).toContain('403');
  });

  it('classifies HTTP 429 as rate_limited with a retry window', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('too many requests', { status: 429, headers: { 'retry-after': '120' } })
    );
    const { searchApollo } = await load();
    const result = await searchApollo('x', 'y', 5);
    expect(result.error?.kind).toBe('rate_limited');
    expect(result.error?.retryAfterMinutes).toBeGreaterThanOrEqual(1);
  });

  it('reports no_results honestly when Apollo returns zero organizations', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify(apolloPage([])), { status: 200 })
    );
    const { searchApollo } = await load();
    const result = await searchApollo('nonexistent-niche-xyz', 'Nowhere', 10);
    expect(result.leads).toHaveLength(0);
    expect(result.error?.kind).toBe('no_results');
  });

  it('paginates within limits: stops at total_pages and respects maxResults', async () => {
    const org = (i: number) => ({ id: `org-${i}`, name: `Company ${i}`, website_url: `https://c${i}.example.com` });
    mockFetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify(apolloPage(Array.from({ length: 2 }, (_, i) => org(i)), { page: 1, per_page: 2, total_entries: 3, total_pages: 2 })), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(apolloPage([org(2)], { page: 2, per_page: 2, total_entries: 3, total_pages: 2 })), { status: 200 })
      );
    const { searchApollo } = await load();
    const result = await searchApollo('shops', 'Berlin', 3);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(result.leads).toHaveLength(3);
    expect(result.leads.map((l) => l.businessName)).toEqual(['Company 0', 'Company 1', 'Company 2']);
  });

  it('never fabricates: network failure surfaces as api_error with zero leads kept honest', async () => {
    mockFetch.mockRejectedValueOnce(new Error('network down'));
    const { searchApollo } = await load();
    const result = await searchApollo('x', 'y', 10);
    expect(result.leads).toHaveLength(0);
    expect(result.error?.kind).toBe('api_error');
    expect(result.error?.message).toContain('network down');
  });

  it('is reachable through runSourceAdapter("apollo")', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify(apolloPage([{ id: 'a1', name: 'ViaRouter Inc', website_url: 'https://via.example.com' }])), { status: 200 })
    );
    const { runSourceAdapter } = await load();
    const result = await runSourceAdapter('apollo', 'saas', 'India', 10);
    expect(result.leads[0]?.businessName).toBe('ViaRouter Inc');
    expect(result.leads[0]?.source).toBe('apollo');
  });
});

// ── Registry integration (no network at all) ─────────────────────

describe('apollo source registry entry', () => {
  it('is present, first in the registry, and reports configuration status with setup instructions', async () => {
    const { DISCOVERY_SOURCE_REGISTRY, getSourceStatusInfo } = await import('@/lib/lead-discovery/source-registry');
    const first = DISCOVERY_SOURCE_REGISTRY[0];
    expect(first.id).toBe('apollo');
    expect(first.label.toLowerCase()).toContain('primary');
    expect(first.requiredEnvVars.map((v) => v.name)).toContain('APOLLO_API_KEY');
    expect(first.signupUrl).toContain('apollo.io');

    const savedKey = process.env.APOLLO_API_KEY;
    delete process.env.APOLLO_API_KEY;
    const unconfigured = getSourceStatusInfo('apollo');
    expect(unconfigured.status).toBe('not_configured');
    expect(unconfigured.configMessage).toContain('APOLLO_API_KEY');

    process.env.APOLLO_API_KEY = savedKey ?? 'registry-check-key';
    const configured = getSourceStatusInfo('apollo');
    expect(configured.status).toBe('connected');
    expect(configured.configMessage).toBe('');
    if (savedKey === undefined) delete process.env.APOLLO_API_KEY;
  });
});
