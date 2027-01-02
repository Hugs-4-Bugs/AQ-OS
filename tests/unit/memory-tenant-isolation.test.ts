import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  orgMemberFindFirst: vi.fn(),
  leadFindFirst: vi.fn(),
  leadCount: vi.fn(),
  leadAnalysisFindUnique: vi.fn(),
  chatFindMany: vi.fn(),
  logAIAudit: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    user: { findUnique: state.userFindUnique },
    orgMember: { findFirst: state.orgMemberFindFirst },
    lead: { findFirst: state.leadFindFirst, count: state.leadCount },
    leadAnalysis: { findUnique: state.leadAnalysisFindUnique },
    aiChatMessage: { findMany: state.chatFindMany },
  },
}));

vi.mock('@/lib/ai/ai-audit', () => ({
  logAIAudit: state.logAIAudit,
}));

vi.mock('@/lib/ai/ai-provider', () => ({
  AI_CONFIG: {
    memoryCacheSize: 100,
    memoryMaxTokens: 200,
    memoryMaxAgeHours: 24,
  },
}));

import { getRelevantMemory, updateMemory } from '@/lib/ai/memory-service';

describe('AI memory tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.userFindUnique.mockResolvedValue({ orgId: 'workspace-a', isActive: true });
    state.orgMemberFindFirst.mockResolvedValue(null);
    state.leadFindFirst.mockResolvedValue({ userId: 'user-a', orgId: 'workspace-a' });
    state.leadCount.mockResolvedValue(7);
    state.leadAnalysisFindUnique.mockResolvedValue({
      replyScore: 80,
      closingStrategy: 'approved synthetic strategy',
    });
    state.chatFindMany.mockResolvedValue([]);
  });

  it('does not read another workspace lead analysis for a suspended member', async () => {
    const result = await getRelevantMemory('user-b', 'lead-a', 'lead');

    expect(result).toBeNull();
    expect(state.leadAnalysisFindUnique).not.toHaveBeenCalled();
  });

  it('allows lead memory only for a currently active member of the same workspace', async () => {
    state.orgMemberFindFirst.mockResolvedValue({ orgId: 'workspace-a' });

    const result = await getRelevantMemory('user-b', 'lead-a', 'lead');

    expect(result?.leadId).toBe('lead-a');
    expect(state.leadAnalysisFindUnique).toHaveBeenCalledWith({ where: { leadId: 'lead-a' } });
  });

  it('rejects memory updates for a lead outside the caller scope', async () => {
    await expect(updateMemory('user-b', 'lead-a', { summary: 'should not persist' }))
      .rejects.toThrow('LEAD_ACCESS_DENIED');
    expect(state.logAIAudit).not.toHaveBeenCalled();
  });

  it('invalidates cached organization memory when active membership is revoked', async () => {
    state.orgMemberFindFirst.mockResolvedValue({ orgId: 'workspace-a' });
    const first = await getRelevantMemory('user-cache', undefined, 'org');
    expect(first?.summary).toContain('7 active leads');

    state.orgMemberFindFirst.mockResolvedValue(null);
    await expect(getRelevantMemory('user-cache', undefined, 'org')).resolves.toBeNull();
  });
});
