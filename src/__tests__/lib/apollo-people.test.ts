// ═══════════════════════════════════════════════════════════════════
// Unit Tests: Apollo people search / enrichment / key validation (#190)
//
// *** MOCKED PROVIDER TESTS — the network is fully mocked. ***
// Request construction, normalization, pagination, provider error
// classification and the EMAIL HONESTY rule (search results never
// contain actual emails — only hints) are verified against the
// documented Apollo.io API contract. These do NOT claim the Apollo
// provider is operational; live verification requires a real
// APOLLO_API_KEY and is reported separately.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));
vi.stubGlobal('fetch', mockFetch);

vi.mock('@/lib/db', () => ({
  db: {
    providerUsageEvent: {
      create: vi.fn(async () => ({})),
    },
  },
}));

import {
  searchApolloPeople,
  enrichApolloOrganization,
  validateApolloApiKey,
  apolloPeopleToDiscoveredLeads,
} from '@/lib/lead-discovery/apollo-people';

const ORIGINAL_ENV = { ...process.env };

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

function person(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'apollo-person-1',
    first_name: 'Elena',
    last_name_obfuscated: 'Mo***s',
    title: 'Director of Sales',
    has_email: true,
    email_status: 'verified',
    linkedin_url: 'https://linkedin.com/in/elena',
    organization: {
      name: 'Northwind Systems',
      website_url: 'https://northwind.example',
      linkedin_url: 'https://linkedin.com/company/northwind',
      primary_domain: 'northwind.example',
      city: 'Berlin',
      country: 'Germany',
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.APOLLO_API_KEY = 'test-apollo-key';
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('searchApolloPeople (MOCKED provider tests)', () => {
  it('refuses honestly when APOLLO_API_KEY is not configured', async () => {
    delete process.env.APOLLO_API_KEY;
    const res = await searchApolloPeople({ titles: 'sales director' });
    expect(res.people).toHaveLength(0);
    expect(res.error?.kind).toBe('not_configured');
    expect(res.error?.message).toContain('APOLLO_API_KEY');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('builds the documented request: POST mixed_people/api_search with X-Api-Key, titles, locations, per_page', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ total_entries: 1, people: [person()] }));
    await searchApolloPeople({
      titles: 'sales director',
      location: 'California, US',
      organizationKeywords: 'B2B SaaS',
      maxResults: 10,
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toContain('https://api.apollo.io/api/v1/mixed_people/api_search');
    expect(url.searchParams.get('person_titles[]')).toBe('sales director');
    expect(url.searchParams.getAll('person_locations[]')).toContain('California, US');
    expect(url.searchParams.getAll('organization_locations[]')).toContain('California, US');
    expect(url.searchParams.get('q_organization_keyword_tags[]')).toBe('B2B SaaS');
    expect(url.searchParams.get('per_page')).toBe('10');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Api-Key']).toBe('test-apollo-key');
  });

  it('normalizes the documented response shape (obfuscated last name kept as returned)', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ total_entries: 31993, people: [person()] }));
    const res = await searchApolloPeople({ titles: 'sales director' });
    expect(res.totalEntries).toBe(31993);
    expect(res.people).toHaveLength(1);
    const p = res.people[0];
    expect(p.firstName).toBe('Elena');
    expect(p.lastName).toBe('Mo***s');
    expect(p.title).toBe('Director of Sales');
    expect(p.organizationName).toBe('Northwind Systems');
    expect(p.hasEmail).toBe(true);
    expect(p.emailStatus).toBe('verified');
    expect(p.providerRecordIdOrUndefined).toBeUndefined();
  });

  it('paginates until maxResults or an empty page (bounded by the page ceiling)', async () => {
    const page1 = Array.from({ length: 2 }, (_, i) => person({ id: `p-${i}` }));
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ total_entries: 4, people: page1, per_page: 2 }))
      .mockResolvedValueOnce(jsonResponse({ total_entries: 4, people: [person({ id: 'p-3' })] }));
    const res = await searchApolloPeople({ titles: 'director', maxResults: 3, perPage: 2 });
    expect(res.people.map((p) => p.id)).toEqual(['p-0', 'p-1', 'p-3']);
    expect(res.pagesFetched).toBe(2);
  });

  it('classifies a 401 as not_configured with the regeneration instruction', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, 401));
    const res = await searchApolloPeople({ titles: 'x' });
    expect(res.error?.kind).toBe('not_configured');
    expect(res.error?.message).toContain('HTTP 401');
  });

  it('classifies a 429 as rate_limited with a retry window', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 429 }));
    const res = await searchApolloPeople({ titles: 'x' });
    expect(res.error?.kind).toBe('rate_limited');
    expect(res.error?.retryAfterMinutes).toBeGreaterThan(0);
  });

  it('EMAIL HONESTY: people records never carry an actual email — only the provider hint', () => {
    const leads = apolloPeopleToDiscoveredLeads(
      [
        {
          id: 'pp',
          firstName: 'Elena',
          lastName: 'Mo***s',
          title: 'Director of Sales',
          hasEmail: true,
          emailStatus: 'verified',
          linkedinUrl: 'https://linkedin.com/in/elena',
          photoUrl: null,
          organizationName: 'Northwind Systems',
          organizationWebsite: 'https://northwind.example',
          organizationLinkedIn: null,
          primaryDomain: 'northwind.example',
          city: 'Berlin',
          country: 'Germany',
        },
      ],
      'B2B SaaS'
    );
    expect(leads).toHaveLength(1);
    const lead = leads[0];
    expect(lead.email).toBeUndefined();
    expect(lead.address).toContain('Apollo indicates an email exists');
    expect(lead.address).toContain('email_status: verified');
    expect(lead.providerRecordId).toBe('pp');
    expect(lead.source).toBe('apollo');
    expect(lead.businessName).toBe('Northwind Systems');
    expect(lead.ownerName).toBe('Elena Mo***s');
  });

  it('drops people without an organization (the pipeline is company-centred)', () => {
    const leads = apolloPeopleToDiscoveredLeads(
      [
        {
          id: 'pp2',
          firstName: 'X',
          lastName: 'Y',
          title: null,
          hasEmail: false,
          emailStatus: null,
          linkedinUrl: null,
          photoUrl: null,
          organizationName: null,
          organizationWebsite: null,
          organizationLinkedIn: null,
          primaryDomain: null,
          city: null,
          country: null,
        },
      ],
      'x'
    );
    expect(leads).toHaveLength(0);
  });
});

