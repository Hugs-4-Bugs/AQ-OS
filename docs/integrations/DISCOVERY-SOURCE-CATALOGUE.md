# Discovery Source Catalogue — Global Ecosystem (#262)

> Status: **Implementation record + provider research**. Every entry below states
> what is implemented, the credential requirement, pricing class, coverage,
> attribution obligations, rate limits and the honesty rules that govern it.
> Apollo remains the first-priority commercial discovery source. MillionVerifier
> remains the designated email-verification provider (#191/#223) — it is not a
> discovery source and is not in the fan-out.

Related: #207 (12-stage workflow), #219 (Discover/Research validation),
#190 (Apollo), #191/#223/#224 (email verification), parent #262.
Live/sandbox provider verification with real credentials requires explicit owner
approval and is recorded separately; tests use mocks and never call paid APIs.

## Capability taxonomy (#262 requirement 5)

Discovery sources are classified by DISTINCT capabilities — a source never
implies capabilities it does not have:

| Capability | Meaning | Sources |
| --- | --- | --- |
| `company_discovery` | Search business/company records | Apollo, Google Maps/Business, Yelp, JustDial, IndiaMart, Yellow Pages, Sulekha, LinkedIn, GLEIF, SEC EDGAR, Companies House, Wikidata, OpenStreetMap |
| `people_discovery` | Search person/contact records | Apollo (people search, #190) |
| `enrichment` | Refresh/complete an existing record | Apollo (organization enrichment, #190) |
| `email_finding` | Find candidate emails for a domain | Hunter (separate action — NOT in the discovery fan-out) |
| `email_verification` | Verify deliverability of an address | MillionVerifier (single + bulk, #191/#223) |
| `web_research` | Live web research | AI Search |
| `geocoding` | Location/coordinates data | Google Maps, OpenStreetMap |

## Implemented sources

### Apollo — PRIMARY, first-priority (implemented; #190)

- **API**: official Apollo.io API v1 (`api.apollo.io`), `X-Api-Key` header.
  Organization search (`mixed_companies/search`), people search
  (`mixed_people/api_search`), organization enrichment (`organizations/enrich?domain=`),
  key validation (`users/api_profile` — credit-free).
- **Credentials**: `APOLLO_API_KEY` (scoped key recommended). Setup:
  Apollo → Settings → Integrations → API Keys. Free accounts must use a work email.
- **Pricing**: free tier + credits. Search costs 1 credit per results page
  (≤100 records/page); enrichment costs credits per matched record. Usage is
  recorded per operation in `ProviderUsageEvent` (idempotent per request id).
- **Coverage**: worldwide B2B.
- **Rate limits**: plan-based quotas; HTTP 429 surfaced with a retry window.
- **Honesty rules**: search results never reveal actual emails (only
  `has_email`/`email_status` hints — stored as notes, never as data);
  enrichment only on explicit action (spends credits); no scraping.
- **Provider-stable record ids**: Apollo organization/person ids persisted to
  `Lead.providerRecordId`.

### GLEIF — Legal Entity Identifier registry (implemented; free)

- **API**: `https://api.gleif.org/api/v1/lei-records?filter[full_text_search]=…`
  (JSON:API). No key.
- **Pricing**: free, open data (GLEIF publishes the LEI database openly).
- **Coverage**: worldwide, but ONLY entities holding an LEI (mainly financial-market
  participants) — labelled as a coverage subset in the registry.
- **Rate limit**: ~60 requests/minute (official guidance; surfaced on 429).
- **Attribution**: "Source: Global Legal Entity Identifier Foundation (GLEIF) —
  gleif.org, LEI data is open data."
- **Record id**: the LEI (`Lead.providerRecordId`).

### SEC EDGAR — US public issuers (implemented; free)

- **API**: `https://www.sec.gov/files/company_tickers.json` (official public
  directory). No key; a User-Agent with contact email is REQUIRED by sec.gov
  fair-access policy (set `PUBLIC_API_CONTACT_EMAIL`). The directory is cached
  in-process for 24h (one fetch/day).
- **Pricing**: free public data.
- **Coverage**: US-REGISTERED PUBLIC ISSUERS ONLY — most local businesses are not
  listed; genuine empty results are expected and messaged honestly.
- **Attribution**: "Data provided by the U.S. Securities and Exchange Commission (EDGAR)."
- **Record id**: zero-padded CIK.

### UK Companies House (implemented; free tier, key required)

- **API**: `https://api.company-information.service.gov.uk/search/companies`
  (Public Data API, Basic auth with the API key as username).
- **Credentials**: `COMPANIES_HOUSE_API_KEY` — free REGISTERED READ application
  at developer.company-information.service.gov.uk.
- **Coverage**: UK-registered companies only.
- **Rate limit**: fair-use (600 requests / 5 minutes by default).
- **Attribution**: "Contains public sector information licensed under the Open
  Government Licence v3.0."
- **Record id**: Companies House company number.

### Wikidata (implemented; free)

- **API**: Wikidata Query Service SPARQL (`query.wikidata.org/sparql`) using the
  official `wikibase:mwapi` EntitySearch service + business-type filter
  (P31/P279 Q4830453). No key; identifying User-Agent per WMF policy.
- **Pricing**: free, CC0 1.0 public domain.
- **Coverage**: notable organizations documented in Wikidata (community-edited;
  coverage skews to notable entities — labelled honestly).
- **Rate limit**: WMF query-service etiquette — one bounded query per search run.
- **Record id**: Wikidata QID; provenance links to the entity page.

### OpenStreetMap / Overpass (implemented; free)

- **API**: official Overpass API (`overpass-api.de/api/interpreter`), QL query
  restricted to business-tagged elements (shop/office/amenity/craft/healthcare)
  inside the named administrative area. No key; identifying User-Agent.
- **Pricing**: free, shared infrastructure — ONE bounded query per search run
  (25s server timeout, hard result limit).
- **Coverage**: worldwide, but depends on local mappers — many businesses are
  unmapped; empty results are expected and messaged honestly.
- **Attribution**: "© OpenStreetMap contributors — data licensed under the Open
  Database Licence (ODbL)."
- **Honesty rules**: OSM contact tags (email/phone/website) are SELF-REPORTED
  map data — an email tag is discovered data, NEVER a verified deliverable
  address (must go through email verification before outreach).
- **Record id**: OSM element id (`node/123456`).

### Hunter.io — email finding (implemented; separate capability)

- **API**: `https://api.hunter.io/v2/domain-search` (official). Requires
  `HUNTER_API_KEY`. Free tier: 25 searches/month (exhaustion is surfaced
  honestly with the quota window).
- **Capability**: `email_finding` — deliberately NOT part of the company-discovery
  fan-out; it is an explicit per-domain action (`POST /api/integrations/hunter/domain-search`).
- **Honesty rules**: results are CANDIDATES with Hunter's own confidence score —
  the response says so and requires email verification (#191/#223) before outreach.

### Pre-existing sources (preserved unchanged — #262 explicitly forbids removal)

Apollo-priority ordering is untouched. Google Maps/Google Business (Places API,
metered — pricing label `paid`), Yelp Fusion (free tier with non-commercial
evaluation terms — labelled `free_tier` with attribution), JustDial (partner
API — paid), IndiaMart (Lead Manager API — free tier), LinkedIn (Marketing API
partner approval), Facebook/Instagram (Meta Graph API app review), Yellow
Pages/Sulekha (public scrape of the two regional directories), AI Search
(built-in web research). All remain in the registry with honest labels and
their existing adapters/tests.

## Evaluated but NOT implemented (paid API plans)

### OpenCorporates

- API requires a paid self-serve plan (Essentials £2,250/year at the time of
  research; free API access is limited to "Permitted Users" — journalists,
  academics, charities — under share-alike keys). The website's free search is
  free for personal use only and its terms must be respected.
- **Status**: documented in the registry with `requiresPaidPlan: true` —
  recorded in the catalogue, NOT selectable, NO adapter (no cosmetic entries
  without working backends). Will be implemented only if the owner purchases a
  commercial API plan.

### People Data Labs

- Paid B2B person/company data provider (trial credits only). Person-level data
  carries GDPR/CCPA licensing and consent obligations that require owner review.
- **Status**: documented with `requiresPaidPlan: true`, no adapter.

### Brave Search, Foursquare Places

- Evaluated as web-research/places candidates. Both require API keys with
  paid/commercial tiers for meaningful use (Brave's free tier requires a credit
  card at registration; Foursquare's free tier is rate-limited sandbox-class).
  Not implemented in this cycle — AI Search already covers web research with
  zero setup, and the places capability is covered by Google Places/OSM.
  Recorded for a future cycle if the owner wants them.

## Server-side gates that keep the ecosystem honest

1. **Pre-flight refusal**: a source without its real credentials is never run
   (`startDiscoveryJob` returns the exact configuration message).
2. **Fan-out partial failures**: each source's outcome is recorded separately;
   one failing source never cancels the run (`Promise.allSettled`).
3. **No fabricated data**: every adapter returns only provider fields;
   `finalizeLeads` discards records without a name.
4. **Provenance**: `Lead.source`, `Lead.sourceUrl` (provider listing URL),
   `Lead.providerRecordId` (provider-stable id), `Lead.discoveredVia` (exact
   query) and `discoveryJobId` (run) are persisted on every discovered lead.
5. **Usage accounting**: every billable provider operation records a
   `ProviderUsageEvent` (idempotent per requestId) — Apollo pages, MillionVerifier
   credits, Hunter searches.
6. **Tenant isolation**: bulk verification jobs are owner-scoped (foreign ids
   return not-found with no existence leak); pre-send eligibility checks
   personal + workspace suppression.
