// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Global Public-Data Source Adapters (#262)
//
// REAL DATA ONLY. Every adapter calls the provider's official open API
// and returns only what the provider actually sent. No scraping of
// sites that prohibit automated collection, no invented fields, no mock
// data. Unconfigured/erroring sources surface honest AdapterErrors.
//
// Sources in this file (see docs/integrations/DISCOVERY-SOURCE-CATALOGUE.md
// for the full per-source terms/quota/pricing research):
//   gleif            — GLEIF LEI registry (free, no key, open data)
//   sec_edgar        — SEC EDGAR company_tickers.json (free, no key,
//                      User-Agent required; US public issuers only)
//   companies_house  — UK Companies House Public Data API (free tier,
//                      requires COMPANIES_HOUSE_API_KEY)
//   wikidata         — Wikidata SPARQL (CC0, no key; business entities)
//   openstreetmap    — Overpass API (ODbL attribution; business
//                      locations with contact tags)
//   hunter           — Hunter.io Domain Search (EMAIL FINDING, not
//                      company discovery; free 25 searches/month with
//                      HUNTER_API_KEY) — separate capability, NOT part
//                      of the discovery fan-out.
// ═══════════════════════════════════════════════════════════════════

import type { DiscoveredLead, AdapterResult, AdapterError } from './source-adapters';
import { recordProviderUsage, usageRequestId } from './provider-usage';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_PROVIDER_PAGES = 5;
/** Contact email for public-API User-Agent identification (SEC EDGAR,
 *  Wikidata and Overpass all require an identifying User-Agent). */
const UA_CONTACT = process.env.PUBLIC_API_CONTACT_EMAIL || 'admin@acquisitionos.local';
const IDENTIFYING_UA = `AcquisitionOS/1.0 (+${UA_CONTACT})`;

function noResultsError(source: string, niche: string, location: string): AdapterError {
  return {
    kind: 'no_results',
    message: `${source} returned no matching records for "${niche}"${location ? ` in ${location}` : ''}. This is a genuine empty result — refine the filters or add another source.`,
  };
}

// ═══════════════════════════════════════════════════════════════════
// GLEIF — Legal Entity Identifier (LEI) registry
// GET https://api.gleif.org/api/v1/lei-records?filter[full_text_search]=NAME
// Free, no key. Rate limit ~60 req/min (official guidance).
// Coverage: LEGAL ENTITIES WORLDWIDE that carry an LEI (financial-
// market participants) — a subset of all businesses, honestly stated.
// ═══════════════════════════════════════════════════════════════════

export async function searchGleif(niche: string, location: string, maxResults: number): Promise<AdapterResult> {
  const query = [niche?.trim(), location?.trim()].filter(Boolean).join(' ');
  if (!query) {
    return { leads: [], error: { kind: 'invalid_targeting', message: 'GLEIF needs at least a name (niche) or location to search.' } };
  }
  const perPage = Math.max(1, Math.min(maxResults, 100));
  const leads: DiscoveredLead[] = [];
  let page = 0;
  let previous = Number.POSITIVE_INFINITY;

  while (leads.length < maxResults && previous > 0 && page < MAX_PROVIDER_PAGES) {
    page += 1;
    const url =
      `https://api.gleif.org/api/v1/lei-records` +
      `?filter[full_text_search]=${encodeURIComponent(query)}` +
      `&page[size]=${perPage}&page[number]=${page}`;
    let data: Record<string, unknown>;
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/vnd.api+json', 'User-Agent': IDENTIFYING_UA },
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
      if (res.status === 429) {
        return { leads, error: { kind: 'rate_limited', message: 'GLEIF rate limit reached (~60 requests/minute). Wait a minute and retry.', retryAfterMinutes: 1 } };
      }
      if (!res.ok) {
        const text = await res.text();
        return { leads, error: { kind: 'api_error', message: `GLEIF API error (HTTP ${res.status}): ${text.slice(0, 200)}` } };
      }
      data = (await res.json()) as Record<string, unknown>;
    } catch (e) {
      return { leads, error: { kind: 'api_error', message: `GLEIF search failed: ${e instanceof Error ? e.message : String(e)}` } };
    }

    const records = Array.isArray(data.data) ? (data.data as Record<string, unknown>[]) : [];
    previous = records.length;
    if (records.length === 0) break;

    for (const rec of records) {
      const id = typeof rec.id === 'string' ? rec.id : '';
      const attrs = (rec.attributes ?? {}) as Record<string, unknown>;
      const entity = (attrs.entity ?? {}) as Record<string, unknown>;
      const legalName = typeof entity.legalName === 'string' ? entity.legalName.trim() : '';
      if (!id || !legalName) continue;
      const addr = (entity.legalAddress ?? {}) as Record<string, unknown>;
      const city = typeof addr.city === 'string' ? addr.city : undefined;
      const country = typeof addr.country === 'string' ? addr.country : undefined;
      leads.push({
        businessName: legalName,
        city: city || undefined,
        country: country || undefined,
        niche: niche || undefined,
        source: 'gleif',
        // GLEIF has no listing URL per record; provenance = the registry search
        sourceUrl: 'https://search.gleif.org/#searchAdvancedModal=1',
        address: [city, typeof addr.region === 'string' ? addr.region : '', country].filter(Boolean).join(', ') || undefined,
        providerRecordId: id, // LEI — the provider-stable record id
      });
      if (leads.length >= maxResults) break;
    }
    // Provider returned fewer records than a full page → last page reached.
    if (records.length < perPage) break;
  }

  void recordProviderUsage({
    requestId: usageRequestId('gleif', 'lei_search', query, page),
    provider: 'gleif',
    operation: 'lei_search',
    units: page,
    creditCost: 0,
    success: leads.length > 0,
    detail: { results: leads.length },
  });

  if (leads.length === 0) return { leads: [], error: noResultsError('GLEIF', niche, location) };
  return { leads: leads.slice(0, maxResults) };
}

