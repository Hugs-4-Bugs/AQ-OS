// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Lead Discovery Service
// Phase 7: Lead Discovery Engine + Scraping + Enrichment
//
// Async job-based discovery using z-ai-web-dev-sdk
// Supports: ai_search, google_maps, justdial, indiamart, yelp, etc.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { executeAICompletion } from '@/lib/ai/ai-provider';
import { deductCredits, refundCredits, CREDIT_COSTS } from '@/lib/credit-service';
import { logAuditEvent } from '@/lib/lead-audit';
import {
  buildDedupIndex,
  addIndexEntry,
  findDuplicateMatch,
} from '@/lib/lead-dedup-service';
import { createNotificationOnce } from '@/lib/notification-service';
import ZAI from 'z-ai-web-dev-sdk';
import {
  getSourceStatusInfo,
  type DiscoverySourceId,
} from '@/lib/lead-discovery/source-registry';
import {
  runSourceAdapter,
  type AdapterErrorKind,
} from '@/lib/lead-discovery/source-adapters';
import { normalizeCountryName } from '@/lib/countries';
import { deriveImportVerificationStatus } from '@/lib/lead-discovery/verification';
import {
  normalizeLeadFields,
  normalizeUrl,
  parseCountryList,
  parseNicheList,
  MAX_COUNTRIES_PER_JOB,
  MAX_NICHES_PER_JOB,
} from '@/lib/lead-discovery/normalization';
import {
  type HardCriteria,
  type HardRejectReason,
  describeHardCriteria,
  describeRejectReason,
  hasEnforceableCriteria,
  hasEmployeeConstraint,
  matchHardCriteria,
} from '@/lib/discovery/hard-criteria';

// ===== TYPES =====

export type DiscoverySource =
  | 'all'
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
  // #262 — distinct capabilities (NOT company-discovery fan-out members)
  | 'hunter';

/**
 * Sources fanned out (in parallel) when the user selects "all".
 * Apollo is FIRST — the primary, first-priority discovery source.
 * #262 additions append AFTER the pre-existing members so existing
 * fan-out ordering is preserved. Hunter (email finding) and the paid
 * catalogue entries are deliberately excluded from this fan-out.
 * Keep in sync with the client-side ALL_SOURCES_COUNT.
 */
export const ALL_DISCOVERY_SOURCES: DiscoverySource[] = [
  'apollo',
  'ai_search',
  'google_maps',
  'linkedin',
  'justdial',
  'indiamart',
  'yellow_pages',
  'sulekha',
  'gleif',
  'wikidata',
  'openstreetmap',
];

export interface DiscoveryParams {
  niche: string;
  /**
   * Optional since worldwide support (spec §5): when omitted the search
   * runs without a country constraint instead of failing validation.
   */
  country?: string;
  city?: string;
  source: DiscoverySource;
  maxResults?: number;
  requirements?: string;
  /**
   * Structured HARD criteria (employee range, website presence, excluded
   * types) extracted from the user's request. Enforced server-side AFTER
   * provider results arrive — AI ranking can never override them.
   */
  criteria?: HardCriteria | null;
  /**
   * Discover-page context/campaign selector (additive, optional). The
   * EFFECTIVE resolved context is persisted on the job row (contextJson)
   * so historical runs stay explainable. Legacy callers omit it → null.
   */
  context?: DiscoveryJobContext | null;
  /**
   * Phase 8/9 — explicit multi-niche input from programmatic callers
   * (arrays take precedence over the comma-split of `niche`). The UI and
   * Autopilot send single niches and are unaffected.
   */
  niches?: string[];
  /**
   * Phase 9 — explicit multi-country input (arrays take precedence over
   * the comma-split of `country`). Empty/absent = Worldwide.
   */
  countries?: string[];
}

/** Resolved context/campaign override attached to a discovery run. */
export interface DiscoveryJobContext {
  mode: 'none' | 'campaign' | 'business' | 'profile';
  campaignId?: string;
  campaignNiche?: string;
  /** Business Profile association (mode 'profile'). */
  profileId?: string;
  /** Instructions merged into the discovery requirements (≤500 chars). */
  instructions?: string;
  /** Phase 15 — FULL point-in-time snapshot of the profile used by THIS
   * discovery operation. Persisted on the job row; later profile edits
   * never rewrite it (historical discovery context is immutable). */
  profileSnapshot?: Record<string, unknown>;
}

export interface DiscoveredLead {
  businessName: string;
  ownerName?: string;
  /** Contact job title when the provider states one (Apollo people search). */
  title?: string;
  website?: string;
  email?: string;
  phone?: string;
  whatsapp?: string;
  linkedin?: string;
  instagram?: string;
  facebook?: string;
  googleMapsListing?: string;
  reviews?: string;
  rating?: number;
  city?: string;
  country?: string;
  niche?: string;
  source: string;
  /** Provider listing URL (provenance) — where on the source this lead was found. */
  sourceUrl?: string;
  /** Search query / variation that produced this lead (spec §3.3 provenance). */
  discoveredVia?: string;
  /** Same identity returned by 2+ independent sources (spec §7.2 corroboration). */
  corroborated?: boolean;
  /** REAL street address or provider context (stored in Lead.notes). */
  address?: string;
  /** Actual employee count when the provider/LLM stated one. null = unknown. */
  employeeCount?: number | null;
  /** Provider employee RANGE when no exact count exists (e.g. "51-100", "10000+"). */
  employeeRange?: string | null;
  /**
   * #262 provider-stable record id (Apollo organization/person id, GLEIF
   * LEI, Companies House number, OSM element id, …). Null unless the
   * provider actually returned one — never fabricated.
   */
  providerRecordId?: string;
  /**
   * Phase 8 — every niche whose query independently surfaced this SAME
   * business within the run ("hospital" and "dentist" both returning ABC
   * Hospital). The PRIMARY attribution stays in `niche` (first query that
   * found it); secondary attributions are preserved here and persisted in
   * the lead's notes so nothing is silently collapsed.
   */
  matchedNiches?: string[];
}

export interface DiscoveryJobResult {
  jobId: string;
  status: string;
  message: string;
}

export interface DiscoveryJobStatus {
  id: string;
  status: string;
  source: string;
  niche: string;
  country: string;
  city: string | null;
  totalFound: number;
  imported: number;
  duplicates: number;
  failed: number;
  /** Candidates rejected by the deterministic hard-criteria validator. */
  filteredOut: number;
  errorMessage: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  resultData?: DiscoveredLead[];
  /** Phase 7 — terminal outcome classification (null on legacy rows). */
  outcome?: DiscoveryOutcome | null;
  /** Phase 8/9 — parsed targeting plan persisted for explainability. */
  targetingJson?: string | null;
}

// ===== Z-AI API PACING =====

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// The z-ai endpoints (web_search AND chat) rate-limit bursts with 429. All
// SDK calls across all jobs share one pacer: minimum spacing between calls
// + retry-with-backoff on 429. This turns burst-failures into slow-but-
// reliable jobs instead of silently-empty extractions.
// (Env-overridable for unit tests: DISCOVERY_ZAI_MIN_INTERVAL_MS=0 removes
// pacing in mocked-provider tests. Production default is unchanged at 4s.)
const ZAI_MIN_INTERVAL_MS = parseInt(process.env.DISCOVERY_ZAI_MIN_INTERVAL_MS || '4000', 10);
const ZAI_RETRY_BACKOFFS_MS = [8000, 15000, 25000];
let lastZaiCallAt = 0;

async function pacedZaiCall<T>(
  fn: () => Promise<T>,
  retries = ZAI_RETRY_BACKOFFS_MS.length
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const now = Date.now();
    const wait = lastZaiCallAt + ZAI_MIN_INTERVAL_MS - now;
    if (wait > 0) await sleep(wait);
    lastZaiCallAt = Date.now();
    try {
      return await fn();
    } catch (err) {
      const retryable = err instanceof Error && /429|too many|rate/i.test(err.message);
      if (retryable && attempt < retries) {
        const backoff = ZAI_RETRY_BACKOFFS_MS[Math.min(attempt, ZAI_RETRY_BACKOFFS_MS.length - 1)];
        console.warn(`[DiscoveryService] z-ai API rate-limited — retrying in ${backoff / 1000}s (attempt ${attempt + 1}/${retries})`);
        await sleep(backoff);
        continue;
      }
      throw err;
    }
  }
}

// ===== CONSTANTS =====

const MAX_CONCURRENT_JOBS = parseInt(process.env.DISCOVERY_MAX_CONCURRENT_JOBS || '3', 10);
/**
 * Default per-job target. Raised 50 → 200 (spec §3.1: do not hardcode a
 * tiny global result limit when providers and the user's plan permit more;
 * still a bounded, rate-limit-respecting ceiling, env-overridable).
 */
const RESULTS_PER_JOB = parseInt(process.env.DISCOVERY_RESULTS_PER_JOB || '200', 10);
const CREDIT_COST_PER_LEAD = CREDIT_COSTS.lead_discovery;

/**
 * QUERY FAN-OUT BUDGET (the only pagination the web_search provider has).
 *
 * Empirically verified against the live provider (2026-10-19):
 *   - web_search returns ~7-10 results per query regardless of `num`
 *     (num=20/30/50/100 all returned 7-10);
 *   - `start`/`page` offset parameters are IGNORED (same first page);
 *   - the only way to obtain more results is MORE DIVERSE QUERIES.
 *
 * Volume therefore scales with the number of distinct queries, and the
 * query budget must scale with the requested target instead of a flat 10:
 *   - target <= 30  → 10 queries (previous behaviour, unchanged);
 *   - each 3 leads above 30 add one query;
 *   - hard cap MAX_SEARCH_QUERIES keeps jobs rate-limit-respecting
 *     (every query costs one paced search + one paced LLM extraction).
 * When the provider has fewer real results than the target, the loop
 * simply exhausts the queries honestly — nothing is invented.
 */
const MIN_SEARCH_QUERIES = 10;
const MAX_SEARCH_QUERIES = 28;

export function searchQueryBudget(maxResults: number | undefined): number {
  const target =
    Number.isFinite(maxResults) && (maxResults as number) > 0
      ? (maxResults as number)
      : RESULTS_PER_JOB;
  const extra = Math.max(0, target - 30);
  return Math.min(MIN_SEARCH_QUERIES + Math.ceil(extra / 3), MAX_SEARCH_QUERIES);
}

// ===== PHASE 8/9 — TARGETING PLAN =====

/**
 * One independent targeting combination executed by a discovery job:
 * a single niche × a single country (or Worldwide) × the optional city.
 * Every query built for the combo carries exactly this context, and every
 * lead the combo produces is attributed to it.
 */
export interface TargetingCombo {
  niche: string;
  /** undefined = Worldwide (no country constraint for this combo). */
  country?: string;
  city?: string;
  /** Human-readable context, e.g. "hospital in India, Mumbai". */
  label: string;
}

export type DiscoveryOutcome =
  | 'success'
  | 'partial'
  | 'zero_results'
  | 'provider_failure'
  | 'invalid_targeting';

/** Parsed targeting plan for a job (Phases 8–9). */
export interface TargetingPlan {
  combos: TargetingCombo[];
  niches: string[];
  /** Empty array = Worldwide. */
  countries: string[];
  city?: string;
  /** True when the input was rejected (no usable niches, or caps exceeded). */
  invalid: boolean;
  invalidReason?: string;
}

/**
 * Parse the job's targeting inputs into the full independent combination
 * matrix: every niche × every country (Worldwide when none), with the
 * optional city applied to each combo. Comma-separated strings and
 * explicit arrays are both accepted; arrays win. Order is preserved so
 * execution order is deterministic.
 *
 * REJECTION (invalid) — never silent substitution:
 *   • no usable niche after parsing (e.g. " , , ")
 *   • more than MAX_NICHES_PER_JOB niches or MAX_COUNTRIES_PER_JOB countries
 *   • more than TARGETING_COMBO_CAP niche×country combinations
 */
export const TARGETING_COMBO_CAP = 40;

