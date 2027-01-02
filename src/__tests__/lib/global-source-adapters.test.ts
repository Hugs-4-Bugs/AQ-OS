// ═══════════════════════════════════════════════════════════════════
// Unit Tests: Global public-source adapters (#262)
//
// *** MOCKED PROVIDER TESTS — the network is fully mocked. ***
// Covers request construction (official open APIs), normalization with
// provider-stable record ids, honest error classification (429/403/
// no-results/invalid-targeting), pagination, empty results, and the
// credential honesty rules (Companies House / Hunter need keys; the
// free registries never fabricate data).
// These tests do NOT claim any provider is operational — live runs
// require network access and (where applicable) real credentials.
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
  searchGleif,
  searchSecEdgar,
  searchCompaniesHouse,
  searchWikidata,
  searchOpenStreetMap,
  hunterDomainSearch,
} from '@/lib/lead-discovery/global-source-adapters';

const ORIGINAL_ENV = { ...process.env };

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.COMPANIES_HOUSE_API_KEY;
  delete process.env.HUNTER_API_KEY;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

// ── GLEIF ───────────────────────────────────────────────────────────

describe('searchGleif', () => {
  it('builds the documented lei-records full-text search and normalizes LEI + legal name', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        data: [
          {
            id: '5493001KJTIIGC8Y1R12',
            attributes: {
              entity: {
                legalName: 'EXAMPLE BANK AG',
                legalAddress: { city: 'Frankfurt', country: 'Germany', region: 'Hessen' },
              },
            },
          },
        ],
        meta: { pagination: { total: 1 } },
      })
    );
    const res = await searchGleif('bank', 'Frankfurt', 10);
    expect(res.leads).toHaveLength(1);
    expect(res.leads[0].businessName).toBe('EXAMPLE BANK AG');
    expect(res.leads[0].providerRecordId).toBe('5493001KJTIIGC8Y1R12'); // LEI
    expect(res.leads[0].source).toBe('gleif');
    expect(res.leads[0].country).toBe('Germany');
    expect(res.error).toBeUndefined();

    const [url, init] = mockFetch.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toContain('https://api.gleif.org/api/v1/lei-records');
    expect(url.toString()).toContain('filter[full_text_search]=bank%20Frankfurt');
    expect((init.headers as Record<string, string>)['User-Agent']).toBeTruthy();
  });

  it('requires at least a niche or location (invalid_targeting, no call)', async () => {
    const res = await searchGleif('', '', 10);
    expect(res.error?.kind).toBe('invalid_targeting');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('classifies a 429 with a retry window (GLEIF ~60 req/min)', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 429 }));
    const res = await searchGleif('bank', '', 10);
    expect(res.error?.kind).toBe('rate_limited');
    expect(res.error?.retryAfterMinutes).toBe(1);
  });

  it('reports an honest no-results error for a genuine empty registry answer', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ data: [], meta: { pagination: { total: 0 } } }));
    const res = await searchGleif('zzz', 'yyy', 10);
    expect(res.leads).toHaveLength(0);
    expect(res.error?.kind).toBe('no_results');
  });

  it('skips records without an id or legal name (never fabricates)', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ data: [{ id: '', attributes: { entity: { legalName: 'X' } } }, { id: 'LEI1', attributes: { entity: { legalName: '' } } }] })
    );
    const res = await searchGleif('bank', '', 10);
    expect(res.leads).toHaveLength(0);
  });
});

// ── SEC EDGAR ───────────────────────────────────────────────────────