// ═══════════════════════════════════════════════════════════════════
// SEC EDGAR — US public issuers (company_tickers.json)
// GET https://www.sec.gov/files/company_tickers.json (free, no key;
// User-Agent with contact is REQUIRED by sec.gov policy).
// Coverage: US-registered public issuers only (honest label).
// ═══════════════════════════════════════════════════════════════════

interface EdgarTickerEntry {
  ticker: string;
  name: string;
  cik: string;
}

let edgarCache: { at: number; entries: EdgarTickerEntry[] } | null = null;
const EDGAR_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

async function loadEdgarCompanies(): Promise<EdgarTickerEntry[]> {
  if (edgarCache && Date.now() - edgarCache.at < EDGAR_CACHE_TTL_MS) return edgarCache.entries;
  const res = await fetch('https://www.sec.gov/files/company_tickers.json', {
    headers: { 'User-Agent': IDENTIFYING_UA, 'Accept-Encoding': 'gzip, deflate' },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`SEC EDGAR company list request failed (HTTP ${res.status})`);
  const payload = (await res.json()) as Record<string, { ticker: string; title: string; cik_str: number }>;
  const entries: EdgarTickerEntry[] = Object.values(payload).map((v) => ({
    ticker: v.ticker,
    name: v.title,
    cik: String(v.cik_str).padStart(10, '0'),
  }));
  edgarCache = { at: Date.now(), entries };
  return entries;
}

export async function searchSecEdgar(niche: string, _location: string, maxResults: number): Promise<AdapterResult> {
  const needle = (niche || '').trim().toLowerCase();
  if (!needle) {
    return { leads: [], error: { kind: 'invalid_targeting', message: 'SEC EDGAR needs a company-name keyword to search (it indexes names, not industries).' } };
  }
  const leads: DiscoveredLead[] = [];
  let entries: EdgarTickerEntry[];
  try {
    entries = await loadEdgarCompanies();
  } catch (e) {
    return { leads, error: { kind: 'api_error', message: `SEC EDGAR search failed: ${e instanceof Error ? e.message : String(e)}` } };
  }

  for (const entry of entries) {
    if (entry.name.toLowerCase().includes(needle)) {
      leads.push({
        businessName: entry.name,
        website: undefined, // EDGAR has no website field; the profile URL is the provenance
        niche: niche || undefined,
        country: 'United States',
        source: 'sec_edgar',
        sourceUrl: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${entry.cik}`,
        address: `US public issuer — ticker ${entry.ticker}, CIK ${entry.cik}`,
        providerRecordId: entry.cik,
      });
      if (leads.length >= maxResults) break;
    }
  }

  void recordProviderUsage({
    requestId: usageRequestId('sec_edgar', 'issuer_search', needle),
    provider: 'sec_edgar',
    operation: 'issuer_search',
    units: 1,
    creditCost: 0,
    success: true,
    detail: { results: leads.length },
  });

  if (leads.length === 0) {
    return {
      leads: [],
      error: {
        kind: 'no_results',
        message: `SEC EDGAR lists no US public issuer whose name contains "${niche}". (EDGAR covers registered public issuers only — most local businesses are not on it.)`,
      },
    };
  }
  return { leads: leads.slice(0, maxResults) };
}

// ═══════════════════════════════════════════════════════════════════
// UK Companies House — Public Data API (free tier)
// GET https://api.company-information.service.gov.uk/search/companies?q=…
// Requires COMPANIES_HOUSE_API_KEY (Basic auth). Free public-data tier.
// Coverage: UK-registered companies only (honest label).
// ═══════════════════════════════════════════════════════════════════

export async function searchCompaniesHouse(niche: string, location: string, maxResults: number): Promise<AdapterResult> {
  const apiKey = process.env.COMPANIES_HOUSE_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    return {
      leads: [],
      error: {
        kind: 'not_configured',
        message:
          'UK Companies House is not connected. Create a free API application at developer.company-information.service.gov.uk and set COMPANIES_HOUSE_API_KEY (Settings → Integrations shows the required name).',
      },
    };
  }
  const query = [niche?.trim(), location?.trim()].filter(Boolean).join(' ');
  if (!query) {
    return { leads: [], error: { kind: 'invalid_targeting', message: 'Companies House needs a company-name keyword to search.' } };
  }

  const perPage = Math.max(1, Math.min(maxResults, 100));
  const leads: DiscoveredLead[] = [];
  let page = 0;
  let total = 0;

  while (leads.length < maxResults && page < MAX_PROVIDER_PAGES) {
    page += 1;
    const url =
      `https://api.company-information.service.gov.uk/search/companies` +
      `?q=${encodeURIComponent(query)}&items_per_page=${perPage}&start_index=${(page - 1) * perPage}`;
    let data: Record<string, unknown>;
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          // Companies House documented auth: Basic with the API key as
          // username and an empty password. btoa (ASCII-safe for API
          // keys) keeps this runtime-identical across node and jsdom.
          Authorization: 'Basic ' + btoa(`${apiKey}:`),
        },
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
      if (res.status === 401) {
        return { leads, error: { kind: 'not_configured', message: 'Companies House rejected the API key (HTTP 401). Verify COMPANIES_HOUSE_API_KEY in your developer account.' } };
      }
      if (!res.ok) {
        const text = await res.text();
        return { leads, error: { kind: 'api_error', message: `Companies House API error (HTTP ${res.status}): ${text.slice(0, 200)}` } };
      }
      data = (await res.json()) as Record<string, unknown>;
    } catch (e) {
      return { leads, error: { kind: 'api_error', message: `Companies House search failed: ${e instanceof Error ? e.message : String(e)}` } };
    }

    if (typeof data.total_results === 'number') total = data.total_results;
    const items = Array.isArray(data.items) ? (data.items as Record<string, unknown>[]) : [];
    if (items.length === 0) break;

    for (const item of items) {
      const name = typeof item.company_name === 'string' ? item.company_name.trim() : '';
      if (!name) continue;
      const number = typeof item.company_number === 'string' ? item.company_number : '';
      const status = typeof item.company_status === 'string' ? item.company_status : '';
      const address = typeof item.address_snippet === 'string' ? item.address_snippet : '';
      const kind = typeof item.kind === 'string' ? item.kind : '';
      if (!kind.includes('ltd') && !kind.includes('limited') && kind && kind !== 'searchresults#company') continue;
      leads.push({
        businessName: name,
        city: address.split(',')[address.split(',').length - 2]?.trim() || undefined,
        country: 'United Kingdom',
        niche: niche || undefined,
        source: 'companies_house',
        sourceUrl: number ? `https://find-and-update.company-information.service.gov.uk/company/${number}` : undefined,
        address: [address, status ? `status: ${status}` : ''].filter(Boolean).join(' · ') || undefined,
        providerRecordId: number || undefined,
      });
      if (leads.length >= maxResults) break;
    }
    if (items.length < perPage) break;
  }

  void recordProviderUsage({
    requestId: usageRequestId('companies_house', 'company_search', query, page),
    provider: 'companies_house',
    operation: 'company_search',
    units: page,
    creditCost: 0,
    success: leads.length > 0,
    detail: { results: leads.length, total },
  });

  if (leads.length === 0) {
    return {
      leads: [],
      error: {
        kind: 'no_results',
        message: `Companies House returned no UK companies matching "${query}"${total > 0 ? ` (${total} broader matches exist — refine the keywords)` : ''}.`,
      },
    };
  }
  return { leads: leads.slice(0, maxResults) };
}

// ═══════════════════════════════════════════════════════════════════
// Wikidata — SPARQL (EntitySearch + business filter)
// GET https://query.wikidata.org/sparql?query=…&format=json
// CC0. No key. User-Agent required by WMF usage policy.
// Coverage: notable organizations documented in Wikidata (worldwide).
// ═══════════════════════════════════════════════════════════════════

export async function searchWikidata(niche: string, _location: string, maxResults: number): Promise<AdapterResult> {
  const needle = (niche || '').trim();
  if (!needle) {
    return { leads: [], error: { kind: 'invalid_targeting', message: 'Wikidata needs a name keyword to search.' } };
  }
  const limit = Math.max(1, Math.min(maxResults, 50));
  const sparql = `
SELECT ?item ?itemLabel ?website ?countryLabel WHERE {
  SERVICE wikibase:mwapi {
    bd:serviceParam wikibase:endpoint "www.wikidata.org" ;
                    wikibase:api "EntitySearch" ;
                    mwapi:search "${needle.replace(/"/g, '')}" ;
                    mwapi:language "en" .
    ?item wikibase:apiOutputItem mwapi:item .
  }
  ?item wdt:P31/wdt:P279* wd:Q4830453 .
  OPTIONAL { ?item wdt:P856 ?website . }
  OPTIONAL { ?item wdt:P17 ?country . }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en" . }
} LIMIT ${limit}`;

  const url = `https://query.wikidata.org/sparql?query=${encodeURIComponent(sparql)}&format=json`;
  let data: Record<string, unknown>;
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/sparql-results+json', 'User-Agent': IDENTIFYING_UA },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 429) {
      return { leads: [], error: { kind: 'rate_limited', message: 'Wikidata Query Service rate limit reached. Wait before retrying.', retryAfterMinutes: 2 } };
    }
    if (!res.ok) {
      const text = await res.text();
      return { leads: [], error: { kind: 'api_error', message: `Wikidata SPARQL error (HTTP ${res.status}): ${text.slice(0, 160)}` } };
    }
    data = (await res.json()) as Record<string, unknown>;
  } catch (e) {
    return { leads: [], error: { kind: 'api_error', message: `Wikidata search failed: ${e instanceof Error ? e.message : String(e)}` } };
  }

  const leads: DiscoveredLead[] = [];
  const bindingsObj = (data.results ?? {}) as Record<string, unknown>;
  const bindings = Array.isArray(bindingsObj.bindings) ? (bindingsObj.bindings as Record<string, unknown>[]) : [];
  for (const b of bindings) {
    const item = ((b.item ?? {}) as Record<string, unknown>).value as string | undefined;
    const label = ((b.itemLabel ?? {}) as Record<string, unknown>).value as string | undefined;
    if (!item || !label) continue;
    const website = ((b.website ?? {}) as Record<string, unknown>).value as string | undefined;
    const country = ((b.countryLabel ?? {}) as Record<string, unknown>).value as string | undefined;
    const qid = item.replace('http://www.wikidata.org/entity/', '');
    leads.push({
      businessName: label,
      website: website || undefined,
      country: country || undefined,
      niche: niche || undefined,
      source: 'wikidata',
      sourceUrl: `https://www.wikidata.org/wiki/${qid}`,
      address: country || undefined,
      providerRecordId: qid,
    });
  }

  void recordProviderUsage({
    requestId: usageRequestId('wikidata', 'entity_search', needle),
    provider: 'wikidata',
    operation: 'entity_search',
    units: 1,
    creditCost: 0,
    success: true,
    detail: { results: leads.length },
  });

  if (leads.length === 0) {
    return { leads: [], error: noResultsError('Wikidata', niche, '') };
  }
  return { leads: leads.slice(0, maxResults) };
}

