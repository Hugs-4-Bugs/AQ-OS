// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Discovery Source Registry (#262)
//
// Single source of truth for every lead-discovery source:
//   - What env vars / credentials it needs
//   - Whether it is currently usable (connected / not_configured / error)
//   - The exact user-facing configuration message to show when unusable
//   - Capabilities, pricing, coverage, attribution and terms labels
//
// PRINCIPLE: a source is only "usable" when its real credentials exist.
// Discovery NEVER runs against an unconfigured source and NEVER returns
// fake, mock, or placeholder leads.
//
// #262 CATALOGUE RULES:
//   - Every entry labels the CAPABILITIES it provides as distinct
//     concepts (company discovery / people discovery / enrichment /
//     email finding / email verification / web research / geocoding).
//   - Every entry labels PRICING honestly: sources requiring a paid API
//     plan are recorded for documentation but are NOT selectable
//     (requiresPaidPlan) — no cosmetic dropdown entries without working
//     adapters.
//   - Free public sources state their attribution obligations.
// ═══════════════════════════════════════════════════════════════════

export type DiscoverySourceId =
  | 'apollo'
  | 'ai_search'
  | 'google_maps'
  | 'google_business'
  | 'justdial'
  | 'indiamart'
  | 'yelp'
  | 'yellow_pages'
  | 'sulekha'
  | 'linkedin'
  | 'instagram'
  | 'facebook'
  // #262 — global public/free sources
  | 'gleif'
  | 'sec_edgar'
  | 'companies_house'
  | 'wikidata'
  | 'openstreetmap'
  // #262 — email finding (separate capability, not discovery fan-out)
  | 'hunter'
  // #262 — paid/evaluation catalogue entries (documented, NOT selectable)
  | 'opencorporates'
  | 'people_data_labs';

export type SourceStatus = 'connected' | 'not_configured' | 'error';

/** The distinct capability categories a source can provide (#262 §5). */
export type SourceCapability =
  | 'company_discovery'
  | 'people_discovery'
  | 'enrichment'
  | 'email_finding'
  | 'email_verification'
  | 'web_research'
  | 'geocoding';

/** Honest pricing classification (#262 §8). */
export type SourcePricing =
  | 'free' // no credentials, no cost, open terms
  | 'free_tier' // API key required, free usage tier available
  | 'paid'; // paid API plan required for meaningful use

export interface SourceEnvVar {
  /** Exact environment variable name (safe to display — never the value). */
  name: string;
  /** Human label, e.g. "API Key". */
  label: string;
  /** Whether the source cannot run without it. */
  required: boolean;
}

export interface SourceMeta {
  id: DiscoverySourceId;
  label: string;
  /** ai = built-in AI web search, api = official vendor API, scrape = public web scraping. */
  type: 'ai' | 'api' | 'scrape';
  description: string;
  /** Required env vars — all must be present for an "api" source to run. */
  requiredEnvVars: SourceEnvVar[];
  /** Optional env vars that unlock extra behaviour. */
  optionalEnvVars: SourceEnvVar[];
  /** Where the user can obtain the credentials. */
  signupUrl?: string;
  /** Honest caveats shown in Settings (e.g. partner access required). */
  notes?: string;
  /** Free sources that need zero configuration. */
  noSetupRequired?: boolean;
  /**
   * Declared geographic coverage (spec §5: distinguish unsupported
   * coverage from a genuine zero-result search). Canonical ISO country
   * names. Absent = worldwide-capable (provider accepts any location).
   */
  coverage?: {
    countries: string[];
    /** User-facing explanation of the limitation. */
    note: string;
  };
  /** #262 — capabilities this source actually provides. */
  capabilities: SourceCapability[];
  /** #262 — honest pricing classification. */
  pricing: SourcePricing;
  /**
   * #262 — attribution obligations for open-data sources (shown in the
   * catalogue and on results where required by the license).
   */
  attribution?: string;
  /**
   * #262 — the provider's documented rate limit, when known (displayed
   * so users understand the throttling behaviour).
   */
  rateLimit?: string;
  /**
   * #262 — paid/evaluated-but-not-implemented sources: recorded in the
   * catalogue for documentation only. Never selectable, never faked.
   */
  requiresPaidPlan?: boolean;
}

