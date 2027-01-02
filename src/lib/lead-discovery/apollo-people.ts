// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Apollo People Search / Enrichment / Key Validation
// (#190 — Apollo discovery integration, complete adapter surface)
//
// Official Apollo.io API v1 (https://docs.apollo.io), authenticated with
// the X-Api-Key header. NO scraping, NO invented data — every field
// below comes from the provider response or is honestly omitted.
//
//   People search    : POST /api/v1/mixed_people/api_search
//   Company enrich   : GET  /api/v1/organizations/enrich?domain=…
//   Key validation   : GET  /api/v1/users/api_profile (no credits)
//
// CREDIT HONESTY: people search costs 1 Apollo credit per result page
// (up to 100/page). Enrichment costs credits per matched record — the
// adapter only enriches when explicitly requested. Key validation
// (api_profile) is free. Usage is recorded per operation via
// ProviderUsageEvent (idempotent per requestId).
//
// EMAIL HONESTY: Apollo people SEARCH results do not reveal contact
// emails (only `has_email` / `email_status` hints). The adapter never
// fabricates an email address; it records the provider hint in the
// lead notes and leaves email enrichment to the explicit enrichment
// operation (which the owner must authorize — it spends credits).
// ═══════════════════════════════════════════════════════════════════

import type { DiscoveredLead, AdapterResult, AdapterError } from './source-adapters';
import { recordProviderUsage, usageRequestId } from './provider-usage';

const APOLLO_BASE = 'https://api.apollo.io/api/v1';
const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_PROVIDER_PAGES = 5;

export interface ApolloPeopleSearchParams {
  /** Free-text role/niche keywords, e.g. "sales director" or "dental". */
  titles: string;
  /** Location filter (person or organization location, e.g. "California, US" / "Mumbai"). */
  location?: string;
  /** Organization keyword filter (e.g. "B2B SaaS", "dental clinics"). */
  organizationKeywords?: string;
  maxResults?: number;
  /** Page size per provider call (1-100; each page costs 1 credit). */
  perPage?: number;
}

export interface ApolloPeoplePerson {
  /** Apollo person id (provider-stable record id). */
  id: string;
  firstName: string;
  /** Provider-obfuscated last name (e.g. "Mo***s") — stored as returned. */
  lastName: string;
  title: string | null;
  /** Provider hint ONLY — never an actual email address from search. */
  hasEmail: boolean;
  emailStatus: string | null;
  linkedinUrl: string | null;
  photoUrl: string | null;
  organizationName: string | null;
  organizationWebsite: string | null;
  organizationLinkedIn: string | null;
  primaryDomain: string | null;
  city: string | null;
  country: string | null;
}

export interface ApolloEnrichedOrganization {
  apolloId: string;
  name: string;
  websiteUrl: string | null;
  linkedinUrl: string | null;
  phone: string | null;
  city: string | null;
  country: string | null;
  state: string | null;
  estimatedNumEmployees: number | null;
  industry: string | null;
  language: string | null;
  foundedYear: number | null;
}

function apolloHeaders(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-cache',
    accept: 'application/json',
    'X-Api-Key': apiKey,
  };
}

function classifyHttpError(status: number, text: string): AdapterError {
  if (status === 401) {
    return {
      kind: 'not_configured',
      message:
        'Apollo rejected the API key (HTTP 401). Regenerate the key in Apollo → Settings → Integrations → API Keys and update APOLLO_API_KEY.',
    };
  }
  if (status === 403) {
    return {
      kind: 'api_error',
      message: `Apollo refused the request (HTTP 403 — key scope or plan restriction): ${text.slice(0, 200)}`,
    };
  }
  if (status === 429) {
    return { kind: 'rate_limited', message: 'Apollo rate limit reached. Try again shortly.', retryAfterMinutes: 2 };
  }
  return { kind: 'api_error', message: `Apollo API error (HTTP ${status}): ${text.slice(0, 200)}` };
}

function apiKeyOrError(): { apiKey: string } | { error: AdapterError } {
  const apiKey = process.env.APOLLO_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    return {
      error: {
        kind: 'not_configured',
        message:
          'Apollo is not connected. Add APOLLO_API_KEY (Apollo → Settings → Integrations → API Keys, scoped key with People Search enabled) to search people.',
      },
    };
  }
  return { apiKey };
}

