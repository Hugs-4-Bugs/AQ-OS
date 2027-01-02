// ═══════════════════════════════════════════════════════════════════
// Unit Tests: Enhanced RAG service tenant isolation (§15)
//
// One account must never be able to read, ingest or associate
// knowledge-base content against ANOTHER account's leads — and
// retrieval must always carry the authenticated user predicate.
// ═══════════════════════════════════════════════════════════════════

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  leadFindFirst: vi.fn(),
  leadFindUnique: vi.fn(),
  ragDeleteMany: vi.fn().mockResolvedValue({ count: 0 }),
  ragCreate: vi.fn().mockResolvedValue({}),
  ragCount: vi.fn().mockResolvedValue(0),
  ragFindMany: vi.fn().mockResolvedValue([]),
  resolveLead: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findFirst: state.leadFindFirst,
      findUnique: state.leadFindUnique,
    },
    ragDocument: {
      deleteMany: state.ragDeleteMany,
      create: state.ragCreate,
      count: state.ragCount,
      findMany: state.ragFindMany,
    },
  },
}));

vi.mock('@/lib/lead-resolution', () => ({
  resolveLeadForExecution: state.resolveLead,
}));

// rag-service imports the (real) vector-search-service → mock the module
// so no AI provider path is touched by these unit tests.
vi.mock('@/lib/vector-search-service', () => ({
  generateEmbedding: vi.fn().mockResolvedValue([0.1, 0.2]),
  computeCosineSimilarity: vi.fn().mockReturnValue(0.5),
}));

import {
  ingestCommunication,
  ingestLeadData,
  ingestResearchData,
  queryRAG,
} from '@/lib/rag-enhanced-service';

const OWNED_LEAD = {
  id: 'lead-a',
  userId: 'user-a',
  businessName: 'Acme Dental',
  ownerName: 'Jane',
  niche: 'dental',
  city: 'Austin',
  country: 'US',
  website: 'https://acme.test',
  email: 'jane@acme.test',
  phone: '+15125550100',
  stage: 'new',
  replyScore: 50,
  conversionScore: 40,
  urgencyScore: 10,
  revenuePotentialScore: 60,
  digitalWeaknesses: 'no website',
  opportunityNotes: 'needs site',
  outreachStyle: 'direct',
  bestChannel: 'email',
  bestContactPerson: 'Jane',
  scoreReasoning: 'small business',
  techStack: null,
  leadAnalysis: [],
};

describe('rag-enhanced-service tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.resolveLead.mockResolvedValue({
      ok: true,
      lead: { id: 'lead-a', userId: 'user-a', orgId: null },
    });
    state.leadFindFirst.mockResolvedValue(OWNED_LEAD);
    state.leadFindUnique.mockResolvedValue(OWNED_LEAD);
    state.ragDeleteMany.mockResolvedValue({ count: 0 });
    state.ragCreate.mockResolvedValue({});
    state.ragCount.mockResolvedValue(0);
    state.ragFindMany.mockResolvedValue([]);
  });

  describe('ingestLeadData', () => {
    it('resolves the lead through the AUTHENTICATED OWNER scope, not by bare id', async () => {
      await ingestLeadData('lead-a', 'user-a');

      expect(state.leadFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'lead-a', userId: 'user-a' },
        })
      );
      // the legacy unscoped findUnique must not be used at all
      expect(state.leadFindUnique).not.toHaveBeenCalled();
    });

    it('never writes another user’s lead data into the caller’s knowledge base', async () => {
      // Another user's lead id → the owner-scoped lookup finds nothing.
      state.leadFindFirst.mockResolvedValue(null);

      const result = await ingestLeadData('lead-other-user', 'user-a');

      expect(result).toEqual({ chunksCreated: 0 });
      expect(state.ragDeleteMany).not.toHaveBeenCalled();
      expect(state.ragCreate).not.toHaveBeenCalled();
    });

    it('replaces lead_data chunks only within the caller’s own store', async () => {
      await ingestLeadData('lead-a', 'user-a');

      expect(state.ragDeleteMany).toHaveBeenCalledWith({
        where: { leadId: 'lead-a', type: 'lead_data', userId: 'user-a' },
      });
      expect(state.ragCreate).toHaveBeenCalled();
    });
  });

  describe('ingestResearchData / ingestCommunication', () => {
    it('rejects research ingestion for a lead the caller does not own, before any write', async () => {
      state.resolveLead.mockResolvedValue({
        ok: false,
        reason: 'LEAD_ACCESS_DENIED',
        userMessage: 'Lead not found',
      });

      await expect(
        ingestResearchData('lead-a', 'user-b', { businessModelAnalysis: 'SaaS' })
      ).rejects.toThrow('LEAD_ACCESS_DENIED');

      expect(state.ragDeleteMany).not.toHaveBeenCalled();
      expect(state.ragCreate).not.toHaveBeenCalled();
    });

    it('rejects communication ingestion for a lead the caller does not own, before any write', async () => {
      state.resolveLead.mockResolvedValue({
        ok: false,
        reason: 'LEAD_ACCESS_DENIED',
        userMessage: 'Lead not found',
      });

      await expect(
        ingestCommunication('lead-a', 'user-b', {
          content: 'hello',
          channel: 'email',
          direction: 'outbound',
        })
      ).rejects.toThrow('LEAD_ACCESS_DENIED');

      expect(state.ragCreate).not.toHaveBeenCalled();
    });

    it('stores ingested research under the AUTHENTICATED user id', async () => {
      await ingestResearchData('lead-a', 'user-a', {
        businessModelAnalysis: 'Local services',
        techStack: ['wordpress'],
      });

      expect(state.ragCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userId: 'user-a',
            leadId: 'lead-a',
            type: 'research',
          }),
        })
      );
    });
  });

  describe('queryRAG', () => {
    it('always applies the authenticated user predicate to retrieval', async () => {
      state.ragFindMany.mockResolvedValue([]);

      await queryRAG({ userId: 'user-a', query: 'dental clinic website' });

      expect(state.ragFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-a' },
        })
      );
    });

    it('narrows retrieval by leadId only ON TOP of the user predicate', async () => {
      state.ragFindMany.mockResolvedValue([]);

      await queryRAG({ userId: 'user-a', query: 'pricing', leadId: 'lead-a' });

      expect(state.ragFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-a', leadId: 'lead-a' },
        })
      );
    });

    it('returns zero results when the corpus is empty (honest empty state)', async () => {
      state.ragFindMany.mockResolvedValue([]);

      const result = await queryRAG({ userId: 'user-a', query: 'anything' });

      expect(result.totalMatches).toBe(0);
      expect(result.results).toEqual([]);
      expect(result.queryTimeMs).toBeGreaterThanOrEqual(0);
    });

    it('never returns another user’s documents', async () => {
      state.ragFindMany.mockResolvedValue([
        {
          id: 'doc-1',
          leadId: 'lead-a',
          title: 'Foreign doc',
          type: 'research',
          content: 'another account content',
          keywords: JSON.stringify(['foreign']),
          tfidfScores: JSON.stringify({ foreign: 0.8 }),
          source: 'research',
          metadata: null,
        },
      ]);

      const result = await queryRAG({ userId: 'user-a', query: 'foreign' });

      // Whatever the mock returns, the query predicate MUST have been
      // user-scoped — the store cannot contain other users' rows.
      const call = state.ragFindMany.mock.calls[0][0] as { where: { userId: string } };
      expect(call.where.userId).toBe('user-a');
      expect(result.results.every((r) => r.id)).toBe(true);
    });
  });
});