export interface SourceStatusInfo extends SourceMeta {
  status: SourceStatus;
  /** Exact message shown to the user when the source cannot run. */
  configMessage: string;
}

// ═══════════════════════════════════════════════════════════════════
// REGISTRY DEFINITION
// ═══════════════════════════════════════════════════════════════════

/** Check that at least one of the given env var names has a non-empty value. */
function anyEnvSet(names: string[]): boolean {
  return names.some((n) => {
    const v = process.env[n];
    return typeof v === 'string' && v.trim().length > 0;
  });
}

/** Check that ALL of the given env var names have non-empty values. */
function allEnvSet(names: string[]): boolean {
  return names.every((n) => {
    const v = process.env[n];
    return typeof v === 'string' && v.trim().length > 0;
  });
}

export const DISCOVERY_SOURCE_REGISTRY: SourceMeta[] = [
  {
    id: 'apollo',
    label: 'Apollo (Primary)',
    type: 'api',
    description:
      'B2B companies from the official Apollo.io Organization Search API: name, website, phone, LinkedIn, headcount and location. Apollo is the primary, first-priority discovery source.',
    requiredEnvVars: [
      { name: 'APOLLO_API_KEY', label: 'Apollo API Key (scoped, Organization Search)', required: true },
    ],
    optionalEnvVars: [],
    signupUrl: 'https://app.apollo.io/#/settings/integrations/api-key',
    notes:
      'Create the key in Apollo → Settings → Integrations → API Keys (scoped key with the Organization Search endpoint enabled; a master key also works but is not recommended). Free Apollo accounts must be registered with a work email to use search endpoints. Each search page costs 1 Apollo credit (up to 100 results per page) — the adapter is bounded by your per-run result limits. People search and organization enrichment spend credits per record and only run on explicit action.',
    capabilities: ['company_discovery', 'people_discovery', 'enrichment'],
    pricing: 'free_tier',
    rateLimit: 'Apollo plan-based quotas (HTTP 429 surfaced with a retry window)',
  },
  {
    id: 'ai_search',
    label: 'AI Search',
    type: 'ai',
    description:
      'AI-powered web search that finds real businesses from live search engine results. No API key setup required.',
    requiredEnvVars: [],
    optionalEnvVars: [],
    noSetupRequired: true,
    capabilities: ['company_discovery', 'web_research'],
    pricing: 'free',
  },
  {
    id: 'google_maps',
    label: 'Google Maps',
    type: 'api',
    description:
      'Real businesses from the official Google Places API: name, address, phone, website, rating and place ID.',
    requiredEnvVars: [
      { name: 'GOOGLE_MAPS_API_KEY', label: 'API Key', required: true },
    ],
    optionalEnvVars: [],
    signupUrl:
      'https://console.cloud.google.com/apis/library/places-backend.googleapis.com',
    notes:
      'Enable the Places API on a Google Cloud project and create an API key with Places restrictions. Google Places is metered pricing (a free monthly credit applies) — searches cost Google Places quota.',
    capabilities: ['company_discovery', 'geocoding'],
    pricing: 'paid',
    rateLimit: 'Google Cloud quota (default 1,800 requests/minute — check your project)',
  },
  {
    id: 'google_business',
    label: 'Google Business',
    type: 'api',
    description:
      'Business profiles via the official Google Places API (same key as Google Maps).',
    requiredEnvVars: [
      { name: 'GOOGLE_MAPS_API_KEY', label: 'API Key', required: true },
    ],
    optionalEnvVars: [],
    signupUrl:
      'https://console.cloud.google.com/apis/library/places-backend.googleapis.com',
    capabilities: ['company_discovery'],
    pricing: 'paid',
  },
  {
    id: 'yelp',
    label: 'Yelp',
    type: 'api',
    description:
      'Real businesses from the Yelp Fusion API: name, phone, address, rating, categories and Yelp listing URL.',
    requiredEnvVars: [{ name: 'YELP_API_KEY', label: 'API Key', required: true }],
    optionalEnvVars: [],
    signupUrl: 'https://www.yelp.com/developers/v3/manage_app',
    notes:
      'Yelp Fusion basic access is a free tier (non-commercial evaluation terms; production/commercial use requires Yelp approval or a paid arrangement — see Yelp Fusion terms). Attribution required when displaying Yelp data.',
    capabilities: ['company_discovery'],
    pricing: 'free_tier',
    attribution: 'Yelp Fusion data is subject to Yelp\'s display and attribution terms.',
    rateLimit: 'Yelp Fusion tier-based daily quotas',
  },
  {
    id: 'linkedin',
    label: 'LinkedIn',
    type: 'api',
    description:
      'Companies from the official LinkedIn Organization Search API.',
    requiredEnvVars: [
      { name: 'LINKEDIN_CLIENT_ID', label: 'Client ID', required: true },
      { name: 'LINKEDIN_CLIENT_SECRET', label: 'Client Secret', required: true },
    ],
    optionalEnvVars: [],
    signupUrl: 'https://www.linkedin.com/developers/apps',
    notes:
      'Organization Search requires LinkedIn Marketing API partner approval. If LinkedIn rejects the call, the exact API error is shown — no substitute data is returned.',
    capabilities: ['company_discovery'],
    pricing: 'free_tier',
  },
  {
    id: 'justdial',
    label: 'JustDial',
    type: 'api',
    description:
      'Business listings via the JustDial partner API.',
    requiredEnvVars: [
      { name: 'JUSTDIAL_API_KEY', label: 'API Key', required: true },
    ],
    optionalEnvVars: [
      { name: 'JUSTDIAL_API_URL', label: 'Partner API Endpoint URL', required: false },
    ],
    notes:
      'JustDial issues API access through partner onboarding. Set JUSTDIAL_API_KEY plus JUSTDIAL_API_URL (the endpoint URL provided by JustDial).',
    capabilities: ['company_discovery'],
    pricing: 'paid',
  },
  {
    id: 'indiamart',
    label: 'IndiaMart',
    type: 'api',
    description:
      'Real buyer enquiries from your own IndiaMart account via the official Lead Manager API.',
    requiredEnvVars: [
      { name: 'INDIAMART_API_KEY', label: 'Access Token', required: true },
    ],
    optionalEnvVars: [],
    signupUrl: 'https://crm.indiamart.com/',
    notes:
      'Uses the IndiaMart Lead Manager API, which returns enquiries from YOUR IndiaMart seller account filtered by your niche keywords.',
    capabilities: ['company_discovery'],
    pricing: 'free_tier',
  },
  {
    id: 'facebook',
    label: 'Facebook',
    type: 'api',
    description:
      'Business Pages from the official Facebook Graph API Pages Search.',
    requiredEnvVars: [
      { name: 'FACEBOOK_APP_ID', label: 'App ID', required: true },
      { name: 'FACEBOOK_APP_SECRET', label: 'App Secret', required: true },
    ],
    optionalEnvVars: [],
    signupUrl: 'https://developers.facebook.com/apps',
    notes:
      'Pages Search may require additional App Review permissions from Meta. If Meta rejects the call, the exact API error is shown.',
    capabilities: ['company_discovery'],
    pricing: 'free_tier',
  },
  {
    id: 'instagram',
    label: 'Instagram',
    type: 'api',
    description:
      'Business accounts via the Instagram / Meta Graph API.',
    requiredEnvVars: [
      { name: 'INSTAGRAM_APP_ID', label: 'App ID', required: true },
    ],
    optionalEnvVars: [
      { name: 'INSTAGRAM_APP_SECRET', label: 'App Secret', required: false },
    ],
    signupUrl: 'https://developers.facebook.com/apps',
    notes:
      'Instagram restricts search to approved business tokens. If Meta rejects the call, the exact API error is shown — no substitute data is returned.',
    capabilities: ['company_discovery'],
    pricing: 'free_tier',
  },
  {
    id: 'yellow_pages',
    label: 'Yellow Pages',
    type: 'scrape',
    description:
      'Live results scraped from yellowpages.com search pages: business name, phone, address, website and category.',
    requiredEnvVars: [],
    optionalEnvVars: [],
    noSetupRequired: true,
    coverage: {
      countries: ['United States'],
      note: 'yellowpages.com covers US businesses. Searches in other countries run against this source return no listings — that is a coverage limit, not a system failure.',
    },
    capabilities: ['company_discovery'],
    pricing: 'free',
  },
  {
    id: 'sulekha',
    label: 'Sulekha',
    type: 'scrape',
    description:
      'Live results scraped from sulekha.com search pages: business name, phone, location and category.',
    requiredEnvVars: [],
    optionalEnvVars: [],
    noSetupRequired: true,
    coverage: {
      countries: ['India'],
      note: 'sulekha.com covers Indian businesses. Searches in other countries run against this source return no listings — that is a coverage limit, not a system failure.',
    },
    capabilities: ['company_discovery'],
    pricing: 'free',
  },

  // ── #262: global public/free sources ──────────────────────────────

  {
    id: 'gleif',
    label: 'GLEIF (LEI Registry)',
    type: 'api',
    description:
      'Legal entities worldwide from the official GLEIF API (LEI records, full-text search). Free, no API key. Covers entities that hold a Legal Entity Identifier — primarily financial-market participants.',
    requiredEnvVars: [],
    optionalEnvVars: [],
    noSetupRequired: true,
    notes:
      'Open data published by the Global Legal Entity Identifier Foundation. Coverage is limited to LEI holders — a subset of all businesses — and is labelled as such in results.',
    coverage: {
      countries: [],
      note: 'Worldwide, but only legal entities that carry an LEI registration.',
    },
    capabilities: ['company_discovery'],
    pricing: 'free',
    attribution: 'Source: Global Legal Entity Identifier Foundation (GLEIF), gleif.org — LEI data is open data.',
    rateLimit: '~60 requests/minute per client (GLEIF guidance)',
  },
  {
    id: 'sec_edgar',
    label: 'SEC EDGAR (US issuers)',
    type: 'api',
    description:
      'US public companies from the official SEC EDGAR company directory (company_tickers.json). Free, no API key; an identifying User-Agent with contact email is required by sec.gov policy.',
    requiredEnvVars: [],
    optionalEnvVars: [
      { name: 'PUBLIC_API_CONTACT_EMAIL', label: 'Contact email used in the required public-API User-Agent', required: false },
    ],
    noSetupRequired: true,
    notes:
      'US Securities and Exchange Commission public data. Covers REGISTERED PUBLIC ISSUERS only — most local businesses are not listed. Set PUBLIC_API_CONTACT_EMAIL to your real contact address to comply with SEC fair-access policy.',
    coverage: {
      countries: ['United States'],
      note: 'US-registered public issuers only. A genuine empty result is common for local-business niches.',
    },
    capabilities: ['company_discovery'],
    pricing: 'free',
    attribution: 'Data provided by the U.S. Securities and Exchange Commission (EDGAR).',
    rateLimit: 'SEC fair-access policy — low volume, self-throttled (one cached directory fetch per day)',
  },
  {
    id: 'companies_house',
    label: 'UK Companies House',
    type: 'api',
    description:
      'UK-registered companies from the official Companies House Public Data API: name, number, status and registered office address. Free public-data tier.',
    requiredEnvVars: [
      { name: 'COMPANIES_HOUSE_API_KEY', label: 'API Key (Register Read)', required: true },
    ],
    optionalEnvVars: [],
    signupUrl: 'https://developer.company-information.service.gov.uk/',
    notes:
      'Create a free application at developer.company-information.service.gov.uk (REGISTERED READ profile) and use its API key. UK-registered companies only.',
    coverage: {
      countries: ['United Kingdom'],
      note: 'Companies registered in the United Kingdom only.',
    },
    capabilities: ['company_discovery'],
    pricing: 'free_tier',
    attribution: 'Contains public sector information licensed under the Open Government Licence v3.0 (Companies House).',
    rateLimit: 'Companies House fair-use limits (600 requests per 5 minutes by default)',
  },
  {
    id: 'wikidata',
    label: 'Wikidata',
    type: 'api',
    description:
      'Notable organizations documented in Wikidata (SPARQL EntitySearch + business-type filter), with official websites and country. Free, CC0, no API key.',
    requiredEnvVars: [],
    optionalEnvVars: [
      { name: 'PUBLIC_API_CONTACT_EMAIL', label: 'Contact email used in the required WMF User-Agent', required: false },
    ],
    noSetupRequired: true,
    notes:
      'Wikidata is a community-edited knowledge base: coverage skews to notable organizations and data can be incomplete. Results link back to the Wikidata entity for verification.',
    coverage: {
      countries: [],
      note: 'Worldwide, but only entities documented in Wikidata (notability-weighted).',
    },
    capabilities: ['company_discovery'],
    pricing: 'free',
    attribution: 'Wikidata (wikidata.org) — CC0 1.0 public domain dedication.',
    rateLimit: 'Wikimedia Query Service etiquette — one query per search, identifying User-Agent',
  },
  {
    id: 'openstreetmap',
    label: 'OpenStreetMap',
    type: 'api',
    description:
      'Businesses with contact tags (website/phone/email) from the official OpenStreetMap Overpass API. Free, no key; a city/area and a name keyword are required.',
    requiredEnvVars: [],
    optionalEnvVars: [
      { name: 'PUBLIC_API_CONTACT_EMAIL', label: 'Contact email used in the identifying User-Agent', required: false },
    ],
    noSetupRequired: true,
    notes:
      'Coverage depends on local mappers — many businesses are unmapped. Contact details are self-reported map data, NOT verified contact points (an email tag is discovered data, never a verified deliverable address). Worldwide coverage.',
    capabilities: ['company_discovery', 'geocoding'],
    pricing: 'free',
    attribution: '© OpenStreetMap contributors — data licensed under the Open Database Licence (ODbL).',
    rateLimit: 'Shared Overpass infrastructure — one bounded query per search run',
  },
  {
    id: 'hunter',
    label: 'Hunter (Email Finding)',
    type: 'api',
    description:
      'Finds candidate email addresses for a domain via the official Hunter.io Domain Search API. This is an EMAIL FINDING capability — separate from company discovery; it is not part of the "search all sources" fan-out.',
    requiredEnvVars: [
      { name: 'HUNTER_API_KEY', label: 'Hunter API Key', required: true },
    ],
    optionalEnvVars: [],
    signupUrl: 'https://hunter.io/users/api-key',
    notes:
      'Hunter free tier: 25 searches/month. Found addresses are CANDIDATES with a provider confidence score — they are not verified deliverable inboxes; run them through email verification (#191/#223) before outreach.',
    capabilities: ['email_finding'],
    pricing: 'free_tier',
    rateLimit: 'Hunter plan quotas (free: 25 domain searches/month)',
  },

  // ── #262: paid/evaluated catalogue entries (documented, NOT implemented) ──

  {
    id: 'opencorporates',
    label: 'OpenCorporates (API — paid)',
    type: 'api',
    description:
      'Global company-registry data (200M+ companies) behind the OpenCorporates API. RECORDED FOR DOCUMENTATION ONLY: the self-serve API starts at £2,250/year; free access is limited to "Permitted Users" (journalists, academics, charities) under share-alike keys. Commercial use requires a paid plan.',
    requiredEnvVars: [
      { name: 'OPENCORPORATES_API_TOKEN', label: 'Enterprise/API token (paid plan)', required: true },
    ],
    optionalEnvVars: [],
    signupUrl: 'https://opencorporates.com/pricing',
    notes:
      'No adapter is implemented: commercial API access requires a paid OpenCorporates plan (Essentials £2,250/year+). The website search is free for personal use, but the API is not free for commercial use and its terms must be respected — this source will not be enabled until the owner purchases a plan.',
    capabilities: ['company_discovery', 'enrichment'],
    pricing: 'paid',
    requiresPaidPlan: true,
  },
  {
    id: 'people_data_labs',
    label: 'People Data Labs (paid)',
    type: 'api',
    description:
      'Person and company enrichment APIs (PDL). RECORDED FOR DOCUMENTATION ONLY: PDL is a paid B2B data provider (trial credits only); person-level data is subject to PDL licensing and regional privacy law.',
    requiredEnvVars: [
      { name: 'PDL_API_KEY', label: 'PDL API Key (paid plan)', required: true },
    ],
    optionalEnvVars: [],
    signupUrl: 'https://www.peopledatalabs.com/',
    notes:
      'No adapter is implemented: PDL requires a paid plan for meaningful volume, and contact-data licensing/consent obligations (GDPR/CCPA) must be reviewed by the owner before any person-data enrichment is enabled.',
    capabilities: ['people_discovery', 'enrichment'],
    pricing: 'paid',
    requiresPaidPlan: true,
  },
];