// ── People search ────────────────────────────────────────────────────

/**
 * Search Apollo PEOPLE (net-new prospects) via the documented
 * mixed_people/api_search endpoint. Costs 1 Apollo credit per result
 * page (≤100 people/page). Returns normalized people — search results
 * NEVER include actual email addresses (only provider hints), and this
 * adapter never invents them.
 */
export async function searchApolloPeople(params: ApolloPeopleSearchParams & {
  /** Central provider-credential resolver override (workspace BYOK). */
  apiKeyOverride?: string | null;
}): Promise<{
  people: ApolloPeoplePerson[];
  totalEntries: number | null;
  pagesFetched: number;
  error?: AdapterError;
}> {
  const key = params.apiKeyOverride
    ? { apiKey: params.apiKeyOverride }
    : apiKeyOrError();
  if ('error' in key) return { people: [], totalEntries: null, pagesFetched: 0, error: key.error };
  const apiKey = key.apiKey;

  const maxResults = Math.max(1, Math.min(params.maxResults ?? 25, 200));
  const perPage = Math.max(1, Math.min(params.perPage ?? Math.min(maxResults, 100), 100));

  const people: ApolloPeoplePerson[] = [];
  let totalEntries: number | null = null;
  let page = 0;

  while (people.length < maxResults && page < MAX_PROVIDER_PAGES) {
    page += 1;
    const url = new URL(`${APOLLO_BASE}/mixed_people/api_search`);
    url.searchParams.set('per_page', String(perPage));
    url.searchParams.set('page', String(page));
    if (params.titles?.trim()) url.searchParams.append('person_titles[]', params.titles.trim());
    if (params.location?.trim()) {
      url.searchParams.append('person_locations[]', params.location.trim());
      url.searchParams.append('organization_locations[]', params.location.trim());
    }
    if (params.organizationKeywords?.trim()) {
      url.searchParams.append('q_organization_keyword_tags[]', params.organizationKeywords.trim());
    }

    let data: Record<string, unknown>;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: apolloHeaders(apiKey),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
      const text = await res.text();
      if (!res.ok) {
        return { people, totalEntries, pagesFetched: page - 1, error: classifyHttpError(res.status, text) };
      }
      data = JSON.parse(text) as Record<string, unknown>;
    } catch (e) {
      return {
        people,
        totalEntries,
        pagesFetched: page - 1,
        error: { kind: 'api_error', message: `Apollo people search failed: ${e instanceof Error ? e.message : String(e)}` },
      };
    }

    if (typeof data.total_entries === 'number') totalEntries = data.total_entries;
    const rawPeople = Array.isArray(data.people) ? (data.people as Record<string, unknown>[]) : [];
    if (rawPeople.length === 0) break;

    for (const p of rawPeople) {
      const id = typeof p.id === 'string' ? p.id : '';
      const firstName = typeof p.first_name === 'string' ? p.first_name : '';
      const lastName =
        typeof p.last_name_obfuscated === 'string'
          ? p.last_name_obfuscated
          : typeof p.last_name === 'string'
            ? p.last_name
            : '';
      if (!id || (!firstName && !lastName)) continue;
      const org = (p.organization ?? {}) as Record<string, unknown>;
      people.push({
        id,
        firstName,
        lastName,
        title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : null,
        hasEmail: p.has_email === true,
        emailStatus:
          typeof p.email_status === 'string' && p.email_status.trim()
            ? p.email_status.trim().toLowerCase()
            : null,
        linkedinUrl: typeof p.linkedin_url === 'string' && p.linkedin_url.trim() ? p.linkedin_url.trim() : null,
        photoUrl: typeof p.photo_url === 'string' && p.photo_url.trim() ? p.photo_url.trim() : null,
        organizationName: typeof org.name === 'string' && org.name.trim() ? org.name.trim() : null,
        organizationWebsite:
          typeof org.website_url === 'string' && org.website_url.trim() ? org.website_url.trim() : null,
        organizationLinkedIn:
          typeof org.linkedin_url === 'string' && org.linkedin_url.trim() ? org.linkedin_url.trim() : null,
        primaryDomain: typeof org.primary_domain === 'string' && org.primary_domain.trim() ? org.primary_domain.trim() : null,
        city: typeof org.city === 'string' && org.city.trim() ? org.city.trim() : null,
        country: typeof org.country === 'string' && org.country.trim() ? org.country.trim() : null,
      });
    }
    if (rawPeople.length < perPage) break; // last page
    if (people.length >= maxResults) break;
  }

  // Usage: 1 Apollo credit per search page actually fetched.
  void recordProviderUsage({
    requestId: usageRequestId('apollo', 'people_search', params.titles, params.location ?? '', params.organizationKeywords ?? '', page, maxResults),
    provider: 'apollo',
    operation: 'people_search',
    units: page,
    creditCost: page,
    success: people.length > 0,
    detail: { people: people.length, pages: page },
  });

  return { people: people.slice(0, maxResults), totalEntries, pagesFetched: page };
}