// ═══════════════════════════════════════════════════════════════════
// OpenStreetMap — Overpass API (business location discovery)
// POST https://overpass-api.de/api/interpreter (QL). ODbL attribution.
// No key. Heavy shared infrastructure — ONE query per search, generous
// timeout, never more.
// ═══════════════════════════════════════════════════════════════════

function escapeOverpassRegex(s: string): string {
  return s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

export async function searchOpenStreetMap(niche: string, location: string, maxResults: number): Promise<AdapterResult> {
  const needle = (niche || '').trim();
  const area = (location || '').trim();
  if (!needle) {
    return { leads: [], error: { kind: 'invalid_targeting', message: 'OpenStreetMap needs a name keyword (e.g. "dental clinic") to search for businesses.' } };
  }
  if (!area) {
    return {
      leads: [],
      error: { kind: 'invalid_targeting', message: 'OpenStreetMap business search needs a location (city/area) — a worldwide name query would be too broad for the shared Overpass infrastructure.' },
    };
  }
  const limit = Math.max(1, Math.min(maxResults, 50));
  const regex = escapeOverpassRegex(needle);
  const q = `[out:json][timeout:25];
area["name"="${area.replace(/"/g, '')}"]["boundary"="administrative"]->.a;
(
  nwr["name"~"${regex}",i]["shop"](area.a);
  nwr["name"~"${regex}",i]["office"](area.a);
  nwr["name"~"${regex}",i]["amenity"](area.a);
  nwr["name"~"${regex}",i]["craft"](area.a);
  nwr["name"~"${regex}",i]["healthcare"](area.a);
);
out center ${limit};`;

  let data: Record<string, unknown>;
  try {
    const res = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': IDENTIFYING_UA },
      body: 'data=' + encodeURIComponent(q),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 429 || res.status === 503) {
      return {
        leads: [],
        error: { kind: 'rate_limited', message: 'Overpass API is busy (shared infrastructure). Retry in a few minutes.', retryAfterMinutes: 3 },
      };
    }
    if (!res.ok) {
      const text = await res.text();
      return { leads: [], error: { kind: 'api_error', message: `Overpass API error (HTTP ${res.status}): ${text.slice(0, 160)}` } };
    }
    data = (await res.json()) as Record<string, unknown>;
  } catch (e) {
    return { leads: [], error: { kind: 'api_error', message: `OpenStreetMap search failed: ${e instanceof Error ? e.message : String(e)}` } };
  }

  const leads: DiscoveredLead[] = [];
  const elements = Array.isArray(data.elements) ? (data.elements as Record<string, unknown>[]) : [];
  for (const el of elements) {
    const tags = (el.tags ?? {}) as Record<string, unknown>;
    const name = typeof tags.name === 'string' ? tags.name.trim() : '';
    if (!name) continue;
    const website =
      typeof tags.website === 'string' ? tags.website :
      typeof tags['contact:website'] === 'string' ? tags['contact:website'] : undefined;
    const phone =
      typeof tags.phone === 'string' ? tags.phone :
      typeof tags['contact:phone'] === 'string' ? tags['contact:phone'] : undefined;
    const email =
      typeof tags.email === 'string' ? tags.email :
      typeof tags['contact:email'] === 'string' ? tags['contact:email'] : undefined;
    const type = typeof el.type === 'string' ? el.type : '';
    const id = typeof el.id === 'number' ? String(el.id) : '';
    const city = typeof tags['addr:city'] === 'string' ? tags['addr:city'] : area;
    const country = typeof tags['addr:country'] === 'string' ? tags['addr:country'].toUpperCase() : undefined;
    leads.push({
      businessName: name,
      website: website || undefined,
      phone: phone || undefined,
      // OSM contact tags are SELF-REPORTED by mappers — an email tag is
      // discovered data, NOT a verified deliverable address.
      email: email || undefined,
      city: city || undefined,
      country: country || undefined,
      niche: niche || undefined,
      source: 'openstreetmap',
      sourceUrl: type && id ? `https://www.openstreetmap.org/${type}/${id}` : undefined,
      address: [city, country].filter(Boolean).join(', ') || undefined,
      providerRecordId: id ? `${type}/${id}` : undefined,
    });
    if (leads.length >= limit) break;
  }

  void recordProviderUsage({
    requestId: usageRequestId('openstreetmap', 'business_search', needle, area),
    provider: 'openstreetmap',
    operation: 'business_search',
    units: 1,
    creditCost: 0,
    success: true,
    detail: { results: leads.length },
  });

  if (leads.length === 0) {
    return {
      leads: [],
      error: {
        kind: 'no_results',
        message: `OpenStreetMap has no mapped business named like "${needle}" in "${area}". (OSM coverage depends on local mappers — many businesses are unmapped.)`,
      },
    };
  }
  return { leads: leads.slice(0, limit) };
}