// ═══════════════════════════════════════════════════════════════════
// STATUS RESOLUTION
// ═══════════════════════════════════════════════════════════════════

/** Env var groups: a source is connected when ALL required groups have at least one set var. */
const EXTRA_STATUS_RULES: Record<
  string,
  { requiresAny: string[][]; errorMessage?: (missing: string) => string }
> = {
  justdial: {
    requiresAny: [['JUSTDIAL_API_KEY']],
    errorMessage: (missing) =>
      `JustDial API key found, but ${missing} is not set. Add the JustDial partner endpoint URL to environment variables (Settings → Integrations → Discovery Sources shows the required names).`,
  },
  instagram: {
    requiresAny: [['INSTAGRAM_APP_ID']],
  },
};

/**
 * Resolve the current status of a single source from the actual environment.
 * Never reads or exposes secret values — only their presence.
 */
export function getSourceStatusInfo(id: DiscoverySourceId): SourceStatusInfo {
  const meta = DISCOVERY_SOURCE_REGISTRY.find((s) => s.id === id);
  if (!meta) {
    return {
      id,
      label: id,
      type: 'api',
      description: '',
      requiredEnvVars: [],
      optionalEnvVars: [],
      capabilities: [],
      pricing: 'paid',
      status: 'error',
      configMessage: `Unknown discovery source: ${id}`,
    };
  }

  // Free / no-setup sources (AI search, scrapers, public registries) are always ready.
  if (meta.noSetupRequired) {
    return { ...meta, status: 'connected', configMessage: '' };
  }

  const requiredNames = meta.requiredEnvVars.filter((v) => v.required).map((v) => v.name);
  const allRequiredSet = allEnvSet(requiredNames);

  if (!allRequiredSet) {
    const missing = requiredNames.filter((n) => !anyEnvSet([n]));
    return {
      ...meta,
      status: 'not_configured',
      configMessage: `${meta.label} requires API configuration. Go to Settings → Integrations to connect this source. Missing: ${missing.join(', ')}.`,
    };
  }

  // Extra rules (e.g. JustDial needs the partner endpoint URL in addition to the key)
  const rule = EXTRA_STATUS_RULES[id];
  if (rule) {
    for (const group of rule.requiresAny) {
      if (!anyEnvSet(group)) {
        return {
          ...meta,
          status: 'error',
          configMessage: rule.errorMessage
            ? rule.errorMessage(group.join(' / '))
            : `${meta.label} is not fully configured.`,
        };
      }
    }
  }

  return { ...meta, status: 'connected', configMessage: '' };
}