export function buildTargetingPlan(params: DiscoveryParams): TargetingPlan {
  const nicheSource = Array.isArray(params.niches) && params.niches.length > 0 ? params.niches : params.niche;
  const parsedNiches = parseNicheList(nicheSource as string | string[]);
  const countrySource =
    Array.isArray(params.countries) && params.countries.length > 0 ? params.countries : params.country;
  const parsedCountries = parseCountryList(countrySource as string | string[] | undefined);
  const city = params.city && typeof params.city === 'string' ? params.city.trim().slice(0, 100) || undefined : undefined;

  if (parsedNiches.niches.length === 0) {
    return {
      combos: [], niches: [], countries: parsedCountries.countries, city,
      invalid: true,
      invalidReason: 'No usable niche was provided — enter at least one niche.',
    };
  }
  if (parsedNiches.truncated) {
    return {
      combos: [], niches: parsedNiches.niches, countries: parsedCountries.countries, city,
      invalid: true,
      invalidReason: `Too many niches (${parsedNiches.niches.length}+ parsed) — the per-job maximum is ${MAX_NICHES_PER_JOB}.`,
    };
  }
  if (parsedCountries.truncated) {
    return {
      combos: [], niches: parsedNiches.niches, countries: parsedCountries.countries, city,
      invalid: true,
      invalidReason: `Too many countries (${parsedCountries.countries.length}+ parsed) — the per-job maximum is ${MAX_COUNTRIES_PER_JOB}.`,
    };
  }

  // Canonical country names where confidently resolvable (raw value kept
  // otherwise — never a guess, never silent Worldwide).
  const countries = parsedCountries.countries.map((c) => normalizeCountryName(c) || c);

  const comboCount = parsedNiches.niches.length * (countries.length || 1);
  if (comboCount > TARGETING_COMBO_CAP) {
    return {
      combos: [], niches: parsedNiches.niches, countries, city,
      invalid: true,
      invalidReason:
        `Too many targeting combinations (${parsedNiches.niches.length} niche(s) × ${countries.length || 1} country selection(s) = ${comboCount}) — the per-job maximum is ${TARGETING_COMBO_CAP}. Split the run or reduce the selection.`,
    };
  }

  const combos: TargetingCombo[] = [];
  for (const niche of parsedNiches.niches) {
    if (countries.length === 0) {
      combos.push({
        niche,
        city,
        label: [niche, city].filter(Boolean).join(' in ').replace(/\s+/g, ' ') + (city ? '' : ' (worldwide)'),
      });
    } else {
      for (const country of countries) {
        const location = [city, country].filter(Boolean).join(', ');
        combos.push({ niche, country, city, label: `${niche} in ${location}`.replace(/\s+/g, ' ') });
      }
    }
  }

  return { combos, niches: parsedNiches.niches, countries, city, invalid: false };
}

/**
 * Error thrown by discoverFromSource carrying the provider's structured
 * error kind — so the job processor can distinguish a genuine zero-result
 * search (kind: 'no_results') from a provider failure / rate limit and
 * complete the job honestly instead of reporting a blanket failure (§3.4).
 */
class DiscoverySourceError extends Error {
  kind: AdapterErrorKind;
  retryAfterMinutes?: number;
  constructor(message: string, kind: AdapterErrorKind, retryAfterMinutes?: number) {
    super(message);
    this.name = 'DiscoverySourceError';
    this.kind = kind;
    this.retryAfterMinutes = retryAfterMinutes;
  }
}

// ===== JOB MANAGEMENT =====

/**
 * Start a discovery job — creates job record and kicks off async processing.
 * Returns job ID immediately (non-blocking).
 */
export async function startDiscoveryJob(
  userId: string,
  params: DiscoveryParams,
  orgId?: string
): Promise<DiscoveryJobResult> {
  // Validate params — country is intentionally optional (worldwide search,
  // spec §5: "Support worldwide searches without requiring a country")
  if (!params.niche && !(Array.isArray(params.niches) && params.niches.length > 0)) {
    return {
      jobId: '',
      status: 'failed',
      message: 'Missing required fields: niche, source',
    };
  }
  if (!params.source) {
    return {
      jobId: '',
      status: 'failed',
      message: 'Missing required fields: niche, source',
    };
  }

  // ── PHASE 8/9 — TARGETING PLAN VALIDATION (invalid-targeting state) ──
  // Multi-niche / multi-country inputs are parsed HERE, server-side, so
  // every caller (UI, Autopilot, direct API) gets identical semantics:
  // each niche and each country executes as its own targeting combo and
  // leads are attributed to the combo that actually produced them.
  const plan = buildTargetingPlan(params);
  if (plan.invalid) {
    return {
      jobId: '',
      status: 'failed',
      message: plan.invalidReason || 'Invalid discovery targeting configuration.',
    };
  }

  // ── PRE-FLIGHT SOURCE CHECK ────────────────────────────────────────
  // A source without its real credentials is NEVER run. We refuse the job
  // up-front with the exact configuration message instead of returning
  // fake, mock, or placeholder leads.
  if (params.source !== 'all' && params.source !== 'ai_search') {
    const sourceInfo = getSourceStatusInfo(params.source as DiscoverySourceId);
    if (sourceInfo.status !== 'connected') {
      await logAuditEvent(userId, 'discovery_source_not_configured', {
        source: params.source,
        status: sourceInfo.status,
        missing: sourceInfo.requiredEnvVars.map((v) => v.name),
      });
      return {
        jobId: '',
        status: 'failed',
        message: sourceInfo.configMessage,
      };
    }
  }

  // Check concurrent job limit
  const runningJobs = await db.discoveryJob.count({
    where: { userId, status: { in: ['pending', 'running'] } },
  });

  if (runningJobs >= MAX_CONCURRENT_JOBS) {
    return {
      jobId: '',
      status: 'failed',
      message: `Maximum concurrent discovery jobs (${MAX_CONCURRENT_JOBS}) reached. Please wait for existing jobs to complete.`,
    };
  }

  // Estimate credits needed (minimum 1)
  const estimatedResults = Math.min(params.maxResults || RESULTS_PER_JOB, RESULTS_PER_JOB);
  const creditsNeeded = estimatedResults * CREDIT_COST_PER_LEAD;

  // Create job record
  const job = await db.discoveryJob.create({
    data: {
      userId,
      status: 'pending',
      source: params.source,
      // Raw input as typed (display); the PARSED plan lives in targetingJson.
      niche: params.niche || plan.niches.join(', '),
      country: params.country || plan.countries.join(', ') || '', // '' = worldwide (column is NOT NULL)
      city: params.city || null,
      totalFound: 0,
      imported: 0,
      duplicates: 0,
      failed: 0,
      // Persist the effective context/campaign override for explainability
      // (additive nullable column; legacy rows read as no context).
      contextJson: params.context
        ? JSON.stringify(params.context)
        : null,
      // Phase 8/9 — parsed targeting plan (niches/countries/city + combo
      // labels) so multi-niche and multi-country runs stay explainable.
      targetingJson: JSON.stringify({
        niches: plan.niches,
        countries: plan.countries,
        city: plan.city ?? null,
        combos: plan.combos.length,
      }),
    },
  });

  // Audit log
  await logAuditEvent(userId, 'discovery_started', {
    jobId: job.id,
    source: params.source,
    niche: params.niche,
    country: params.country,
    city: params.city,
    estimatedResults,
    creditsNeeded,
  });

  // Kick off async processing (non-blocking)
  processDiscoveryJob(job.id, userId, params, orgId).catch((err) => {
    console.error(`[DiscoveryService] Job ${job.id} failed:`, err);
  });

  return {
    jobId: job.id,
    status: 'pending',
    message: `Discovery job started. Estimated ${estimatedResults} leads. Job ID: ${job.id}`,
  };
}

/**
 * Get discovery job status by ID.
 */
export async function getDiscoveryJobStatus(jobId: string, userId: string): Promise<DiscoveryJobStatus | null> {
  const job = await db.discoveryJob.findFirst({
    where: { id: jobId, userId },
  });

  if (!job) return null;

  const resultData = job.resultData ? JSON.parse(job.resultData) : undefined;

  return {
    id: job.id,
    status: job.status,
    source: job.source,
    niche: job.niche,
    country: job.country,
    city: job.city,
    totalFound: job.totalFound,
    imported: job.imported,
    duplicates: job.duplicates,
    failed: job.failed,
    filteredOut: job.filteredOut,
    errorMessage: job.errorMessage,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    resultData,
    outcome: ((job as { outcome?: string | null }).outcome ?? null) as DiscoveryOutcome | null,
    targetingJson: (job as { targetingJson?: string | null }).targetingJson ?? null,
  };
}

/**
 * List all discovery jobs for a user.
 */
export async function listDiscoveryJobs(
  userId: string,
  options?: { limit?: number; offset?: number; status?: string }
): Promise<{ jobs: DiscoveryJobStatus[]; total: number }> {
  const where: Record<string, unknown> = { userId };
  if (options?.status) where.status = options.status;

  const [jobs, total] = await Promise.all([
    db.discoveryJob.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: options?.limit || 20,
      skip: options?.offset || 0,
    }),
    db.discoveryJob.count({ where }),
  ]);

  return {
    jobs: jobs.map((job) => ({
      id: job.id,
      status: job.status,
      source: job.source,
      niche: job.niche,
      country: job.country,
      city: job.city,
      totalFound: job.totalFound,
      imported: job.imported,
      duplicates: job.duplicates,
      failed: job.failed,
      filteredOut: job.filteredOut,
      errorMessage: job.errorMessage,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      outcome: ((job as { outcome?: string | null }).outcome ?? null) as DiscoveryOutcome | null,
    })),
    total,
  };
}

// ===== PER-USER IMPORT SERIALIZATION (Phase 10, race safety) =====

/**
 * In-process per-user import locks. Discovery jobs run concurrently
 * (MAX_CONCURRENT_JOBS), and two jobs importing for the SAME account could
 * race the dedup check → create the same business twice. The import
 * section of every job runs under this lock so those critical sections
 * are strictly serialized per user. (Single-process deployment; SQLite's
 * single-writer nature covers cross-process races at the database level.)
 */
const userImportLocks = new Map<string, Promise<unknown>>();

async function withUserImportLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const previous = userImportLocks.get(userId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  userImportLocks.set(userId, run);
  try {
    return await run;
  } finally {
    if (userImportLocks.get(userId) === run) {
      userImportLocks.delete(userId);
    }
  }
}

/**
 * Identity keys of a discovered lead — the SAME key set used by the
 * cross-combo/cross-query withholding and the run-level dedup (website
 * domain-root, email, normalized business name). A business sharing ANY
 * key with an already-collected lead is one identity, not two.
 */
