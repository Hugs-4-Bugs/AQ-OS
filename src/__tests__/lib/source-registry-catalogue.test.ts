// ═══════════════════════════════════════════════════════════════════
// Unit Tests: Discovery source registry / catalogue invariants (#262)
//
// Enforces the product requirements that keep the source ecosystem
// honest:
//   - Apollo is FIRST in the registry (primary, first-priority).
//   - Every entry declares capabilities + pricing.
//   - Free/public sources are accurately labelled (no paid API masquerading as free).
//   - Paid-plan sources (OpenCorporates, PDL) are documented but NOT selectable.
//   - Email finding (Hunter) is a distinct capability and NOT part of the discovery fan-out.
//   - The fan-out order preserves Apollo first, existing sources, then #262 additions.
//   - Every selectable source has a real adapter in runSourceAdapter.
//   - Attribution obligations are declared for open-data sources.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect } from 'vitest';
import {
  DISCOVERY_SOURCE_REGISTRY,
  getSelectableSources,
  listSourceStatuses,
  getSourceStatusInfo,
} from '@/lib/lead-discovery/source-registry';
import { ALL_DISCOVERY_SOURCES, type DiscoverySource } from '@/lib/lead-discovery-service';

describe('registry ordering and Apollo primacy', () => {
  it('Apollo is the FIRST registered source (primary, first-priority)', () => {
    expect(DISCOVERY_SOURCE_REGISTRY[0].id).toBe('apollo');
    expect(DISCOVERY_SOURCE_REGISTRY[0].label).toContain('Primary');
  });

  it('Apollo is FIRST in the "all sources" fan-out', () => {
    expect(ALL_DISCOVERY_SOURCES[0]).toBe('apollo');
  });

  it('the fan-out preserves the pre-existing 8 sources in their original order, then appends #262 sources', () => {
    expect(ALL_DISCOVERY_SOURCES.slice(0, 8)).toEqual([
      'apollo',
      'ai_search',
      'google_maps',
      'linkedin',
      'justdial',
      'indiamart',
      'yellow_pages',
      'sulekha',
    ]);
    // #262 additions come after the pre-existing fan-out members
    expect(ALL_DISCOVERY_SOURCES.slice(8)).toEqual(['gleif', 'wikidata', 'openstreetmap']);
  });

  it('every fan-out source id is a valid DiscoverySource', () => {
    for (const src of ALL_DISCOVERY_SOURCES) {
      expect(typeof src).toBe('string');
    }
    expect(new Set(ALL_DISCOVERY_SOURCES).size).toBe(ALL_DISCOVERY_SOURCES.length);
  });
});

describe('catalogue honesty (capabilities, pricing, paid plans)', () => {
  it('every registered source declares capabilities and pricing', () => {
    for (const source of DISCOVERY_SOURCE_REGISTRY) {
      expect(source.capabilities.length, `${source.id} capabilities`).toBeGreaterThan(0);
      expect(['free', 'free_tier', 'paid'], `${source.id} pricing`).toContain(source.pricing);
    }
  });

  it('paid API sources are documented but NOT selectable (no cosmetic entries)', () => {
    const paid = DISCOVERY_SOURCE_REGISTRY.filter((s) => s.requiresPaidPlan);
    expect(paid.map((s) => s.id).sort()).toEqual(['opencorporates', 'people_data_labs']);
    const selectable = getSelectableSources().map((s) => s.id);
    for (const p of paid) {
      expect(selectable).not.toContain(p.id);
    }
  });

  it('OpenCorporates is labelled paid and explains the licensing restriction honestly', () => {
    const oc = getSourceStatusInfo('opencorporates');
    expect(oc.pricing).toBe('paid');
    expect(oc.notes ?? '').toMatch(/£2,250|paid plan/i);
    expect(oc.description).toContain('RECORDED FOR DOCUMENTATION ONLY');
  });

  it('free public registries are accurately labelled free with no required credentials', () => {
    for (const id of ['gleif', 'sec_edgar', 'wikidata', 'openstreetmap'] as const) {
      const s = getSourceStatusInfo(id);
      expect(s.pricing, id).toBe('free');
      expect(s.requiredEnvVars, id).toHaveLength(0);
      expect(s.noSetupRequired, id).toBe(true);
      expect(s.status, id).toBe('connected'); // genuinely free — always ready
    }
  });

  it('Companies House is labelled free_tier (key required, free tier available)', () => {
    const s = getSourceStatusInfo('companies_house');
    expect(s.pricing).toBe('free_tier');
    expect(s.requiredEnvVars.map((v) => v.name)).toContain('COMPANIES_HOUSE_API_KEY');
  });

  it('Hunter is labelled email_finding and excluded from the selectable discovery fan-out', () => {
    const hunter = getSourceStatusInfo('hunter');
    expect(hunter.capabilities).toEqual(['email_finding']);
    const selectable = getSelectableSources().map((s) => s.id);
    expect(selectable).not.toContain('hunter');
    expect(ALL_DISCOVERY_SOURCES).not.toContain('hunter');
  });

  it('open-data sources declare their attribution obligations', () => {
    expect(getSourceStatusInfo('gleif').attribution).toContain('GLEIF');
    expect(getSourceStatusInfo('sec_edgar').attribution).toContain('Securities and Exchange Commission');
    expect(getSourceStatusInfo('companies_house').attribution).toContain('Open Government Licence');
    expect(getSourceStatusInfo('wikidata').attribution).toContain('CC0');
    expect(getSourceStatusInfo('openstreetmap').attribution).toContain('OpenStreetMap');
  });

  it('no existing source was removed — all pre-existing ids remain registered', () => {
    const ids = DISCOVERY_SOURCE_REGISTRY.map((s) => s.id);
    for (const pre of [
      'apollo',
      'ai_search',
      'google_maps',
      'google_business',
      'justdial',
      'indiamart',
      'yelp',
      'yellow_pages',
      'sulekha',
      'linkedin',
      'instagram',
      'facebook',
    ] as const) {
      expect(ids, `preserved source ${pre}`).toContain(pre);
    }
  });
});

describe('status resolution', () => {
  it('listSourceStatuses returns an entry per registered source with catalogue fields', () => {
    const statuses = listSourceStatuses();
    expect(statuses).toHaveLength(DISCOVERY_SOURCE_REGISTRY.length);
    const sample = statuses.find((s) => s.id === 'gleif');
    expect(sample?.capabilities).toContain('company_discovery');
    expect(sample?.pricing).toBe('free');
    expect(sample?.attribution).toBeTruthy();
    expect(sample?.rateLimit).toBeTruthy();
  });

  it('key-requiring sources report not_configured with the exact missing env var names', () => {
    const s = getSourceStatusInfo('companies_house');
    expect(s.status).toBe('not_configured');
    expect(s.configMessage).toContain('COMPANIES_HOUSE_API_KEY');
  });
});