describe('enrichApolloOrganization (MOCKED provider tests)', () => {
  it('refuses honestly when not configured', async () => {
    delete process.env.APOLLO_API_KEY;
    const res = await enrichApolloOrganization('example.com');
    expect(res.organization).toBeNull();
    expect(res.error?.kind).toBe('not_configured');
  });

  it('rejects malformed domains with invalid_targeting (no provider call)', async () => {
    const res = await enrichApolloOrganization('not a domain');
    expect(res.organization).toBeNull();
    expect(res.error?.kind).toBe('invalid_targeting');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('builds the documented GET organizations/enrich?domain= request and normalizes the organization', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        organization: {
          id: 'org-123',
          name: 'Example Corp',
          website_url: 'https://example.com',
          linkedin_url: 'https://linkedin.com/company/example',
          phone: '+1 555 0100',
          city: 'Austin',
          state: 'TX',
          country: 'United States',
          estimated_num_employees: 250,
          industry: 'software',
          founded_year: 2015,
        },
      })
    );
    const res = await enrichApolloOrganization('example.com', { userId: 'u1' });
    const [url, init] = mockFetch.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toContain('https://api.apollo.io/api/v1/organizations/enrich?domain=example.com');
    expect(init.method).toBe('GET');
    expect(res.organization?.apolloId).toBe('org-123');
    expect(res.organization?.estimatedNumEmployees).toBe(250);
    expect(res.organization?.name).toBe('Example Corp');
  });

  it('returns a null organization (no fabrication) when Apollo has no match', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ organization: null }));
    const res = await enrichApolloOrganization('no-such.example');
    expect(res.organization).toBeNull();
    expect(res.error).toBeUndefined();
  });

  it('strips URL noise from the domain before enriching', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ organization: null }));
    await enrichApolloOrganization('https://Example.com/path');
    const [url] = mockFetch.mock.calls[0] as [URL];
    expect(url.searchParams.get('domain')).toBe('example.com');
  });
});

describe('validateApolloApiKey (MOCKED provider tests)', () => {
  it('reports not-configured honestly without a provider call', async () => {
    delete process.env.APOLLO_API_KEY;
    const res = await validateApolloApiKey();
    expect(res.valid).toBe(false);
    expect(res.message).toContain('APOLLO_API_KEY');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('validates against the credit-free users/api_profile endpoint', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ user: { email: 'ops@acq.example', name: 'Ops', plan: 'free' } })
    );
    const res = await validateApolloApiKey();
    expect(res.valid).toBe(true);
    expect(res.accountEmail).toBe('ops@acq.example');
    expect(res.plan).toBe('free');
    const [url] = mockFetch.mock.calls[0] as [URL];
    expect(url.toString()).toContain('https://api.apollo.io/api/v1/users/api_profile');
  });

  it('reports a 401 rejection with regeneration guidance', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({}, 401));
    const res = await validateApolloApiKey();
    expect(res.valid).toBe(false);
    expect(res.message).toContain('HTTP 401');
  });

  it('explains a 403 scoped-key limitation honestly (search may still work)', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({}, 403));
    const res = await validateApolloApiKey();
    expect(res.valid).toBe(false);
    expect(res.message).toContain('scoped key');
  });
});