function identityKeysOf(lead: DiscoveredLead): string[] {
  const keys: string[] = [];
  if (lead.website) {
    keys.push(
      'site:' +
        lead.website
          .toLowerCase()
          .replace(/^https?:\/\//, '')
          .replace(/^www\./, '')
          .replace(/\/.*/, '')
    );
  }
  if (lead.email) keys.push('email:' + lead.email.toLowerCase());
  if (lead.businessName) {
    keys.push('name:' + lead.businessName.toLowerCase().replace(/[^a-z0-9]/g, ''));
  }
  return keys;
}

// ===== ASYNC JOB PROCESSOR =====

/**
 * Process a discovery job in the background.
 * Uses z-ai-web-dev-sdk for web search + LLM extraction.
 */
export async function processDiscoveryJob(
  jobId: string,
  userId: string,
  params: DiscoveryParams,
  orgId?: string
): Promise<void> {
  // Mark as running
  await db.discoveryJob.update({
    where: { id: jobId },
    data: { status: 'running', startedAt: new Date() },
  });

  try {
    const maxResults = Math.min(params.maxResults || RESULTS_PER_JOB, RESULTS_PER_JOB);

    // Step 1: Use web search to find businesses
    let zai: ZAI;
    try {
      zai = await ZAI.create();
    } catch {
      throw new Error('Failed to initialize AI SDK. Check API configuration.');
    }

    // Step 1a: PHASE 8/9 — TARGETING PLAN EXECUTION.
    // The job's targeting input (multi-niche / multi-country / optional
    // city) is parsed server-side into independent combos. Each combo runs
    // its own query set with its own targeting context, and every lead it
    // returns is attributed to THAT combo (niche/country/city/query) —
    // never to the raw comma-joined input. Combos run sequentially (the
    // shared SDK pacer keeps provider rate limits respected); one shared
    // identity map deduplicates across combos and records secondary niche
    // attributions instead of importing the same business twice.
    const plan = buildTargetingPlan(params);
    if (plan.invalid) {
      // Defensive: startDiscoveryJob already rejects invalid plans before
      // creating the job row. Reaching here means a stale/raced job.
      throw new DiscoverySourceError(
        plan.invalidReason || 'Invalid discovery targeting configuration.',
        'invalid_targeting'
      );
    }

    let discoveredLeads: DiscoveredLead[] = [];
    const skippedSourceNotes: string[] = [];
    const comboFailureNotes: string[] = [];
    let queriesRun = 0;
    let queriesFailed = 0;
    let malformedPayloads = 0;
    let combosCompleted = 0;
    let combosFailed = 0;
    let lastComboError: unknown = null;

    // Shared cross-combo identity state (Phases 8/10): one business
    // identity = one lead. The first combo to find a business owns its
    // primary niche attribution; later sightings (same or OTHER niche,
    // same or OTHER country) fill only empty fields in-memory and append
    // the secondary niche to `matchedNiches`.
    const seenIdentityKeys = new Set<string>();
    const keyLead = new Map<string, DiscoveredLead>();
    const keyNiche = new Map<string, string>();

    // Global query-budget safety valve (env-overridable): with many thin
    // combos the per-combo budgets alone could still fan out very widely;
    // this bounds the worst case honestly — unexecuted combos are recorded
    // as skipped and the job completes as PARTIAL, never silently dropped.
    const MAX_TOTAL_QUERIES =
      parseInt(process.env.DISCOVERY_MAX_TOTAL_QUERIES || '', 10) ||
      Math.max(searchQueryBudget(maxResults) * 4, 40);

    for (let ci = 0; ci < plan.combos.length; ci++) {
      const combo = plan.combos[ci];

      // Fair dynamic budget: the remaining target split across the
      // remaining combos (floor of 5 so every combo gets a real chance).
      // Rollover is automatic — earlier combos that under-deliver leave
      // budget for the later ones.
      const combosRemaining = plan.combos.length - ci;
      const comboBudget = Math.max(
        5,
        Math.ceil((maxResults - discoveredLeads.length) / combosRemaining)
      );

      if (ci > 0 && queriesRun >= MAX_TOTAL_QUERIES) {
        comboFailureNotes.push(
          `global query budget exhausted after ${queriesRun} queries — ${plan.combos.length - ci} targeting combo(s) not launched`
        );
        console.warn(`[DiscoveryService] global query budget (${MAX_TOTAL_QUERIES}) reached — stopping combo execution`);
        break;
      }

      const comboParams: DiscoveryParams = {
        ...params,
        niche: combo.niche,
        country: combo.country,
        city: combo.city,
        niches: undefined,
        countries: undefined,
        maxResults: comboBudget,
      };

      console.log(
        `[DiscoveryService] targeting combo ${ci + 1}/${plan.combos.length}: ${combo.label} (budget ${comboBudget}, ${discoveredLeads.length}/${maxResults} collected)`
      );

      try {
        let comboLeads: DiscoveredLead[] = [];

        if (params.source === 'all') {
          // Per-source quota (see note below) — each source searches the
          // FULL combo target; the merged, deduplicated set is bounded to
          // exactly comboBudget, so there is no over-delivery and no
          // overcharging regardless of how many sources are configured.
          const perSourceLimit = Math.min(Math.max(comboBudget, 10), RESULTS_PER_JOB);

          const settled = await Promise.allSettled(
            ALL_DISCOVERY_SOURCES.map((src) =>
              discoverFromSource(userId, zai, { ...comboParams, source: src, maxResults: perSourceLimit }, perSourceLimit)
            )
          );

          for (let i = 0; i < settled.length; i++) {
            const outcome = settled[i];
            if (outcome.status === 'fulfilled') {
              comboLeads.push(...outcome.value.leads);
              queriesRun += outcome.value.queriesRun;
              queriesFailed += outcome.value.queriesFailed;
              malformedPayloads += outcome.value.malformedPayloads;
            } else {
              const src = ALL_DISCOVERY_SOURCES[i];
              const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
              console.error(`[DiscoveryService] "all" mode: source ${src} skipped:`, reason);
              skippedSourceNotes.push(`${combo.label} — ${src}: ${reason}`);
            }
          }

          const beforeDedupe = comboLeads.length;
          comboLeads = dedupeDiscoveredLeads(comboLeads);
          comboLeads = comboLeads.slice(0, Math.max(comboBudget, 1));
          console.log(`[DiscoveryService] "all" mode combo "${combo.label}": merged ${beforeDedupe} results → ${comboLeads.length} unique leads`);
        } else {
          const result = await discoverFromSource(userId, zai, comboParams, comboBudget);
          comboLeads = result.leads;
          queriesRun += result.queriesRun;
          queriesFailed += result.queriesFailed;
          malformedPayloads += result.malformedPayloads;
        }

        combosCompleted++;

        // Stamp each lead with its combo's targeting context (fill-if-empty
        // — provider-stated values always win) so persistence never falls
        // back to a joined multi-value label and never substitutes
        // Worldwide for the combo's actual country.
        for (const lead of comboLeads) {
          lead.niche = lead.niche || combo.niche;
          lead.country = lead.country || combo.country;
          lead.city = lead.city || combo.city;
          lead.discoveredVia = lead.discoveredVia || combo.label;
        }

        // Cross-combo identity dedup + secondary niche attribution.
        const fresh: DiscoveredLead[] = [];
        for (const lead of comboLeads) {
          const keys = identityKeysOf(lead);
          if (keys.length === 0) {
            fresh.push(lead);
            continue;
          }
          const clashKey = keys.find((k) => seenIdentityKeys.has(k));
          if (!clashKey) {
            for (const k of keys) {
              seenIdentityKeys.add(k);
              keyLead.set(k, lead);
              keyNiche.set(k, combo.niche);
            }
            fresh.push(lead);
            continue;
          }

          // Same business identity re-sighted by another query/niche/country
          // (Phase 8/§10): merge into the kept lead — fill ONLY empty
          // fields, never overwrite existing evidence.
          const kept = keyLead.get(clashKey);
          if (kept) {
            kept.email = kept.email || lead.email;
            kept.phone = kept.phone || lead.phone;
            kept.website = kept.website || lead.website;
            kept.sourceUrl = kept.sourceUrl || lead.sourceUrl;
            kept.ownerName = kept.ownerName || lead.ownerName;
            kept.city = kept.city || lead.city;
            kept.country = kept.country || lead.country;
            if (kept.employeeCount == null && lead.employeeCount != null) {
              kept.employeeCount = lead.employeeCount;
            }
            if (!kept.employeeRange && lead.employeeRange) {
              kept.employeeRange = lead.employeeRange;
            }
            // Secondary niche attribution: the OTHER niche's query
            // independently surfaced the same business — preserve it.
            const firstNiche = keyNiche.get(clashKey);
            if (firstNiche && combo.niche.toLowerCase() !== firstNiche.toLowerCase()) {
              kept.matchedNiches = Array.from(
                new Set([...(kept.matchedNiches || []), firstNiche, combo.niche])
              );
            }
            // Independent-source corroboration within the run (§7.2).
            if (lead.source && kept.source && kept.source !== lead.source) {
              kept.corroborated = true;
            }
          }
        }
        discoveredLeads.push(...fresh);

        if (discoveredLeads.length >= maxResults) break;
      } catch (comboErr) {
        // A failing combo must not crash the run: remaining combos still
        // execute and already-collected valid results are retained — the
        // job completes as PARTIAL with the failure recorded.
        combosFailed++;
        lastComboError = comboErr;
        const reason = comboErr instanceof Error ? comboErr.message : String(comboErr);
        console.error(`[DiscoveryService] targeting combo "${combo.label}" failed:`, reason);
        comboFailureNotes.push(`${combo.label}: ${reason}`);
      }
    }

    console.log(
      `[DiscoveryService] targeting plan executed: ${combosCompleted}/${plan.combos.length} combos completed, ${discoveredLeads.length} unique leads, ${queriesRun} queries (${queriesFailed} failed, ${malformedPayloads} malformed)`
    );

    // Preserve the pre-Phase-8 single-combo failure semantics EXACTLY: a
    // job where EVERY combo failed rethrows the provider error so the
    // outer handler classifies provider-failure vs. genuine zero-results.
    if (combosCompleted === 0 && combosFailed > 0) {
      throw lastComboError;
    }

    // Step 1b: EMPLOYEE-COUNT ENRICHMENT (only when an employee constraint
    // is requested). Per-company targeted searches resolve missing sizes
    // from REAL evidence before validation — so the hard gate has real
    // data to verify instead of rejecting every candidate as unknown.
    const hardCriteria =
      params.criteria && hasEnforceableCriteria(params.criteria) ? params.criteria : null;
    let filteredOut = 0;
    const filterReasons = new Map<HardRejectReason, number>();

    if (hardCriteria && hasEmployeeConstraint(hardCriteria)) {
      try {
        const { enriched, enrichedCount } = await enrichLeadEvidence(userId, zai, discoveredLeads, params);
        discoveredLeads = enriched;
        console.log(`[DiscoveryService] enrichment resolved evidence for ${enrichedCount} candidates`);
      } catch (enrichErr) {
        console.error('[DiscoveryService] enrichment failed (continuing with unenriched candidates):', enrichErr);
      }
    }

    // Step 1c: HARD CRITERIA ENFORCEMENT (server-side, deterministic).
    // Runs AFTER provider results are received, BEFORE dedupe/credits/import.
    // This is INDEPENDENT of the AI extraction/ranking — a candidate that
    // violates an explicit hard constraint (or whose employee count cannot
    // be verified when an employee range was requested) is rejected here,
    // even if the AI scored it highly. Fewer verified results is honest;
    // padding the list with unverified companies is not acceptable.
    if (hardCriteria) {
      const beforeCount = discoveredLeads.length;
      const kept: DiscoveredLead[] = [];
      for (const lead of discoveredLeads) {
        const verdict = matchHardCriteria(lead, hardCriteria);
        if (verdict.match) {
          kept.push(lead);
        } else {
          filteredOut++;
          const reason = (verdict.reason || 'employee_count_unverified') as HardRejectReason;
          filterReasons.set(reason, (filterReasons.get(reason) || 0) + 1);
        }
      }
      discoveredLeads = rankVerifiedLeads(kept);
      console.log(
        `[DiscoveryService] hard criteria (${describeHardCriteria(hardCriteria)}): ${beforeCount} candidates → ${discoveredLeads.length} verified, ${filteredOut} rejected`
      );
    }

    // Step 2: Deduplicate and import leads
    let imported = 0;
    let duplicates = 0;
    let failedCount = 0;

    // Evidence-based verification tally (spec §7.2): the summary must state
    // HOW the stored verification labels were derived, never a blanket
    // "verified" claim. Corroboration by 2+ sources → partially_verified;
    // single-source imports stay unverified until a real verification
    // workflow assesses them.
    let partiallyVerifiedCount = 0;
    let unverifiedCount = 0;

    // Bounded, evidence-based website reachability checks (no AI, no
    // credits, fail-open). Findings are stored per lead as an evidence note
    // (+ websiteStatus on success) — a failed probe is recorded as an
    // observation that may be temporary, never as a permanent judgment.
    let websiteProbes = new Map<string, WebsiteProbeOutcome>();
    try {
      websiteProbes = await probeWebsitesForEvidence(discoveredLeads);
      if (websiteProbes.size > 0) {
        console.log(`[DiscoveryService] website reachability probes: ${websiteProbes.size} domain(s) checked`);
      }
    } catch (probeErr) {
      console.warn('[DiscoveryService] website probe step failed (continuing without probe evidence):', probeErr instanceof Error ? probeErr.message : probeErr);
    }

    // ── PHASE 10 — RUN-SCOPED DEDUP INDEX ──────────────────────────────
    // Load the user/org's active leads ONCE per run and match every
    // candidate in-memory through the shared priority core (domain →
    // email → phone → normalized name → name+location). The index grows
    // as leads import, so same-run duplicates (different queries, niches,
    // countries, or providers) resolve without per-lead database reads.
    // The whole import section — INCLUDING the index load — runs under a
    // per-user in-process lock, so two concurrent discovery jobs for the
    // same account can never race each other into creating the same
    // business twice (loading the index before the lock would leave a
    // check-then-create window between jobs).
    const importStats = await withUserImportLock(userId, async () => {
      const dedupIndex = await buildDedupIndex(userId);

      let importedLocal = 0;
      let duplicatesLocal = 0;
      let failedLocal = 0;
      let partiallyVerifiedLocal = 0;
      let unverifiedLocal = 0;

      for (const leadData of discoveredLeads) {
        try {
          // Check for duplicates — Phase 10 priority core, location-aware.
          const dupCheck = findDuplicateMatch(dedupIndex, {
            businessName: leadData.businessName,
            website: leadData.website,
            email: leadData.email,
            phone: leadData.phone,
            city: leadData.city || params.city,
            country: leadData.country,
          });

          if (dupCheck.isDuplicate) {
            duplicatesLocal++;
            // Preserve useful information from the duplicate listing instead of
            // discarding it (spec §8): fill empty fields + provenance. Non-
            // destructive, idempotent, never overwrites existing values.
            if (dupCheck.duplicateOf) {
              await mergeFillDuplicate(dupCheck.duplicateOf, leadData);
            }
            continue;
          }

          // Deduct credit for this lead. Idempotency key = job + position,
          // so a retried/replayed job can NEVER double-charge the same slot
          // (spec §12: usage accounting must be idempotent).
          const creditResult = await deductCredits({
            userId,
            action: 'lead_discovery',
            cost: CREDIT_COST_PER_LEAD,
            referenceId: jobId,
            idempotencyKey: `${jobId}:lead:${importedLocal}`,
          });

          if (!creditResult.success) {
            failedLocal++;
            continue;
          }

          // Canonical country (spec §5 normalization) — falls back to the raw
          // value when it cannot be confidently resolved, never guesses.
          // NOTE (Phase 9): the lead's own country comes from its TARGETING
          // COMBO (stamped during collection), never the job-level joined
          // multi-country string; worldwide combos keep null here.
          const rawCountry = leadData.country || '';
          const canonicalCountry = rawCountry ? normalizeCountryName(rawCountry) || rawCountry : null;

          // Honest import-time verification label: corroboration by 2+
          // independent sources during this run → partially_verified;
          // everything else → unverified (discovered, not yet assessed).
          const importVerificationStatus = deriveImportVerificationStatus(!!leadData.corroborated);
          if (importVerificationStatus === 'partially_verified') partiallyVerifiedLocal++;
          else unverifiedLocal++;

          // Website probe evidence for THIS lead (when its domain was probed)
          let websiteStatus: string | null = null;
          let probeNote = '';
          if (leadData.website) {
            let host: string | null = null;
            try {
              host = new URL(leadData.website).host.replace(/^www\./, '');
            } catch {
              host = null;
            }
            const probe = host ? websiteProbes.get(host) : undefined;
            if (probe?.reachable) {
              // The site answered — that is real, time-stamped evidence.
              websiteStatus = 'VERIFIED';
              probeNote = `Website responded to discovery reachability check on ${new Date().toISOString().slice(0, 10)} (${probe.detail}).`;
            } else if (probe) {
              probeNote = `Website did not respond during discovery check on ${new Date().toISOString().slice(0, 10)} (${probe.detail}) — may be a temporary or regional issue, not yet verified.`;
            }
          }

          // Phase 8 — secondary niche attributions are preserved in notes so
          // a business found by BOTH the "hospital" and "dentist" queries
          // keeps the full, honest attribution trail.
          const nichesNote =
            leadData.matchedNiches && leadData.matchedNiches.length > 1
              ? `Niches matched: ${Array.from(new Set(leadData.matchedNiches)).join(', ')}.`
              : '';

          try {
            // Create lead — tag with the lead's own source so "all" mode shows the real origin
            const createdLead = await db.lead.create({
              data: {
                userId,
                orgId: orgId || null,
                businessName: leadData.businessName,
                ownerName: leadData.ownerName || null,
                website: leadData.website || null,
                email: leadData.email || null,
                phone: leadData.phone || null,
                whatsapp: leadData.whatsapp || null,
                linkedin: leadData.linkedin || null,
                instagram: leadData.instagram || null,
                facebook: leadData.facebook || null,
                googleMapsListing: leadData.googleMapsListing || null,
                reviews: leadData.reviews || null,
                rating: leadData.rating || null,
                city: leadData.city || params.city || null,
                country: canonicalCountry,
                niche: leadData.niche || plan.niches[0] || params.niche,
                source: leadData.source || params.source,
                stage: 'discovered',
                hasWebsite: !!leadData.website,
                employeeCount:
                  typeof leadData.employeeCount === 'number' && Number.isFinite(leadData.employeeCount)
                    ? Math.round(leadData.employeeCount)
                    : null,
                employeeRange: leadData.employeeRange || null,
                sourceUrl: leadData.sourceUrl || null,
                discoveredVia: leadData.discoveredVia || null,
                // #262 provider-stable record id (Apollo org/person id,
                // GLEIF LEI, Companies House number, …) — only what the
                // provider actually returned, null otherwise.
                providerRecordId: leadData.providerRecordId || null,
                verificationStatus: importVerificationStatus,
                // Phase 9 — run metadata: every discovered lead links back to
                // the job that produced it (provenance/audit trail).
                discoveryJobId: jobId,
                notes: [
                  leadData.address ? `Address: ${leadData.address}` : '',
                  leadData.title ? `Contact title: ${leadData.title}` : '',
                  probeNote,
                  nichesNote,
                ]
                  .filter(Boolean)
                  .join(' ') || null,
                websiteStatus,
              },
            });

            // Workstream D — emit 'new_lead' event for autonomous continuation
            // (handleNewLeadEvent → continuePipelineForLead → Discovery agent).
            // Idempotent (idempotencyKey = 'new-lead:<userId>:<leadId>') —
            // a discovery retry or replay cannot duplicate the event.
            import('@/lib/ai/agent-event-dispatcher').then(({ notifyLeadCreated }) =>
              notifyLeadCreated(userId, createdLead.id, 'discovery').catch(() => {})
            ).catch(() => {});

            // The new lead joins the run's dedup index immediately so later
            // candidates in THIS run (and any job serialized behind the same
            // per-user lock) resolve to it instead of double-importing.
            addIndexEntry(dedupIndex, {
              id: createdLead.id,
              businessName: createdLead.businessName,
              email: createdLead.email,
              website: createdLead.website,
              phone: createdLead.phone,
              city: createdLead.city,
              country: createdLead.country,
            });
          } catch (createErr) {
            // The lead was NOT saved — the credit must not be kept (spec §12:
            // never charge for a failed operation). Idempotent deduction means
            // the refund plus key makes retries safe.
            failedLocal++;
            console.error(`[DiscoveryService] Failed to import lead — refunding credit:`, createErr);
            await refundCredits({
              userId,
              amount: CREDIT_COST_PER_LEAD,
              originalAction: 'lead_discovery',
              referenceId: jobId,
              // Same slot identity as the deduction — a retried/replayed job can
              // never double-refund the same lead slot (one charge ↔ one refund).
              idempotencyKey: `${jobId}:lead:${importedLocal}:refund`,
            }).catch((refundErr) => {
              console.error('[DiscoveryService] Credit refund failed (ledger keeps reference):', refundErr);
            });
            continue;
          }

          importedLocal++;
        } catch (leadErr) {
          failedLocal++;
          console.error(`[DiscoveryService] Failed to import lead:`, leadErr);
        }
      }

      return {
        imported: importedLocal,
        duplicates: duplicatesLocal,
        failed: failedLocal,
        partiallyVerified: partiallyVerifiedLocal,
        unverified: unverifiedLocal,
      };
    });

    imported = importStats.imported;
    duplicates = importStats.duplicates;
    failedCount = importStats.failed;
    partiallyVerifiedCount = importStats.partiallyVerified;
    unverifiedCount = importStats.unverified;

    // ── PHASE 7 — TERMINAL OUTCOME CLASSIFICATION ───────────────────
    // Five honest states: success / partial / zero_results /
    // provider_failure / invalid_targeting. Any sub-job failure (queries,
    // "all"-mode sources, targeting combos, malformed provider payloads)
    // makes the run PARTIAL — valid results retained, nothing silently
    // dropped, nothing invented — regardless of how many results landed.
    // A clean run with no failures and no results is the only honest
    // zero_results.
    const hadSubJobFailures =
      queriesFailed > 0 ||
      malformedPayloads > 0 ||
      skippedSourceNotes.length > 0 ||
      combosFailed > 0 ||
      comboFailureNotes.length > 0;
    const outcome: DiscoveryOutcome =
      discoveredLeads.length > 0
        ? hadSubJobFailures
          ? 'partial'
          : 'success'
        : hadSubJobFailures
          ? 'partial'
          : 'zero_results';

    // Update job as completed — filteredOut records honest rejection counts
    await db.discoveryJob.update({
      where: { id: jobId },
      data: {
        status: 'completed',
        totalFound: discoveredLeads.length,
        imported,
        duplicates,
        failed: failedCount,
        filteredOut,
        resultData: JSON.stringify(discoveredLeads.slice(0, 100)), // Store up to 100 results
        completedAt: new Date(),
        outcome,
      },
    });

    // Audit log — includes the verification tally for traceability
    await logAuditEvent(userId, 'discovery_completed', {
      jobId,
      source: params.source,
      totalFound: discoveredLeads.length,
      imported,
      duplicates,
      failed: failedCount,
      outcome,
      targeting: {
        niches: plan.niches,
        countries: plan.countries,
        city: plan.city ?? null,
        combosCompleted,
        combosFailed,
        queriesRun,
        queriesFailed,
        malformedPayloads,
      },
      verificationTally: {
        partially_verified: partiallyVerifiedCount,
        unverified: unverifiedCount,
      },
    });

    // User-facing notification (deduped per discovery job) — HONEST counts:
    // the summary distinguishes corroboration-based "partially verified"
    // from single-source "not yet verified" and never calls AI-discovered
    // records "verified" (spec §7.2: verification requires a method).
    const summaryMessage = buildDiscoveryCompletionMessage({
      source: params.source || '',
      imported,
      partiallyVerified: partiallyVerifiedCount,
      unverified: unverifiedCount,
      duplicates,
      filteredOut,
      filterReasonFragments:
        hardCriteria && filterReasons.size > 0
          ? Array.from(filterReasons.entries()).slice(0, 3).map(([r, n]) => `${n} ${describeRejectReason(r)}`)
          : [],
      skippedSourceFragments: [...skippedSourceNotes, ...comboFailureNotes]
        .map((n) => n.split(':')[0].trim())
        .filter(Boolean),
    });
    await createNotificationOnce({
      userId,
      type: 'discovery_completed',
      title:
        outcome === 'partial'
          ? 'Lead discovery completed (partial)'
          : 'Lead discovery completed',
      message: summaryMessage,
      actionUrl: imported > 0 ? '/business-ai/leads' : '/business-ai/discover',
      metadata: {
        jobId,
        source: params.source,
        outcome,
        totalFound: discoveredLeads.length,
        imported,
        duplicates,
        failed: failedCount,
        filteredOut,
        verificationTally: { partially_verified: partiallyVerifiedCount, unverified: unverifiedCount },
      },
      dedupeKey: `discovery:${jobId}:completed`,
    }).catch(() => {
      // Never fail the discovery path because of a notification problem
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';

    // ══ HONEST OUTCOME CLASSIFICATION (spec §3.4 / Phase 7) ═════════
    // A provider that answered "no results" is NOT a failure. Blanket-
    // failing genuine zero-result searches is exactly what produced the
    // old misleading "No suitable leads found" behavior.
    if (error instanceof DiscoverySourceError && error.kind === 'no_results') {
      const reason = `No results: ${errorMessage}`;
      await db.discoveryJob.update({
        where: { id: jobId },
        data: {
          status: 'completed',
          totalFound: 0,
          imported: 0,
          duplicates: 0,
          failed: 0,
          filteredOut: 0,
          errorMessage: reason,
          completedAt: new Date(),
          outcome: 'zero_results',
        },
      });

      await logAuditEvent(userId, 'discovery_completed_empty', {
        jobId,
        source: params.source,
        reason: errorMessage,
      });

      await createNotificationOnce({
        userId,
        type: 'discovery_completed',
        title: 'Lead discovery completed — no results',
        message: `No matching businesses were returned: ${errorMessage}`,
        actionUrl: '/business-ai/discover',
        metadata: { jobId, source: params.source, totalFound: 0, imported: 0 },
        dedupeKey: `discovery:${jobId}:completed`,
      }).catch(() => {
        // Never fail the discovery path because of a notification problem
      });
      return;
    }

    // Provider failure / rate limit / infrastructure error — job failed,
    // with a truthful, actionable message (retry window when known).
    // Invalid targeting (defensive path) is classified distinctly.
    const outcome: DiscoveryOutcome =
      error instanceof DiscoverySourceError && error.kind === 'invalid_targeting'
        ? 'invalid_targeting'
        : 'provider_failure';
    const friendlyMessage =
      error instanceof DiscoverySourceError && error.kind === 'rate_limited'
        ? `${errorMessage}${error.retryAfterMinutes ? ` (retry in ~${error.retryAfterMinutes} min)` : ''}`
        : errorMessage;

    // Update job as failed
    await db.discoveryJob.update({
      where: { id: jobId },
      data: {
        status: 'failed',
        errorMessage: friendlyMessage,
        completedAt: new Date(),
        outcome,
      },
    });

    // Audit log
    await logAuditEvent(userId, 'discovery_failed', {
      jobId,
      source: params.source,
      error: errorMessage,
    });

    // User-facing notification — safe message only (the raw error stays in
    // the job record / audit log, never in the notification text).
    await createNotificationOnce({
      userId,
      type: 'discovery_failed',
      title: 'Lead discovery failed',
      message: `The discovery run for ${params.source || 'your sources'} could not be completed. Please try again from the Discover page.`,
      actionUrl: '/business-ai/discover',
      metadata: { jobId, source: params.source },
      dedupeKey: `discovery:${jobId}:failed`,
    }).catch(() => {
      // Never fail the discovery path because of a notification problem
    });
  }
}

// ===== SEARCH QUERY BUILDER =====

/** Per-source execution outcome with Phase 7 reliability stats. */
interface SourceRunOutcome {
  leads: DiscoveredLead[];
  /** Search queries actually executed against the provider. */
  queriesRun: number;
  /** Queries that threw (network/API errors) — feeds the partial state. */
  queriesFailed: number;
  /** Queries whose provider payload was not a usable result array. */
  malformedPayloads: number;
}

/**
 * REAL-DATA-ONLY dispatcher for one source.
 *  - ai_search        → built-in AI web search (existing z-ai flow, real results)
 *  - every other source → the source's real adapter (official API or live scraping)
 *
 * Throws on failure so single-source jobs fail with the exact provider error
 * (config missing / rate limited / API error) and "all"-mode fan-out records
 * the source as skipped. Fake or placeholder data is NEVER returned.
 */
async function discoverFromSource(
  userId: string,
  zai: ZAI,
  params: DiscoveryParams,
  maxResults: number
): Promise<SourceRunOutcome> {
  if (params.source === 'ai_search') {
    const run = await searchSourceLeads(userId, zai, params, maxResults);
    const leads = sanitizeDiscoveredLeads(run.leads, params, maxResults);
    return {
      leads,
      queriesRun: run.queriesRun,
      queriesFailed: run.queriesFailed,
      malformedPayloads: run.malformedPayloads,
    };
  }

  const searchLocation = [params.city, params.country].filter(Boolean).join(', ');
  const result = await runSourceAdapter(
    params.source as DiscoverySourceId,
    params.niche,
    searchLocation,
    maxResults
  );

  if (result.error) {
    // Surface the exact, honest reason — preserving the structured kind so
    // the job processor can distinguish "genuinely no results" from "provider
    // failed / rate limited" (spec §3.4) instead of a blanket failure.
    throw new DiscoverySourceError(
      result.error.message,
      result.error.kind,
      result.error.retryAfterMinutes
    );
  }

  return {
    leads: sanitizeDiscoveredLeads(result.leads, params, maxResults),
    queriesRun: 0,
    queriesFailed: 0,
    malformedPayloads: 0,
  };
}

/**
 * Universal lead validation (applies to EVERY source, including AI search):
 *   1. A lead without a business name is discarded.
 *   2. Malformed / junk records are discarded (names that are actually URLs,
 *      email addresses, or pathologically long strings — clearly not a
 *      business identity).
 *   3. A candidate that EXPLICITLY contradicts the requested geography is
 *      discarded (its own stated country resolves to a different country
 *      than the one the user asked for). Candidates with NO stated country,
 *      or an unresolvable one, are kept — absence of evidence is not a
 *      contradiction (worldwide searches legitimately return such leads).
 *   4. Per-source duplicates are removed.
 *
 * NOTE — location is intentionally NOT a rejection criterion otherwise.
 * The previous rule ("a lead without any location information — its own, or
 * the search's — is discarded") could only ever fire on WORLDWIDE searches:
 * when the search itself had a location, `params.city`/`params.country`
 * made every candidate pass. On worldwide runs (no country/city selected)
 * candidates legitimately carry no location, so the rule silently
 * discarded ALL extracted results — the job then "completed" with
 * totalFound=0 and nothing persisted to the Leads page. Worldwide
 * candidates are now retained; location is displayed as "Unknown
 * location" when absent (matches the Leads UI).
 */
export function sanitizeDiscoveredLeads(
  leads: DiscoveredLead[],
  params: DiscoveryParams,
  maxResults: number
): DiscoveredLead[] {
  const seen = new Set<string>();
  const out: DiscoveredLead[] = [];

  const requestedCountry = params.country
    ? normalizeCountryName(params.country)?.toLowerCase() || null
    : null;

  for (const lead of leads) {
    // Phase 7 — canonical field normalization for EVERY source (adapters,
    // AI search, everything): consistent URLs/emails/phones/rating.
    const candidate = normalizeLeadFields({ ...lead }) as unknown as DiscoveredLead;

    const name = (candidate.businessName || '').trim();
    if (!name || name.length < 2) continue;

    // Malformed identity guard: a "business name" that is actually a URL,
    // an email address, or a >120-char fragment is extraction noise, not a
    // real business. Conservative — only unambiguous junk is dropped.
    const lowered = name.toLowerCase();
    if (
      lowered.includes('http://') ||
      lowered.includes('https://') ||
      lowered.startsWith('www.') ||
      lowered.includes('@') ||
      name.length > 120
    ) {
      continue;
    }

    // Geography contradiction: the candidate EXPLICITLY states a country
    // that is different from the requested one. When either side cannot be
    // confidently canonicalized, the check is skipped (never guesses).
    if (requestedCountry && candidate.country) {
      const candidateCountry = normalizeCountryName(candidate.country)?.toLowerCase() || null;
      if (candidateCountry && candidateCountry !== requestedCountry) {
        continue;
      }
    }

    const key = `${name.toLowerCase()}|${(candidate.phone || candidate.website || candidate.city || '').toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      ...candidate,
      businessName: name,
      niche: candidate.niche || params.niche,
      source: candidate.source || params.source,
    });

    if (out.length >= maxResults) break;
  }

  return out;
}

/**
 * Deterministic ranking of VALIDATED leads (runs after hard-criteria
 * enforcement, before import):
 *   1. Leads with a verified exact employeeCount first, then range-only,
 *      then unknown — most verifiable evidence first.
 *   2. Within each tier: higher rating first, then leads with a website.
 * The ordering is stable, so results are reproducible for the same input.
 */
function rankVerifiedLeads(leads: DiscoveredLead[]): DiscoveredLead[] {
  const evidenceTier = (lead: DiscoveredLead): number =>
    typeof lead.employeeCount === 'number' && Number.isFinite(lead.employeeCount) ? 0 : lead.employeeRange ? 1 : 2;
  return [...leads].sort((a, b) => {
    const tier = evidenceTier(a) - evidenceTier(b);
    if (tier !== 0) return tier;
    const rating = (b.rating ?? 0) - (a.rating ?? 0);
    if (rating !== 0) return rating;
    return (b.website ? 1 : 0) - (a.website ? 1 : 0);
  });
}

// ===== DUPLICATE MERGE-FILL (spec §8) =====

/**
 * Fill ONLY empty fields on an existing lead from a duplicate discovery
 * result. Never overwrites existing (stronger) evidence with incoming
 * (weaker) evidence — non-conflicting merge only. Idempotent: running
 * again changes nothing. Preserves the duplicate listing's provenance in
 * notes and upgrades verification when the second sighting comes from a
 * DIFFERENT source (independent corroboration, spec §7.2).
 *
 * Phase 8/10 — the provenance note also records WHICH niche's query
 * re-surfaced the business ("hospital" lead re-sighted by the "dentist"
 * query), so multi-niche attribution survives cross-run deduplication
 * without ever relabeling the existing lead.
 */
async function mergeFillDuplicate(leadId: string, incoming: DiscoveredLead): Promise<void> {
  try {
    const existing = await db.lead.findUnique({ where: { id: leadId } });
    if (!existing) return;

    const data: Record<string, unknown> = {};
    if (!existing.email && incoming.email) data.email = incoming.email;
    if (!existing.phone && incoming.phone) data.phone = incoming.phone;
    if (!existing.website && incoming.website) {
      data.website = incoming.website;
      data.hasWebsite = true;
    }
    if (!existing.sourceUrl && incoming.sourceUrl) data.sourceUrl = incoming.sourceUrl;
    if (
      incoming.employeeCount != null &&
      Number.isFinite(incoming.employeeCount) &&
      existing.employeeCount == null
    ) {
      data.employeeCount = Math.round(incoming.employeeCount);
    }
    if (incoming.employeeRange && !existing.employeeRange) {
      data.employeeRange = incoming.employeeRange;
    }

    // Independent corroboration: same identity, different source
    if (
      existing.verificationStatus === 'unverified' &&
      incoming.source &&
      existing.source &&
      existing.source !== incoming.source
    ) {
      data.verificationStatus = 'partially_verified';
    }

    const mergedSomething = Object.keys(data).length > 0;

    // Bounded provenance note (never overwrite the user's own notes):
    // records the re-sighting's niche/query attribution (Phase 8) — the
    // existing lead's own niche label is NEVER changed.
    const nicheBit =
      incoming.niche && existing.niche && incoming.niche.toLowerCase() !== existing.niche.toLowerCase()
        ? ` (niche: ${incoming.niche})`
        : incoming.niche && !existing.niche
          ? ` (niche: ${incoming.niche})`
          : '';
    const provenance = `Re-sighted via ${incoming.source}${nicheBit}${incoming.discoveredVia ? ` — query: ${incoming.discoveredVia.slice(0, 160)}` : incoming.sourceUrl ? ` — ${incoming.sourceUrl}` : ''}; merged non-conflicting fields only.`;
    const currentNotes = existing.notes || '';
    const nextNotes = (currentNotes ? `${currentNotes} | ` : '') + provenance;
    data.notes = nextNotes.length > 2000 ? nextNotes.slice(-2000) : nextNotes;

    // Even when no FIELD merged, the attribution provenance is itself new
    // information worth preserving (a niche re-sighting is a real signal).
    await db.lead.update({ where: { id: leadId }, data });
  } catch (mergeErr) {
    // Merge-fill is best-effort: the duplicate is still counted, never fatal
    console.warn('[DiscoveryService] merge-fill skipped:', mergeErr instanceof Error ? mergeErr.message : mergeErr);
  }
}

// ===== WEBSITE REACHABILITY PROBE (spec §6: evidence-based, bounded) =====

const WEBSITE_PROBE_TIMEOUT_MS = 4000;
const WEBSITE_PROBE_MAX_PER_JOB = parseInt(process.env.DISCOVERY_WEBSITE_PROBE_MAX || '20', 10);

interface WebsiteProbeOutcome {
  /** The server answered (any HTTP status) — network-level reachability. */
  reachable: boolean;
  /** Human-readable evidence: HTTP status, or the network error. */
  detail: string;
}

/**
 * Probe ONE website for network reachability. ANY HTTP response (including
 * 401/403 bot blocks and 5xx) counts as "reachable" — the server answered.
 * Only network-level failures (DNS, refused, TLS, timeout) are unreachable.
 * A temporary failure is never stored as a permanent judgment: the evidence
 * note explicitly says the site may be temporarily unavailable.
 */
async function probeWebsiteOnce(url: string): Promise<WebsiteProbeOutcome> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(WEBSITE_PROBE_TIMEOUT_MS),
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; AcquisitionOS-Bot/1.0; +https://acquisitionos.com)',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      redirect: 'follow',
    });
    return { reachable: true, detail: `HTTP ${response.status}` };
  } catch (err) {
    const detail = err instanceof Error
      ? (err.name === 'TimeoutError' || /timeout|abort/i.test(err.message) ? 'timed out' : err.message.slice(0, 120))
      : 'network error';
    return { reachable: false, detail };
  }
}

/**
 * Bounded reachability check for discovered leads that HAVE a website:
 * sequential, domain-deduplicated, capped per job (fail-open — any probe
 * problem never blocks the import). No AI calls, no credits.
 */
async function probeWebsitesForEvidence(
  leads: DiscoveredLead[],
  maxProbes = WEBSITE_PROBE_MAX_PER_JOB
): Promise<Map<string, WebsiteProbeOutcome>> {
  const byDomain = new Map<string, string>();
  for (const lead of leads) {
    const site = (lead.website || '').trim();
    if (!site) continue;
    try {
      const host = new URL(site).host.replace(/^www\./, '');
      if (!byDomain.has(host)) byDomain.set(host, site);
    } catch {
      // Unparseable URL — skip probing; the lead keeps its raw website value
    }
  }

  const outcomes = new Map<string, WebsiteProbeOutcome>();
  let probed = 0;
  for (const [host, url] of byDomain) {
    if (probed >= maxProbes) break;
    probed++;
    outcomes.set(host, await probeWebsiteOnce(url));
    await sleep(300); // small stagger between probes
  }
  return outcomes;
}

// ===== HONEST COMPLETION SUMMARY (spec §7.2 / §10) =====

export interface DiscoveryCompletionSummary {
  source: string;
  imported: number;
  /** Leads tagged partially_verified (corroborated by 2+ sources). */
  partiallyVerified: number;
  /** Leads tagged unverified — discovered, not yet assessed. */
  unverified: number;
  duplicates: number;
  filteredOut: number;
  /** Preformatted rejection-reason fragments, e.g. ["12 unknown employee count"]. */
  filterReasonFragments: string[];
  /** Preformatted skipped-source fragments, e.g. ["yelp: not configured"]. */
  skippedSourceFragments: string[];
}

/**
 * Build the user-facing completion message. The word "verified" is NEVER
 * used for leads whose stored status is unverified — corroboration by 2+
 * sources is reported as "partially verified", single-source imports as
 * "not yet verified". This is the honest summary required by spec §7.2:
 * AI extraction alone is discovery, not verification.
 */
export function buildDiscoveryCompletionMessage(s: DiscoveryCompletionSummary): string {
  const source = s.source || 'your sources';
  if (s.imported <= 0) {
    let message = `Discovery finished for ${source} — no leads were imported this time.`;
    if (s.filteredOut > 0) {
      message += ` ${s.filteredOut} candidate${s.filteredOut === 1 ? '' : 's'} rejected by hard filters${s.filterReasonFragments.length ? ' — ' + s.filterReasonFragments.slice(0, 3).join(', ') : ''}.`;
    }
    if (s.skippedSourceFragments.length > 0) {
      message += ` Skipped: ${s.skippedSourceFragments.slice(0, 3).join(', ')}${s.skippedSourceFragments.length > 3 ? ` +${s.skippedSourceFragments.length - 3} more` : ''}.`;
    }
    return message;
  }

  const parts: string[] = [
    `Discovery finished: ${s.imported} lead${s.imported === 1 ? '' : 's'} imported from ${source}`,
  ];
  if (s.partiallyVerified > 0 || s.unverified > 0) {
    parts.push(
      `${s.partiallyVerified} partially verified (same business seen in 2+ sources), ${s.unverified} not yet verified (single source — pending assessment)`
    );
  }
  if (s.duplicates > 0) parts.push(`${s.duplicates} duplicate${s.duplicates === 1 ? '' : 's'} skipped`);
  let message = parts.join(' — ') + '.';
  if (s.filteredOut > 0) {
    message += ` Hard filters rejected ${s.filteredOut} candidate${s.filteredOut === 1 ? '' : 's'}${s.filterReasonFragments.length ? ' — ' + s.filterReasonFragments.slice(0, 3).join(', ') : ''}.`;
  }
  if (s.skippedSourceFragments.length > 0) {
    message += ` Skipped: ${s.skippedSourceFragments.slice(0, 3).join(', ')}${s.skippedSourceFragments.length > 3 ? ` +${s.skippedSourceFragments.length - 3} more` : ''}.`;
  }
  return message;
}


/**
 * Run deterministic discovery text generation through the account-aware
 * provider boundary. Platform web_search remains a separate service tool.
 */
async function executeDiscoveryCompletion(
  userId: string,
  action: string,
  messages: Array<{ role: 'system' | 'user'; content: string }>
): Promise<string> {
  const result = await executeAICompletion({
    messages,
    config: { temperature: 0 },
  }, userId, action);
  if (!result.success) {
    throw new Error(result.error || 'Lead discovery AI completion failed');
  }
  return result.content || '';
}

// ===== LEAD EVIDENCE ENRICHMENT =====

/**
 * Resolve missing hard-constraint data (employee count, website) for
 * candidates via targeted per-company web searches.
 *
 * The generic provider (web search) has no native employee filter, and list
 * pages rarely expose each company's size or URL in its snippet. Without
 * this step nearly every candidate arrives with employeeCount = null and
 * website = null, and an explicit "20-200 employees + website" request
 * would (honestly) reject almost everything.
 *
 * Honesty guarantees:
 *   - values come ONLY from explicit statements in real search evidence;
 *   - the enrichment LLM is forbidden from estimating/averaging/guessing;
 *   - evidence that states nothing leaves the field UNKNOWN, which the
 *     hard validator then rejects — we never fabricate a passing value.
 */
async function enrichLeadEvidence(
  userId: string,
  zai: ZAI,
  leads: DiscoveredLead[],
  params: DiscoveryParams,
  maxCandidates = 30,
  batchSize = 5
): Promise<{ enriched: DiscoveredLead[]; enrichedCount: number }> {
  const needIndexes: number[] = [];
  leads.forEach((lead, idx) => {
    const needsSize = lead.employeeCount == null && !lead.employeeRange;
    const needsSite = !lead.website;
    if (needsSize || needsSite) needIndexes.push(idx);
  });

  if (needIndexes.length === 0) {
    return { enriched: leads, enrichedCount: 0 };
  }

  const capped = needIndexes.slice(0, maxCandidates);
  const updates = new Map<
    number,
    { employeeCount: number | null; employeeRange: string | null; website?: string | null }
  >();

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  // One evidence search per candidate. All SDK calls go through the shared
  // job-wide pacer (pacedZaiCall), which spaces calls out and retries 429s.
  // Phase 8: the query uses the LEAD's own niche (its combo attribution),
  // never a job-level joined multi-niche string.
  async function searchEvidence(lead: DiscoveredLead): Promise<Array<{ name?: string; url?: string; snippet?: string }>> {
    const query = `"${lead.businessName}" ${lead.niche || params.niche} official website employees company size headcount`;
    try {
      const res: unknown = await pacedZaiCall(() => zai.functions.invoke('web_search', { query, num: 5 }));
      return Array.isArray(res) ? (res as Array<{ name?: string; url?: string; snippet?: string }>) : [];
    } catch (err) {
      console.error(`[DiscoveryService] evidence search failed for "${lead.businessName}":`, err instanceof Error ? err.message : err);
      return [];
    }
  }

  for (let i = 0; i < capped.length; i += batchSize) {
    const batch = capped.slice(i, i + batchSize);

    // Gather REAL evidence for each company in the batch (staggered, retry-on-429)
    const evidences: Array<{ status: 'fulfilled' | 'rejected'; value?: Array<{ name?: string; url?: string; snippet?: string }> }> = [];
    for (let j = 0; j < batch.length; j++) {
      const lead = leads[batch[j]];
      if (j > 0) await sleep(1200); // stagger to stay under the rate limit
      try {
        evidences.push({ status: 'fulfilled', value: await searchEvidence(lead) });
      } catch {
        evidences.push({ status: 'rejected' });
      }
    }

    const evidenceText = batch
      .map((leadIdx, j) => {
        const lead = leads[leadIdx];
        const ev = evidences[j];
        if (ev.status !== 'fulfilled' || !Array.isArray(ev.value) || ev.value.length === 0) {
          return `[company ${j + 1}: ${lead.businessName}]\n(no search evidence found)`;
        }
        const rows = ev.value
          .slice(0, 5)
          .map((r: { name?: string; url?: string; snippet?: string }) =>
            `- ${(r.name || '').slice(0, 120)}: ${(r.snippet || '').slice(0, 300)} (${r.url || ''})`
          )
          .join('\n');
        return `[company ${j + 1}: ${lead.businessName}]\n${rows}`;
      })
      .join('\n\n');

    try {
      const content = await executeDiscoveryCompletion(userId, 'lead_discovery_evidence_enrichment', [
            {
              role: 'system',
              content:
                'You are a precise data extraction assistant. Return only valid JSON arrays. NEVER invent, estimate, or average values — extract only what the evidence explicitly states.',
            },
            {
              role: 'user',
              content: `For each company below, extract its official website and current employee count from the search evidence ONLY.
Rules:
- website: the company's OWN official website URL (e.g. https://acme.io) if it is clearly identifiable from the evidence (its domain appearing as the company's site, a LinkedIn/company-directory entry linking to it). Otherwise null. Never return a marketplace, news article, or job-board URL.
- employeeCount/employeeRange: use ONLY explicit statements of employee count / headcount / company size (e.g. "85 employees", "51-200 employees", "10,000+ employees"). Exact number → employeeCount (employeeRange null). Only a range → employeeRange as that exact string (employeeCount null).
- NEVER estimate or guess. If the evidence does not state a value, return null for that field.
Return ONLY a JSON array with one object per company, in the same order as given: {"website": string|null, "employeeCount": number|null, "employeeRange": string|null}

${evidenceText}`,
          },
      ]);

      let cleaned = (content || '[]').trim();
      if (cleaned.startsWith('```')) {
        cleaned = cleaned.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
      }
      const arr = JSON.parse(cleaned);
      if (Array.isArray(arr)) {
        batch.forEach((leadIdx, j) => {
          const item = arr[j] as Record<string, unknown> | undefined;
          if (!item) return;
          const ec =
            typeof item.employeeCount === 'number' &&
            Number.isFinite(item.employeeCount) &&
            item.employeeCount > 0
              ? Math.round(item.employeeCount)
              : null;
          const er =
            typeof item.employeeRange === 'string' && item.employeeRange.trim()
              ? item.employeeRange.trim().slice(0, 40)
              : null;
          const site =
            typeof item.website === 'string' && /^https?:\/\//i.test(item.website.trim())
              ? item.website.trim()
              : null;
          // Deterministic anti-misattribution guard: only accept a resolved
          // website when the domain clearly corresponds to the company name
          // ("Juro" → juro.com ✓, "Juro" → rfp.wiki ✗). Prevents enrichment
          // from attaching a directory/news domain to a company.
          let guardedSite: string | null = null;
          if (site) {
            try {
              const host = new URL(site).hostname.replace(/^www\./, '');
              const domainRoot = host.split('.').slice(-2).join('.');
              const nameToken = leads[leadIdx].businessName.toLowerCase().replace(/[^a-z0-9]/g, '');
              const domainToken = domainRoot.replace(/[^a-z0-9]/g, '');
              if (nameToken.length >= 4 && domainToken.includes(nameToken)) {
                guardedSite = site;
              }
            } catch {
              guardedSite = null;
            }
          }
          if (ec !== null || er !== null || guardedSite !== null) {
            updates.set(leadIdx, { employeeCount: ec, employeeRange: er, website: guardedSite });
          }
        });
      }
    } catch (err) {
      console.error('[DiscoveryService] evidence enrichment batch failed:', err);
    }
  }

  const enriched = [...leads];
  let enrichedCount = 0;
  for (const [idx, data] of updates) {
    const lead = enriched[idx];
    // Fill ONLY missing values — never overwrite data the provider gave us
    enriched[idx] = {
      ...lead,
      employeeCount: lead.employeeCount ?? data.employeeCount,
      employeeRange: lead.employeeRange ?? data.employeeRange,
      website: lead.website || data.website || undefined,
    };
    enrichedCount++;
  }

  console.log(
    `[DiscoveryService] evidence enrichment: ${capped.length} candidates looked up, ${enrichedCount} resolved with evidence`
  );

  return { enriched, enrichedCount };
}

