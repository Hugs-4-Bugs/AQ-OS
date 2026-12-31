// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Discovery source-tracking coverage-gap tests
// NEW-01 / EXP-01.4 (issue #219)
//
// Issue #219 requires the Discover stage to track WHERE every persisted
// lead came from. tests/unit/discovery-volume-persistence.test.ts pins
// `lead.source`, but the deeper provenance fields persisted by
// processDiscoveryJob had no assertions:
//
//   • discoveredVia — the targeting combo whose public search query
//     surfaced the lead (the human-readable source link);
//   • discoveryJobId — the run that produced the lead (audit trail);
//   • verificationStatus — honest import-time label: single-source
//     discoveries are `unverified` (discovered is NOT verified);
//   • stage `discovered` + userId ownership on every row.
//
// (sourceUrl is populated by the directory adapters, not the ai_search
// path — the adapter boundary is covered by tests/unit/export-safety.test.ts.)
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';

// Pacing must not slow unit tests — the service reads this at module load.
beforeAll(() => {
  process.env.DISCOVERY_ZAI_MIN_INTERVAL_MS = '0';
});

const state = vi.hoisted(() => ({
  createdLeads: [] as Array<Record<string, unknown>>,
  jobUpdates: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/db', () => ({
  db: {
    discoveryJob: {
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.jobUpdates.push(data);
        return { id: 'job-1', ...data };
      }),
    },
    user: {
      findUnique: vi.fn(async () => ({ id: 'user-1', orgId: null })),
    },
    lead: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.createdLeads.push(data);
        return { id: `lead-${state.createdLeads.length}`, ...data };
      }),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []), // empty dedup index → no duplicates
      update: vi.fn(async () => ({})),
    },
  },
}));

vi.mock('@/lib/credit-service', () => ({
  deductCredits: vi.fn(async () => ({ success: true })),
  refundCredits: vi.fn(async () => ({ success: true })),
  CREDIT_COSTS: { lead_discovery: 1 },
}));

vi.mock('@/lib/lead-audit', () => ({ logAuditEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/lead-dedup-service', () => ({
  checkDuplicate: vi.fn(async () => ({ isDuplicate: false, duplicateOf: null })),
  buildDedupIndex: vi.fn(async () => []),
  findDuplicateMatch: vi.fn(() => ({ isDuplicate: false, duplicateOf: null })),
  addIndexEntry: vi.fn(),
}));
vi.mock('@/lib/notification-service', () => ({
  createNotificationOnce: vi.fn(async () => {}),
}));
vi.mock('@/lib/lead-discovery/source-adapters', () => ({
  runSourceAdapter: vi.fn(async () => ({
    leads: [],
    error: { kind: 'not_configured' as const, message: 'mocked: not configured' },
  })),
}));

const zaiState = vi.hoisted(() => ({
  searchCalls: [] as Array<{ query: string }>,
}));

vi.mock('z-ai-web-dev-sdk', () => ({
  default: {
    create: async () => ({
      functions: {
        invoke: async (_fn: string, args: { query: string; num: number }) => {
          zaiState.searchCalls.push({ query: args.query });
          return Array.from({ length: 10 }, (_, i) => ({
            url: `https://result-${zaiState.searchCalls.length}-${i}.example.com`,
            name: `Result ${zaiState.searchCalls.length}-${i}`,
            snippet: 'snippet text',
          }));
        },
      },
    }),
  },
}));

const mockExecuteAICompletion = vi.hoisted(() => vi.fn());

vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: mockExecuteAICompletion,
}));

let service: typeof import('@/lib/lead-discovery-service');

beforeAll(async () => {
  service = await import('@/lib/lead-discovery-service');
});

beforeEach(() => {
  vi.clearAllMocks();
  mockExecuteAICompletion.mockReset();
  mockExecuteAICompletion.mockImplementation(async () => ({
    success: true,
    content: JSON.stringify([
      { businessName: 'Alpha Dental Clinic', city: 'Mumbai', country: 'India' },
      { businessName: 'Beta Smile Studio', city: 'Mumbai', country: 'India' },
    ]),
    provider: 'z-ai',
    model: 'test-model',
    tokensUsed: 10,
    latencyMs: 1,
    retries: 0,
  }));
  state.createdLeads.length = 0;
  state.jobUpdates.length = 0;
  zaiState.searchCalls.length = 0;
});

describe('processDiscoveryJob — provenance fields on every persisted lead (#219)', () => {
  it('stamps source, discoveredVia (query provenance), jobId and honest verification status', async () => {
    await service.processDiscoveryJob('job-1', 'user-1', {
      niche: 'dentist',
      country: 'India',
      city: 'Mumbai',
      source: 'ai_search',
      maxResults: 10,
      criteria: {
        website: 'any' as const,
        excludeTypes: [] as never[],
        growthSignals: false,
        hiringSignals: false,
      },
    });

    expect(state.createdLeads.length).toBeGreaterThanOrEqual(2);
    for (const lead of state.createdLeads) {
      expect(lead.userId).toBe('user-1');          // ownership
      expect(lead.stage).toBe('discovered');        // stage 1 entry point
      expect(lead.source).toBe('ai_search');        // public source
      expect(lead.discoveryJobId).toBe('job-1');    // run audit trail
      // Honest verification: single-source discovery is NOT "verified".
      expect(lead.verificationStatus).toBe('unverified');
      // The targeting combo label (the human-readable source link).
      expect(String(lead.discoveredVia)).toContain('dentist');
      expect(String(lead.discoveredVia)).toContain('Mumbai');
    }
    // The combo label matches the actual query provenance recorded.
    expect(zaiState.searchCalls.length).toBeGreaterThan(0);
    expect(zaiState.searchCalls[0].query).toContain('Mumbai');
  });

  it('ai_search candidates carry no fabricated sourceUrl (adapter-only field)', async () => {
    await service.processDiscoveryJob('job-1', 'user-1', {
      niche: 'dentist',
      country: 'India',
      city: 'Mumbai',
      source: 'ai_search',
      maxResults: 10,
      criteria: {
        website: 'any' as const,
        excludeTypes: [] as never[],
        growthSignals: false,
        hiringSignals: false,
      },
    });
    for (const lead of state.createdLeads) {
      expect(lead.sourceUrl ?? null).toBeNull(); // never invented for ai_search
    }
  });
});