/** Convert Apollo people results into pipeline DiscoveredLead records. */
export function apolloPeopleToDiscoveredLeads(people: ApolloPeoplePerson[], niche: string): DiscoveredLead[] {
  return people
    .filter((p) => p.organizationName) // pipeline leads are company-centred
    .map((p) => {
      // HONEST: search results never include actual email addresses —
      // only provider hints, recorded as visible context (never data).
      const emailHints: string[] = [];
      if (p.hasEmail) emailHints.push('Apollo indicates an email exists (unlock requires Apollo enrichment credits)');
      if (p.emailStatus && p.emailStatus !== 'unavailable') emailHints.push(`email_status: ${p.emailStatus}`);
      return {
        businessName: p.organizationName as string,
        ownerName: [p.firstName, p.lastName].filter(Boolean).join(' ') || undefined,
        title: p.title ?? undefined,
        website: p.organizationWebsite ?? p.primaryDomain ?? undefined,
        linkedin: p.linkedinUrl ?? p.organizationLinkedIn ?? undefined,
        city: p.city ?? undefined,
        country: p.country ?? undefined,
        niche: niche || undefined,
        source: 'apollo',
        sourceUrl: p.linkedinUrl ?? p.organizationWebsite ?? p.primaryDomain ?? undefined,
        providerRecordId: p.id,
        address: emailHints.length > 0 ? emailHints.join(' · ') : undefined,
      };
    });
}

// ── Company enrichment (explicit, costs credits) ───────────────────

/**
 * Enrich ONE organization by domain via the documented
 * /api/v1/organizations/enrich endpoint. This SPENDS Apollo credits —
 * only call it on explicit user action. Returns null when Apollo has no
 * match (honest no-data, never fabricated).
 */