/**
 * Generate well-known sub-areas (neighborhoods/districts) of a location via
 * ONE paced LLM call. Used ONLY to construct additional search phrasings for
 * locality fan-out — never to fabricate lead data. Returns [] on any failure
 * (malformed payload, non-string entries, provider error): no locality
 * expansion is strictly better than wrong expansion.
 */
async function generateSubLocalities(
  userId: string,
  location: string,
  maxAreas: number
): Promise<string[]> {
  if (maxAreas <= 0 || !location) return [];
  const capped = Math.min(maxAreas, 8);
  try {
    const content = await executeDiscoveryCompletion(userId, 'lead_discovery_locality_expansion', [
          {
            role: 'system',
            content:
              'You are a geography assistant. Return only a valid JSON array of strings. No markdown, no explanations.',
          },
          {
            role: 'user',
            content:
              `List ${capped} well-known neighborhoods, districts, or suburban areas of ${location}. ` +
              'Only real, widely recognized area names that local residents would use. ' +
              'Return a JSON array of strings, e.g. ["Area One", "Area Two"].',
          },
      ]);

    let cleaned = content.trim();
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
    }
    const parsed: unknown = JSON.parse(cleaned);
    if (!Array.isArray(parsed)) return [];

    return parsed
      .filter((a): a is string => typeof a === 'string' && a.trim().length >= 2 && a.trim().length <= 60)
      .map((a) => a.trim())
      .filter((a, i, arr) => arr.indexOf(a) === i) // dedupe areas
      .slice(0, capped);
  } catch (err) {
    console.warn(
      '[DiscoveryService] locality fan-out skipped (area generation failed, continuing with deterministic queries):',
      err instanceof Error ? err.message : err
    );
    return [];
  }
}