// ═══════════════════════════════════════════════════════════════════
// Hunter.io — Domain Search (EMAIL FINDING — separate capability)
// GET https://api.hunter.io/v2/domain-search?domain=…&api_key=…
// Free tier: 25 searches/month. Requires HUNTER_API_KEY.
// NOT part of the discovery fan-out — #262 requires email finding to
// stay a distinct capability from company discovery.
// ═══════════════════════════════════════════════════════════════════

export interface HunterEmailCandidate {
  value: string;
  firstName: string | null;
  lastName: string | null;
  position: string | null;
  /** Hunter's own 0-100 confidence score (their estimate, not ours). */
  confidence: number | null;
  type: string | null;
}

export interface HunterDomainSearchResult {
  domain: string;
  organization: string | null;
  emails: HunterEmailCandidate[];
  /** Honest note when the free tier is exhausted or key is invalid. */
  error?: AdapterError;
}

export async function hunterDomainSearch(
  domain: string,
  usage?: { userId?: string | null; orgId?: string | null }
): Promise<HunterDomainSearchResult> {
  const cleanDomain = domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const apiKey = process.env.HUNTER_API_KEY;
  if (!cleanDomain || !cleanDomain.includes('.')) {
    return { domain: cleanDomain, organization: null, emails: [], error: { kind: 'invalid_targeting', message: `Not a valid domain: "${domain}"` } };
  }
  if (!apiKey || !apiKey.trim()) {
    return {
      domain: cleanDomain,
      organization: null,
      emails: [],
      error: {
        kind: 'not_configured',
        message:
          'Hunter is not connected. Add HUNTER_API_KEY (hunter.io → API — free tier is 25 searches/month) to find email addresses for a domain.',
      },
    };
  }

  try {
    const res = await fetch(
      `https://api.hunter.io/v2/domain-search?domain=${encodeURIComponent(cleanDomain)}&limit=10&api_key=${encodeURIComponent(apiKey)}`,
      { signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) }
    );
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.status === 401) {
      return { domain: cleanDomain, organization: null, emails: [], error: { kind: 'not_configured', message: 'Hunter rejected the API key (HTTP 401). Verify HUNTER_API_KEY.' } };
    }
    if (res.status === 429) {
      return {
        domain: cleanDomain,
        organization: null,
        emails: [],
        error: { kind: 'rate_limited', message: 'Hunter rate/monthly limit reached (free tier: 25 searches/month). Wait for the quota window or upgrade.', retryAfterMinutes: 60 },
      };
    }
    if (!res.ok) {
      return { domain: cleanDomain, organization: null, emails: [], error: { kind: 'api_error', message: `Hunter API error (HTTP ${res.status}).` } };
    }
    const data = (body.data ?? {}) as Record<string, unknown>;
    const emailsRaw = Array.isArray(data.emails) ? (data.emails as Record<string, unknown>[]) : [];
    const emails: HunterEmailCandidate[] = emailsRaw
      .map((e) => ({
        value: typeof e.value === 'string' ? e.value.toLowerCase() : '',
        firstName: typeof e.first_name === 'string' && e.first_name ? e.first_name : null,
        lastName: typeof e.last_name === 'string' && e.last_name ? e.last_name : null,
        position: typeof e.position === 'string' && e.position ? e.position : null,
        confidence: typeof e.confidence === 'number' ? e.confidence : null,
        type: typeof e.type === 'string' ? e.type : null,
      }))
      .filter((e) => e.value);

    void recordProviderUsage({
      requestId: usageRequestId('hunter', 'domain_search', cleanDomain),
      userId: usage?.userId ?? null,
      orgId: usage?.orgId ?? null,
      provider: 'hunter',
      operation: 'domain_search',
      units: 1,
      creditCost: 1,
      success: true,
      detail: { emails: emails.length },
    });

    return {
      domain: cleanDomain,
      organization: typeof data.organization === 'string' ? data.organization : null,
      emails,
    };
  } catch (e) {
    return {
      domain: cleanDomain,
      organization: null,
      emails: [],
      error: { kind: 'api_error', message: `Hunter search failed: ${e instanceof Error ? e.message : String(e)}` },
    };
  }
}