export async function enrichApolloOrganization(
  domain: string,
  usage?: { userId?: string | null; orgId?: string | null },
  apiKeyOverride?: string | null
): Promise<{ organization: ApolloEnrichedOrganization | null; error?: AdapterError }> {
  const key = apiKeyOverride ? { apiKey: apiKeyOverride } : apiKeyOrError();
  if ('error' in key) return { organization: null, error: key.error };
  const apiKey = key.apiKey;

  const cleanDomain = domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!cleanDomain || !cleanDomain.includes('.')) {
    return { organization: null, error: { kind: 'invalid_targeting', message: `Not a valid domain for enrichment: "${domain}"` } };
  }

  const url = new URL(`${APOLLO_BASE}/organizations/enrich`);
  url.searchParams.set('domain', cleanDomain);
  let data: Record<string, unknown>;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: apolloHeaders(apiKey),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) return { organization: null, error: classifyHttpError(res.status, text) };
    data = JSON.parse(text) as Record<string, unknown>;
  } catch (e) {
    return {
      organization: null,
      error: { kind: 'api_error', message: `Apollo enrichment failed: ${e instanceof Error ? e.message : String(e)}` },
    };
  }

  const org = (data.organization ?? null) as Record<string, unknown> | null;
  if (!org || typeof org.id !== 'string') {
    // Apollo found no match — honest empty result (404-style semantics).
    return { organization: null };
  }

  void recordProviderUsage({
    requestId: usageRequestId('apollo', 'organization_enrich', cleanDomain),
    userId: usage?.userId ?? null,
    orgId: usage?.orgId ?? null,
    provider: 'apollo',
    operation: 'organization_enrich',
    units: 1,
    creditCost: 1,
    success: true,
    detail: { domain: cleanDomain },
  });

  return {
    organization: {
      apolloId: org.id,
      name: typeof org.name === 'string' ? org.name : cleanDomain,
      websiteUrl: typeof org.website_url === 'string' && org.website_url ? org.website_url : null,
      linkedinUrl: typeof org.linkedin_url === 'string' && org.linkedin_url ? org.linkedin_url : null,
      phone:
        typeof org.phone === 'string' && org.phone
          ? org.phone
          : typeof org.sanitized_phone === 'string' && org.sanitized_phone
            ? org.sanitized_phone
            : null,
      city: typeof org.city === 'string' ? org.city : null,
      state: typeof org.state === 'string' ? org.state : null,
      country: typeof org.country === 'string' ? org.country : null,
      estimatedNumEmployees:
        typeof org.estimated_num_employees === 'number'
          ? org.estimated_num_employees
          : typeof org.estimated_num_employees === 'string' && org.estimated_num_employees.trim() !== ''
            ? parseInt(org.estimated_num_employees, 10) || null
            : null,
      industry: typeof org.industry === 'string' && org.industry ? org.industry : null,
      language: typeof org.language === 'string' && org.language ? org.language : null,
      foundedYear: typeof org.founded_year === 'number' ? org.founded_year : null,
    },
  };
}

// ── API key validation (free, explicit user action) ─────────────────

export interface ApolloKeyValidation {
  valid: boolean;
  /** Profile summary Apollo returned (no secrets). */
  accountEmail: string | null;
  accountName: string | null;
  plan: string | null;
  message: string;
}

/**
 * Validate APOLLO_API_KEY against the documented, credit-free
 * /api/v1/users/api_profile endpoint. Only called from the explicit
 * "Test connection" action in Settings — never as a background probe.
 */
export async function validateApolloApiKey(apiKeyOverride?: string | null): Promise<ApolloKeyValidation> {
  const key = apiKeyOverride ? { apiKey: apiKeyOverride } : apiKeyOrError();
  if ('error' in key) {
    return { valid: false, accountEmail: null, accountName: null, plan: null, message: key.error.message };
  }

  try {
    const res = await fetch(`${APOLLO_BASE}/users/api_profile`, {
      method: 'GET',
      headers: apolloHeaders(key.apiKey),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    const text = await res.text();
    if (res.status === 401) {
      return {
        valid: false,
        accountEmail: null,
        accountName: null,
        plan: null,
        message: 'Apollo rejected the API key (HTTP 401). Regenerate the key in Apollo → Settings → Integrations → API Keys.',
      };
    }
    if (res.status === 403) {
      return {
        valid: false,
        accountEmail: null,
        accountName: null,
        plan: null,
        message: `Apollo refused the key (HTTP 403 — likely a scoped key without profile access, or plan restriction). Search may still work; verify the key scopes. ${text.slice(0, 120)}`,
      };
    }
    if (!res.ok) {
      return {
        valid: false,
        accountEmail: null,
        accountName: null,
        plan: null,
        message: `Apollo profile check failed (HTTP ${res.status}).`,
      };
    }
    const data = JSON.parse(text) as Record<string, unknown>;
    const user = (data.user ?? {}) as Record<string, unknown>;
    const email = typeof user.email === 'string' ? user.email : null;
    const name = typeof user.name === 'string' ? user.name : null;
    const plan = typeof user.plan === 'string' ? user.plan : null;
    return {
      valid: true,
      accountEmail: email,
      accountName: name,
      plan,
      message: `Apollo key is valid${email ? ` (account: ${email})` : ''}. People/organization search will spend credits as documented.`,
    };
  } catch (e) {
    return {
      valid: false,
      accountEmail: null,
      accountName: null,
      plan: null,
      message: `Could not reach Apollo: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}