/**
 * Run web-search + LLM extraction for ONE source. Used directly for single-source
 * jobs and per-source inside the "all" parallel fan-out. Returns Phase 7
 * reliability stats alongside the leads so the job processor can classify
 * success vs. partial (query failures, malformed provider payloads).
 */
async function searchSourceLeads(
  userId: string,
  zai: ZAI,
  params: DiscoveryParams,
  maxResults: number
): Promise<SourceRunOutcome> {
  const discoveredLeads: DiscoveredLead[] = [];
  let queriesRun = 0;
  let queriesFailed = 0;
  let malformedPayloads = 0;
  // Deterministic query plan (base + synonyms + directory + extra phrasings),
  // budget-scaled to the requested target by buildSearchQueries itself.
  const searchQueries = buildSearchQueries(params);
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  // LOCALITY FAN-OUT — the highest-yield expansion when the budget has
  // headroom (2026-10-19 probe: each sub-area query added +7..+9 NEW unique
  // URLs vs +1..+5 for phrasing variants). One paced LLM call lists
  // well-known sub-areas of the location — these are PUBLIC GEOGRAPHIC
  // FACTS used only as search phrasings; leads themselves still come
  // exclusively from real web_search results, so a hallucinated area name
  // can only yield fewer results, never fabricated ones. Failure of the
  // call is non-fatal: the deterministic queries already ran cover the
  // base recall, and the loop below stops at maxResults either way.
  const budget = searchQueryBudget(params.maxResults);
  if (searchQueries.length < budget && (params.city || params.country)) {
    const location = [params.city, params.country].filter(Boolean).join(', ');
    const areas = await generateSubLocalities(userId, location, budget - searchQueries.length);
    for (const area of areas) {
      searchQueries.push(`${params.niche} in ${area}, ${location}`.replace(/\s+/g, ' '));
    }
    if (areas.length > 0) {
      console.log(
        `[DiscoveryService] locality fan-out: +${areas.length} sub-area queries (${areas.slice(0, 3).join(', ')}${areas.length > 3 ? ', …' : ''}) within budget ${budget}`
      );
    }
  }

  // The web_search provider rate-limits bursts (429). Searches run with a
  // stagger and retry-with-backoff so a full job completes reliably.
  // NOTE: `num` always requests the full ~20-result provider page. The
  // provider TRUNCATES to small num values (verified: num=3 → exactly 3
  // results), so shrinking the request to the remaining budget starved
  // last-mile queries of raw material. Output volume is bounded instead by
  // the per-query extraction cap (maxLeads) and the loop's unique-count
  // stop condition below — over-requesting a page costs nothing.
  //
  // PHASE 7 — malformed provider payloads must never crash the run: the
  // raw SDK value is validated and coerced HERE. A non-array payload, or
  // entries that are not string-shaped objects, counts as a MALFORMED
  // query (feeds the partial outcome) and yields zero results for that
  // query — the remaining queries and their valid results are retained.
  async function searchOnce(query: string): Promise<Array<{ url: string; name: string; snippet: string }>> {
    const raw: unknown = await pacedZaiCall(() => zai.functions.invoke('web_search', { query, num: 20 }));
    if (!Array.isArray(raw)) {
      malformedPayloads++;
      console.warn(
        `[DiscoveryService] malformed web_search payload for "${query}" (expected array, got ${typeof raw}) — query counted as malformed, run continues`
      );
      return [];
    }
    return raw
      .filter(
        (item): item is { url: string; name: string; snippet: string } =>
          !!item && typeof item === 'object' &&
          typeof (item as { url?: unknown }).url === 'string' &&
          typeof (item as { name?: unknown }).name === 'string'
      )
      .map((item) => ({
        url: item.url,
        name: item.name,
        snippet: typeof item.snippet === 'string' ? item.snippet : '',
      }));
  }

  // UNIQUE-IDENTITY TRACKING. The loop's stop condition must count UNIQUE
  // business identities, not raw extractions: cross-query overlap is real
  // (~25% observed live — the same businesses resurface under synonym and
  // locality phrasings). Stopping at raw maxResults landed jobs 20-30%
  // UNDER the requested target even when the provider had more distinct
  // businesses and unexplored queries remained. Keys mirror the sanitize/
  // import dedup identities (website / email / normalized name); leads that
  // share ANY key with an already-collected lead are withheld here — they
  // would be discarded by sanitizeDiscoveredLeads anyway, and skipping them
  // early keeps discoveredLeads.length == unique-so-far, which makes the
  // loop budget, the extraction cap, and the final target all agree.
  const localSeenIdentityKeys = new Set<string>();

  for (let qi = 0; qi < searchQueries.length; qi++) {
    const query = searchQueries[qi];
    // Stop on UNIQUE candidates (discoveredLeads holds only unique-so-far).
    if (discoveredLeads.length >= maxResults) break;

    try {
      // Web search
      queriesRun++;
      const searchResults = await searchOnce(query);

      console.log(`[DiscoveryService] "${query}" → ${searchResults.length} search results`);

      if (searchResults.length === 0) continue;

      // Extract structured lead data from search results using LLM.
      // Cap = remaining UNIQUE budget (slightly generous for the extraction
      // pass: it can legitimately yield several businesses per directory
      // URL, and the identity filter below trims any overlap).
      const remainingBudget = maxResults - discoveredLeads.length;
      let leadsFromResults = await extractLeadsFromSearchResults(
        userId,
        searchResults,
        params,
        Math.min(remainingBudget + 10, maxResults)
      );

      // The extraction LLM is stochastic: for list/directory-style results it
      // sometimes over-excludes and returns []. One relaxed retry keeps
      // recall usable WITHOUT ever inventing data — the relaxed prompt still
      // reports unknown sizes/counts as null and the hard validator remains
      // the final gate.
      if (leadsFromResults.length === 0) {
        leadsFromResults = await extractLeadsFromSearchResults(
          userId,
          searchResults,
          params,
          Math.min(remainingBudget + 10, maxResults),
          true
        );
      }

      // Record which search variation produced each lead (spec §3.3 provenance).
      // Leads extracted from this query keep the query text; never overwrite
      // a provenance tag set by a more specific inner step.
      // Cross-query duplicates (same website / email / normalized name as an
      // already-collected lead) are withheld here — sanitizeDiscoveredLeads
      // would discard them anyway, and withholding keeps the loop's stop
      // condition counting UNIQUE candidates against the requested target.
      const freshLeads = leadsFromResults.filter((l) => {
        const keys = identityKeysOf(l);
        if (keys.length === 0) return true; // no identity fields — let sanitize judge
        const isDuplicate = keys.some((k) => localSeenIdentityKeys.has(k));
        for (const k of keys) localSeenIdentityKeys.add(k);
        return !isDuplicate;
      });
      if (freshLeads.length < leadsFromResults.length) {
        console.log(
          `[DiscoveryService] cross-query dedup: ${leadsFromResults.length - freshLeads.length} duplicate candidate(s) withheld (${freshLeads.length} new unique, total ${discoveredLeads.length + freshLeads.length}/${maxResults})`
        );
      }
      discoveredLeads.push(
        ...freshLeads.map((l) => ({ ...l, discoveredVia: l.discoveredVia ?? query }))
      );
    } catch (searchErr) {
      queriesFailed++;
      console.error(`[DiscoveryService] Search query failed: "${query}"`, searchErr);
      // Continue with next query — partial results are retained (Phase 7).
    }
  }

  return { leads: discoveredLeads, queriesRun, queriesFailed, malformedPayloads };
}