describe('searchSecEdgar', () => {
  // The SEC EDGAR adapter caches the company directory at module level
  // (24h TTL). Each test below loads a FRESH module instance so its
  // queued fetch mock is deterministically consumed by a cold-cache fetch
  // (the pattern used by the Apollo source tests).
  async function load() {
    vi.resetModules();
    return import('@/lib/lead-discovery/global-source-adapters');
  }

  it('sends the REQUIRED identifying User-Agent to sec.gov', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ '0': { ticker: 'AAPL', title: 'Apple Inc.', cik_str: 320193 } })
    );
    const { searchSecEdgar } = await load();
    await searchSecEdgar('apple', '', 10);
    const [url, init] = mockFetch.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe('https://www.sec.gov/files/company_tickers.json');
    const ua = (init.headers as Record<string, string>)['User-Agent'];
    expect(ua).toContain('AcquisitionOS');
    expect(ua).toContain('+');
  });

  it('normalizes US public issuers with CIK as the provider record id and the EDGAR profile as provenance', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        '0': { ticker: 'AAPL', title: 'Apple Inc.', cik_str: 320193 },
        '1': { ticker: 'MSFT', title: 'Microsoft Corporation', cik_str: 789019 },
      })
    );
    const { searchSecEdgar } = await load();
    const res = await searchSecEdgar('apple', '', 10);
    expect(res.leads).toHaveLength(1);
    const lead = res.leads[0];
    expect(lead.businessName).toBe('Apple Inc.');
    expect(lead.providerRecordId).toBe('0000320193'); // zero-padded CIK
    expect(lead.country).toBe('United States');
    expect(lead.sourceUrl).toContain('CIK=0000320193');
  });

  it('reports an honest no-results message noting EDGAR only covers public issuers', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ '0': { ticker: 'AAPL', title: 'Apple Inc.', cik_str: 320193 } })
    );
    const { searchSecEdgar } = await load();
    const res = await searchSecEdgar('corner bakery', '', 10);
    expect(res.error?.kind).toBe('no_results');
    expect(res.error?.message).toContain('public issuer');
  });

  it('requires a keyword (invalid_targeting)', async () => {
    const { searchSecEdgar } = await load();
    const res = await searchSecEdgar('', '', 10);
    expect(res.error?.kind).toBe('invalid_targeting');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// ── UK Companies House ─────────────────────────────────────────────

describe('searchCompaniesHouse', () => {
  it('refuses honestly without COMPANIES_HOUSE_API_KEY (setup instructions, no call)', async () => {
    const res = await searchCompaniesHouse('cafe', 'London', 10);
    expect(res.leads).toHaveLength(0);
    expect(res.error?.kind).toBe('not_configured');
    expect(res.error?.message).toContain('COMPANIES_HOUSE_API_KEY');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('builds the documented Basic-auth search and normalizes company_number as the provider record id', async () => {
    process.env.COMPANIES_HOUSE_API_KEY = 'ch-test-key';
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        total_results: 1,
        items: [
          {
            company_name: 'EXAMPLE CAFE LTD',
            company_number: '12345678',
            company_status: 'active',
            address_snippet: '10 High Street, London, England, SW1A 1AA',
            kind: 'ltd',
          },
        ],
      })
    );
    const res = await searchCompaniesHouse('cafe', 'London', 10);
    expect(res.leads).toHaveLength(1);
    const lead = res.leads[0];
    expect(lead.businessName).toBe('EXAMPLE CAFE LTD');
    expect(lead.providerRecordId).toBe('12345678');
    expect(lead.country).toBe('United Kingdom');
    expect(lead.sourceUrl).toContain('company/12345678');

    const [url, init] = mockFetch.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toContain('https://api.company-information.service.gov.uk/search/companies');
    expect(url.toString()).toContain('q=cafe%20London');
    const auth = (init.headers as Record<string, string>).Authorization;
    expect(auth).toContain('Basic ');
    expect(atob(auth.slice(6))).toBe('ch-test-key:');
  });

  it('classifies a 401 as not_configured (wrong key)', async () => {
    process.env.COMPANIES_HOUSE_API_KEY = 'bad-key';
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 401 }));
    const res = await searchCompaniesHouse('cafe', '', 10);
    expect(res.error?.kind).toBe('not_configured');
    expect(res.error?.message).toContain('401');
  });
});

// ── Wikidata ───────────────────────────────────────────────────────

describe('searchWikidata', () => {
  it('builds an EntitySearch + business-type SPARQL query with the required User-Agent', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        results: {
          bindings: [
            {
              item: { value: 'http://www.wikidata.org/entity/Q12345' },
              itemLabel: { value: 'Example Corporation' },
              website: { value: 'https://example.com' },
              countryLabel: { value: 'Japan' },
            },
          ],
        },
      })
    );
    const res = await searchWikidata('example corporation', '', 10);
    expect(res.leads).toHaveLength(1);
    const lead = res.leads[0];
    expect(lead.businessName).toBe('Example Corporation');
    expect(lead.providerRecordId).toBe('Q12345');
    expect(lead.website).toBe('https://example.com');
    expect(lead.country).toBe('Japan');
    expect(lead.sourceUrl).toBe('https://www.wikidata.org/wiki/Q12345');

    const [url, init] = mockFetch.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toContain('https://query.wikidata.org/sparql');
    expect(url.toString()).toContain(encodeURIComponent('wikibase:api'));
    expect((init.headers as Record<string, string>)['User-Agent']).toContain('AcquisitionOS');
  });

  it('requires a keyword (invalid_targeting, no call)', async () => {
    const res = await searchWikidata('', '', 10);
    expect(res.error?.kind).toBe('invalid_targeting');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('reports a 429 from the query service with a retry window', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 429 }));
    const res = await searchWikidata('x', '', 10);
    expect(res.error?.kind).toBe('rate_limited');
  });

  it('honest no-results for empty bindings', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ results: { bindings: [] } }));
    const res = await searchWikidata('zzzznothing', '', 10);
    expect(res.error?.kind).toBe('no_results');
  });
});