/** True when a source can run a real discovery right now. */
export function isSourceReady(id: DiscoverySourceId): boolean {
  return getSourceStatusInfo(id).status === 'connected';
}

/** The canonical user-facing configuration message for an unusable source. */
export function getSourceConfigMessage(id: DiscoverySourceId): string {
  return getSourceStatusInfo(id).configMessage;
}

/** Statuses for every registered source (for the Settings UI + dropdown hints). */
export function listSourceStatuses(): SourceStatusInfo[] {
  return DISCOVERY_SOURCE_REGISTRY.map((s) => getSourceStatusInfo(s.id));
}

/**
 * #262 — sources that are SELECTABLE in the Discover workflow: they
 * have a working backend adapter and do not require a paid plan. This
 * is the ONLY list the source picker may offer (no cosmetic entries).
 * Hunter is excluded because email finding is a distinct capability,
 * not company discovery.
 */
export function getSelectableSources(): SourceMeta[] {
  return DISCOVERY_SOURCE_REGISTRY.filter(
    (s) => !s.requiresPaidPlan && !s.capabilities.includes('email_finding')
  );
}

/**
 * Declared coverage metadata for a source, if it has a geographic limit.
 * (spec §4.5/§5: never imply a source is worldwide when it is not.)
 */
export function getSourceCoverage(id: DiscoverySourceId): SourceMeta['coverage'] | undefined {
  return DISCOVERY_SOURCE_REGISTRY.find((s) => s.id === id)?.coverage;
}