/**
 * Cross-source deduplication for "all" mode — merges results from parallel
 * sources and removes duplicates by website, email or normalized business name.
 * ALSO records cross-source corroboration: when the same business identity is
 * returned by 2+ different sources, the lead is tagged `corroborated: true`
 * (spec §7.2 — corroboration is identity confidence, never field-level proof).
 */
function dedupeDiscoveredLeads(leads: DiscoveredLead[]): DiscoveredLead[] {
  const seen = new Set<string>();
  const unique: DiscoveredLead[] = [];
  /** Key -> set of distinct sources that returned it (for corroboration). */
  const keySources = new Map<string, Set<string>>();

  const normalizeName = (name: string) =>
    name.toLowerCase().replace(/[^a-z0-9]/g, '');
  const normalizeSite = (site?: string) =>
    site ? site.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '') : '';

  const keysFor = (lead: DiscoveredLead): string[] => [
    lead.website ? `site:${normalizeSite(lead.website)}` : '',
    lead.email ? `email:${lead.email.toLowerCase()}` : '',
    `name:${normalizeName(lead.businessName)}`,
  ].filter(Boolean);

  for (const lead of leads) {
    const keys = keysFor(lead);

    // Track which sources contributed to this identity
    for (const k of keys) {
      if (!keySources.has(k)) keySources.set(k, new Set());
      keySources.get(k)!.add(lead.source);
    }

    // A lead is a duplicate if any of its keys was already seen
    if (keys.some((k) => seen.has(k))) continue;
    keys.forEach((k) => seen.add(k));
    unique.push(lead);
  }

  // Corroborated = identity surfaced from 2+ independent sources
  for (const lead of unique) {
    const sources = new Set<string>();
    for (const k of keysFor(lead)) {
      for (const src of keySources.get(k) ?? []) sources.add(src);
    }
    if (sources.size >= 2) {
      lead.corroborated = true;
      // Provenance upgrade: record the independent sources explicitly
      lead.discoveredVia = `corroborated by: ${Array.from(sources).sort().join(' + ')}`;
    }
  }

  return unique;
}