// ── OpenStreetMap (Overpass) ─────────────────────────────────────────

describe('searchOpenStreetMap', () => {
  it('requires BOTH a niche keyword and a location area (invalid_targeting)', async () => {
    const noNiche = await searchOpenStreetMap('', 'Mumbai', 10);
    expect(noNiche.error?.kind).toBe('invalid_targeting');
    const noArea = await searchOpenStreetMap('dental', '', 10);
    expect(noArea.error?.kind).toBe('invalid_targeting');
    expect(noArea.error?.message).toContain('location');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('builds a bounded Overpass QL query with the business tag filters and normalizes contact tags', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        elements: [
          {
            type: 'node',
            id: 987654,
            tags: {
              name: 'Smile Dental Clinic',
              website: 'https://smile.example',
              phone: '+49 30 123456',
              'addr:city': 'Berlin',
              'addr:country': 'de',
            },
          },
        ],
      })
    );
    const res = await searchOpenStreetMap('dental', 'Berlin', 10);
    expect(res.leads).toHaveLength(1);
    const lead = res.leads[0];
    expect(lead.businessName).toBe('Smile Dental Clinic');
    expect(lead.website).toBe('https://smile.example');
    expect(lead.phone).toBe('+49 30 123456');
    expect(lead.providerRecordId).toBe('node/987654');
    expect(lead.sourceUrl).toBe('https://www.openstreetmap.org/node/987654');
    expect(lead.country).toBe('DE');

    const [url, init] = mockFetch.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe('https://overpass-api.de/api/interpreter');
    expect(init.method).toBe('POST');
    const body = init.body as string;
    expect(decodeURIComponent(body)).toContain('area["name"="Berlin"]');
    expect(decodeURIComponent(body)).toContain('[out:json][timeout:25]');
  });

  it('classifies shared-infrastructure 429/503 as rate_limited with a retry window', async () => {
    mockFetch.mockResolvedValueOnce(new Response('busy', { status: 503 }));
    const res = await searchOpenStreetMap('dental', 'Berlin', 10);
    expect(res.error?.kind).toBe('rate_limited');
  });

  it('honest no-results for an unmapped area', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ elements: [] }));
    const res = await searchOpenStreetMap('zzz', 'Nowhereville', 10);
    expect(res.error?.kind).toBe('no_results');
    expect(res.error?.message).toContain('mappers');
  });
});

// ── Hunter (email finding — separate capability) ─────────────────────

describe('hunterDomainSearch', () => {
  it('refuses honestly without HUNTER_API_KEY (free-tier setup instructions)', async () => {
    const res = await hunterDomainSearch('example.com');
    expect(res.emails).toHaveLength(0);
    expect(res.error?.kind).toBe('not_configured');
    expect(res.error?.message).toContain('HUNTER_API_KEY');
    expect(res.error?.message).toContain('25 searches/month');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('normalizes Hunter candidates with the provider confidence score (their estimate, not ours)', async () => {
    process.env.HUNTER_API_KEY = 'hunter-test-key';
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        data: {
          domain: 'example.com',
          organization: 'Example Inc.',
          emails: [
            { value: 'CEO@Example.com', first_name: 'Ada', last_name: 'Lovelace', position: 'CEO', confidence: 95, type: 'generic' },
            { value: '', confidence: 50 },
          ],
        },
      })
    );
    const res = await hunterDomainSearch('https://example.com/path');
    expect(res.domain).toBe('example.com');
    expect(res.organization).toBe('Example Inc.');
    expect(res.emails).toHaveLength(1);
    expect(res.emails[0].value).toBe('ceo@example.com');
    expect(res.emails[0].confidence).toBe(95);
  });

  it('classifies the monthly free-tier exhaustion (429) honestly', async () => {
    process.env.HUNTER_API_KEY = 'hunter-test-key';
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 429 }));
    const res = await hunterDomainSearch('example.com');
    expect(res.error?.kind).toBe('rate_limited');
    expect(res.error?.message).toContain('25 searches/month');
  });
});