/**
 * Bounded, intent-preserving query expansion (spec §3.3). Adds industry
 * synonyms and standard commercial phrasings — NEVER unrelated industries —
 * so a niche with thin first-query recall still fills the requested result
 * count without drifting from the user's intent. Hard-capped at 10 queries.
 */
const NICHE_SYNONYMS: Record<string, string[]> = {
  dental: ['dentist', 'dental clinic', 'orthodontist'],
  healthcare: ['medical clinic', 'doctor office', 'health center'],
  clinic: ['medical clinic', 'health center'],
  restaurant: ['restaurants', 'dining', 'eatery'],
  cafe: ['coffee shop', 'café'],
  gym: ['fitness center', 'fitness studio'],
  fitness: ['gym', 'personal trainer'],
  salon: ['hair salon', 'beauty salon'],
  spa: ['day spa', 'wellness center'],
  hotel: ['hotels', 'boutique hotel'],
  'real estate': ['real estate agency', 'realtor', 'property agency'],
  legal: ['law firm', 'attorney office'],
  lawyer: ['law firm', 'attorney'],
  accounting: ['accounting firm', 'CPA firm'],
  construction: ['construction company', 'contractor'],
  automotive: ['auto repair shop', 'car dealership'],
  'e-commerce': ['online store', 'ecommerce company'],
  manufacturing: ['manufacturer', 'factory'],
  logistics: ['logistics company', 'freight company'],
  education: ['training institute', 'tutoring center'],
  marketing: ['marketing agency', 'digital marketing agency'],
  software: ['software company', 'SaaS company'],
  it: ['IT services company', 'IT company'],
};

/**
 * Expand a niche into synonymous/commercial variants, preserving intent.
 * Returns at most 3 synonyms, only when known — no generic padding.
 *
 * REVERSE LOOKUP: the map is keyed by the canonical niche ("dental"), but
 * users type the variant ("dentist"). When the requested niche matches one
 * of the map's synonym VALUES, its key and sibling synonyms are returned —
 * otherwise niches like "dentist" or "restaurants" (a value of "restaurant")
 * expand to nothing and the job runs with only the 4 base queries, capping
 * real volume at ~40 raw results (the provider returns 10 per query).
 */
function nicheVariants(niche: string): string[] {
  const key = niche.toLowerCase().trim();
  if (NICHE_SYNONYMS[key]) return NICHE_SYNONYMS[key];
  for (const [canonical, variants] of Object.entries(NICHE_SYNONYMS)) {
    if (variants.includes(key)) {
      // Siblings first (same industry, different phrasing), then the
      // canonical key itself — bounded to 3 like the forward lookup.
      const siblings = variants.filter((v) => v !== key);
      return [...siblings, canonical].slice(0, 3);
    }
  }
  return [];
}

export function buildSearchQueries(params: DiscoveryParams): string[] {
  const { niche, country, city, source } = params;
  // Worldwide-safe location string (spec §5): pieces that exist are joined;
  // when neither is provided the queries run location-free.
  const location = [city, country].filter(Boolean).join(', ');
  const queries: string[] = [];

  switch (source) {
    case 'ai_search': {
      queries.push(`${niche} businesses${location ? ` in ${location}` : ''}`);
      queries.push(`${niche} companies ${location} contact details`.replace(/\s+/g, ' '));
      queries.push(`best ${niche} services${location ? ` in ${location}` : ''} reviews`);
      // Intent-preserving expansion (spec §3.3): synonyms of the SAME
      // industry, not unrelated industries. Each variant reaches provider
      // pages the primary phrasing misses, materially raising recall.
      for (const variant of nicheVariants(niche)) {
        queries.push(`${variant} businesses in ${location}`);
        queries.push(`${variant} ${location} contact details`);
      }
      // Directory/list phrasing surfaces company-list pages that single-
      // result pages miss — still strictly on-niche and on-location.
      queries.push(`${niche} companies directory list ${location}`.replace(/\s+/g, ' '));
      // Additional intent-preserving phrasings (2026-10-19 fan-out probe:
      // each of these surfaces result pages the base phrasings miss —
      // +3..+8 NEW unique URLs per phrasing on a "dentists Mumbai" test).
      // They only RUN when the query budget (scaled to maxResults) exceeds
      // the base set, so small targets keep the exact previous query plan.
      // (Location-conditional so worldwide runs never dangle a preposition.)
      queries.push(`top 10 ${niche}${location ? ` in ${location}` : ''}`.replace(/\s+/g, ' '));
      queries.push(`${niche} specialists${location ? ` in ${location}` : ''}`.replace(/\s+/g, ' '));
      queries.push(`leading ${niche} companies${location ? ` in ${location}` : ''}`.replace(/\s+/g, ' '));
      queries.push(`affordable ${niche}${location ? ` in ${location}` : ''}`.replace(/\s+/g, ' '));
      break;
    }
    case 'google_maps':
      queries.push(`site:maps.google.com ${niche} ${location}`);
      queries.push(`${niche} near ${location} google maps`);
      break;
    case 'justdial':
      queries.push(`site:justdial.com ${niche} ${location}`);
      break;
    case 'indiamart':
      queries.push(`site:indiamart.com ${niche} ${location}`);
      break;
    case 'yelp':
      queries.push(`site:yelp.com ${niche} ${location}`);
      break;
    case 'yellow_pages':
      queries.push(`site:yellowpages.com ${niche} ${location}`);
      break;
    case 'sulekha':
      queries.push(`site:sulekha.com ${niche} ${location}`);
      break;
    case 'linkedin':
      queries.push(`site:linkedin.com/company ${niche} ${location}`);
      break;
    case 'instagram':
      queries.push(`site:instagram.com ${niche} business ${location}`);
      break;
    case 'facebook':
      queries.push(`site:facebook.com ${niche} business ${location}`);
      break;
    default:
      queries.push(`${niche} businesses in ${location}`);
  }

  // NOTE: requirements (e.g. "no website") are intentionally NOT appended to the
  // search queries — doing so pollutes the queries with marketing-agency pages and
  // kills recall. They are passed to the LLM extraction prompt instead, which
  // prioritizes/filters businesses matching the requirements.
  //
  // EXCEPTION — explicit EMPLOYEE-COUNT criteria: when the user requested an
  // employee range/count as a hard constraint, size-targeted queries ARE added
  // — and run FIRST, because they are the ones that surface pages stating
  // company sizes (directories, company lists, LinkedIn-size pages), which is
  // what makes the subsequent hard validation able to VERIFY employee counts
  // instead of rejecting everything as unknown. The provider rate-limits
  // bursts, so the most valuable queries must not be last.
  const c = params.criteria;
  if (c && (c.exactEmployeeCount !== undefined || c.employeeMin !== undefined || c.employeeMax !== undefined)) {
    const reqMin = c.exactEmployeeCount ?? c.employeeMin ?? 0;
    const reqMax = c.exactEmployeeCount ?? c.employeeMax ?? Number.POSITIVE_INFINITY;

    // Standard company-size buckets (the labels directories like LinkedIn/
    // Wellfound/gregslist actually print in their snippets). Quoting them
    // ("51-200 employees") surfaces pages whose snippets name companies
    // WITH sizes — the highest-yield search strategy for size-verified
    // discovery. Only buckets intersecting the requested range are used.
    const BUCKETS: Array<{ label: string; min: number; max: number | null }> = [
      { label: '1-10', min: 1, max: 10 },
      { label: '11-50', min: 11, max: 50 },
      { label: '51-200', min: 51, max: 200 },
      { label: '201-500', min: 201, max: 500 },
      { label: '501-1,000', min: 501, max: 1000 },
      { label: '1,001-5,000', min: 1001, max: 5000 },
      { label: '5,001-10,000', min: 5001, max: 10000 },
      { label: '10,000+', min: 10000, max: null },
    ];
    const overlapping = BUCKETS.filter(
      (b) => b.min <= reqMax && (b.max === null || b.max >= reqMin)
    ).slice(0, 2);

    const sizeDesc =
      c.exactEmployeeCount !== undefined
        ? `exactly ${c.exactEmployeeCount} employees`
        : c.employeeMin !== undefined && c.employeeMax !== undefined
          ? `${c.employeeMin}-${c.employeeMax} employees`
          : c.employeeMin !== undefined
            ? `more than ${c.employeeMin} employees`
            : `fewer than ${c.employeeMax} employees`;

    const sizeQueries: string[] = overlapping.map(
      (b) => `${niche} companies in ${location} "${b.label} employees"`
    );
    sizeQueries.push(`mid-size ${niche} companies ${location} employee count ${sizeDesc}`);
    queries.unshift(...sizeQueries);
  }

  // Provider rate limits make every query cost ~4s of pacing — keep the
  // total bounded so a job cannot run unbounded, while still leaving room
  // for expansion. The most valuable (size-targeted) queries run first.
  // The budget SCALES WITH THE REQUESTED TARGET (searchQueryBudget): the
  // web_search provider has no offset pagination, so query fan-out is the
  // only volume lever — a flat 10-query cap silently limited jobs to
  // ~20-30 unique real leads regardless of the requested target.
  return queries.slice(0, searchQueryBudget(params.maxResults));
}

// ===== LLM EXTRACTION =====

async function extractLeadsFromSearchResults(
  userId: string,
  searchResults: Array<{ url: string; name: string; snippet: string }>,
  params: DiscoveryParams,
  maxLeads: number,
  relaxed = false
): Promise<DiscoveredLead[]> {
  if (searchResults.length === 0) return [];

  const resultsText = searchResults
    .slice(0, 20)
    .map((r, i) => `[${i + 1}] Name: ${r.name}\n    URL: ${r.url}\n    Snippet: ${r.snippet}`)
    .join('\n\n');

  // Hard criteria make the extraction itself strict — but the FINAL gate is
  // the deterministic validator (matchHardCriteria), which the LLM cannot
  // influence. Unknown employee counts must be reported honestly as null.
  const c = params.criteria;
  const hardFilterLines: string[] = [];
  if (c) {
    if (c.exactEmployeeCount !== undefined) {
      hardFilterLines.push(`- Employee count: EXACTLY ${c.exactEmployeeCount} employees (inclusive). A company with any other employee count MUST NOT be included.`);
    } else if (c.employeeMin !== undefined && c.employeeMax !== undefined) {
      hardFilterLines.push(`- Employee count: between ${c.employeeMin} and ${c.employeeMax} (inclusive). A company with fewer than ${c.employeeMin} or more than ${c.employeeMax} employees MUST NOT be included.`);
    } else if (c.employeeMin !== undefined) {
      hardFilterLines.push(`- Employee count: at least ${c.employeeMin}. A company with fewer employees MUST NOT be included.`);
    } else if (c.employeeMax !== undefined) {
      hardFilterLines.push(`- Employee count: at most ${c.employeeMax}. A company with more employees MUST NOT be included.`);
    }
    if (c.excludeTypes.length > 0) {
      hardFilterLines.push(`- Excluded company types (MUST NOT be included under any circumstances): ${c.excludeTypes.join(', ')}.`);
    }
    if (c.website === 'required') {
      hardFilterLines.push('- Website: REQUIRED. Only include businesses that have a real website URL.');
    } else if (c.website === 'absent') {
      hardFilterLines.push('- Website: must be ABSENT. Only include businesses WITHOUT a website.');
    }
  }

  const hardFilterBlock =
    hardFilterLines.length > 0
      ? `HARD FILTERS (a business that CONTRADICTS any of these MUST NOT appear in your output — e.g. evidence shows a clearly larger/smaller company size than the range, or the business IS an excluded type, or it clearly has no website):
${hardFilterLines.join('\n')}
IMPORTANT — do NOT over-exclude: if a business plausibly matches the niche and hard filters but its employee count or website is NOT VISIBLE in the snippets, still INCLUDE it with employeeCount: null / employeeRange: null / website: null. A later verification step looks up missing evidence. NEVER GUESS a value, and NEVER exclude a business merely because its size is unknown — exclude it ONLY when the evidence CONTRADICTS a filter.`
      : '';

  const softSignalBlock =
    c && (c.growthSignals || c.hiringSignals)
      ? `SOFT PREFERENCES (rank higher, never reject): ${[
          c.growthSignals ? 'recent growth / expansion signals' : '',
          c.hiringSignals ? 'hiring or recruiting activity' : '',
        ].filter(Boolean).join(', ')}.`
      : '';

  const strictnessBlock = relaxed
    ? `The previous extraction pass returned nothing. This is a SECOND, more inclusive pass:
- Extract EVERY concrete business/company named in the results that fits the NICHE and is not an obviously excluded type.
- Review/directory platforms (e.g. G2, Capterra) and media sites are NOT businesses of the niche — skip those.
- If a size or website is not visible, include the business with employeeCount: null / employeeRange: null / website: null.
- NEVER invent a value.`
    : `Enforce the HARD FILTERS strictly, but do NOT over-exclude: unknown size/website is NOT a reason to exclude — include with nulls and let the verification step decide.`;

  const prompt = `You are a business lead extraction assistant. Extract structured business lead data from the search results below.

NICHE: ${params.niche}
COUNTRY: ${params.country}
CITY: ${params.city || 'Not specified'}
TARGET SOURCE: ${params.source}
QUALIFYING REQUIREMENTS: ${params.requirements || 'None — accept all matching businesses'}
${hardFilterBlock ? `\n${hardFilterBlock}\n` : ''}${softSignalBlock ? `\n${softSignalBlock}\n` : ''}
${strictnessBlock}

SEARCH RESULTS:
${resultsText}

Extract each business as a JSON object with these fields:
- businessName (required): The business/company name
- ownerName: Owner or key contact person name if mentioned
- website: Business website URL if available
- email: Business email if found
- phone: Phone number if found
- whatsapp: WhatsApp number if different from phone
- linkedin: LinkedIn page URL
- instagram: Instagram page URL  
- facebook: Facebook page URL
- googleMapsListing: Google Maps URL if available
- reviews: Review count or summary if mentioned
- rating: Rating (number) if mentioned
- employeeCount: (number or null) The business's ACTUAL employee count, but ONLY if explicitly stated in the search results (e.g. "85 employees", "headcount: 120"). NEVER estimate or invent this number. If not stated, use null.
- employeeRange: (string or null) If the results only give an employee RANGE (e.g. "51-100", "201-500", "10,000+"), put that exact range string here and set employeeCount to null.
- city: City if different from search
- country: Country if different from search

${hardFilterBlock ? 'Enforce the HARD FILTERS strictly. ' : ''}Prioritize businesses that match the qualifying requirements and soft preferences when present.
Return ONLY a JSON array of objects. No explanation, no markdown.
If no businesses found, return empty array [].
Maximum ${maxLeads} results.`;

  try {
    const content = await executeDiscoveryCompletion(userId, 'lead_discovery_structured_extraction', [
          { role: 'system', content: 'You are a precise data extraction assistant. Return only valid JSON arrays. No markdown, no explanations.' },
          { role: 'user', content: prompt },
      ]);

    // Parse the LLM response - handle potential markdown wrapping
    let cleaned = content.trim();
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
    }

    const parsed = JSON.parse(cleaned);

    if (!Array.isArray(parsed)) return [];

    // Validate and normalize each lead — Phase 7 shared normalization: the
    // SAME canonical transforms (URLs, emails, phones, rating clamps) apply
    // to every provider's output, so downstream dedup/import logic can rely
    // on consistent field shapes. `niche` keeps THIS query's niche — the
    // Phase 8 attribution fix: the lead's niche is the niche whose query
    // actually produced it, never the job-level comma-joined input.
    const normalized = parsed
      .filter((lead: Record<string, unknown>) => lead.businessName && typeof lead.businessName === 'string')
      .slice(0, maxLeads)
      .map((lead: Record<string, unknown>) =>
        normalizeLeadFields({
          businessName: String(lead.businessName).trim(),
          ownerName: lead.ownerName ? String(lead.ownerName).trim() : undefined,
          website: lead.website ? String(lead.website).trim() : undefined,
          email: lead.email ? String(lead.email).trim() : undefined,
          phone: lead.phone ? String(lead.phone).trim() : undefined,
          whatsapp: lead.whatsapp ? String(lead.whatsapp).trim() : undefined,
          linkedin: lead.linkedin ? String(lead.linkedin).trim() : undefined,
          instagram: lead.instagram ? String(lead.instagram).trim() : undefined,
          facebook: lead.facebook ? String(lead.facebook).trim() : undefined,
          googleMapsListing: lead.googleMapsListing ? String(lead.googleMapsListing).trim() : undefined,
          reviews: lead.reviews ? String(lead.reviews).trim() : undefined,
          rating: typeof lead.rating === 'number' ? lead.rating : undefined,
          employeeCount:
            typeof lead.employeeCount === 'number' && Number.isFinite(lead.employeeCount) && lead.employeeCount >= 0
              ? Math.round(lead.employeeCount)
              : null,
          employeeRange:
            typeof lead.employeeRange === 'string' && lead.employeeRange.trim()
              ? lead.employeeRange.trim().slice(0, 40)
              : null,
          city: lead.city ? String(lead.city).trim() : undefined,
          country: lead.country ? String(lead.country).trim() : undefined,
          address: lead.address ? String(lead.address).trim().slice(0, 300) : undefined,
          niche: params.niche,
          source: params.source,
        }) as unknown as DiscoveredLead
      );
    console.log(`[DiscoveryService] LLM extraction: ${normalized.length} candidates (raw ${Array.isArray(parsed) ? parsed.length : 0}, cap ${maxLeads})`);
    if (normalized.length === 0) {
      // Observability: an empty extraction must be distinguishable from an
      // API failure or an unexpected response shape.
      console.log(`[DiscoveryService] extraction empty — raw content (${content.length} chars): ${content.slice(0, 300)}`);
    }
    return normalized;
  } catch (parseErr) {
    console.error('[DiscoveryService] LLM extraction failed:', parseErr);
    return [];
  }
}

// ===== UTILITIES =====
// (URL normalization now lives in src/lib/lead-discovery/normalization.ts —
// shared with the dedup service and every provider path.)
