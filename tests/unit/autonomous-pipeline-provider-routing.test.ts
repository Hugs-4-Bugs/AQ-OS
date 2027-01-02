import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executeAICompletion: vi.fn(),
  checkCreditSufficiency: vi.fn(),
  deductCredits: vi.fn(),
  sendNotification: vi.fn(),
  startDiscoveryJob: vi.fn(),
  getDiscoveryJobStatus: vi.fn(),
  db: {
    acquisitionCampaign: {
      create: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: mocks.executeAICompletion,
}));
vi.mock('@/lib/db', () => ({ db: mocks.db }));
vi.mock('@/lib/credit-service', () => ({
  checkCreditSufficiency: mocks.checkCreditSufficiency,
  deductCredits: mocks.deductCredits,
}));
vi.mock('@/lib/notification-engine', () => ({
  sendNotification: mocks.sendNotification,
}));
vi.mock('@/lib/lead-discovery-service', () => ({
  startDiscoveryJob: mocks.startDiscoveryJob,
  getDiscoveryJobStatus: mocks.getDiscoveryJobStatus,
}));
vi.mock('@/lib/ai/lead-analysis-engine', () => ({
  analyzeLead: vi.fn(),
}));
vi.mock('@/lib/ai/outreach-generator', () => ({
  generateOutreach: vi.fn(),
}));
vi.mock('@/lib/gmail-delivery-service', () => ({
  sendEmail: vi.fn(),
}));

describe('Autonomous campaign account-provider routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkCreditSufficiency.mockResolvedValue({ sufficient: true, balance: 100 });
    mocks.deductCredits.mockResolvedValue({ success: true, newBalance: 95 });
    mocks.db.acquisitionCampaign.create.mockResolvedValue({ id: 'campaign-1' });
    mocks.db.acquisitionCampaign.update.mockResolvedValue({});
    mocks.sendNotification.mockResolvedValue(undefined);
    mocks.startDiscoveryJob.mockResolvedValue({ jobId: 'discovery-job-1' });
    mocks.getDiscoveryJobStatus.mockResolvedValue(null);
    mocks.executeAICompletion.mockResolvedValue({
      success: true,
      content: JSON.stringify({
        niche: 'dentists',
        country: 'India',
        source: 'ai_search',
        maxLeads: 5,
        tone: 'professional',
        autoSend: false,
      }),
      provider: 'openai',
      model: 'gpt-4o-mini',
      tokensUsed: 25,
      latencyMs: 8,
      retries: 0,
    });
  });

  it('uses the account routing default instead of forcing platform Z-AI', async () => {
    const { startAutonomousCampaign } = await import('@/lib/autonomous-pipeline');

    await startAutonomousCampaign('campaign-user-1', 'Find dentists in India');

    await vi.waitFor(() => {
      expect(mocks.executeAICompletion).toHaveBeenCalledOnce();
    });

    const [request, userId, action] = mocks.executeAICompletion.mock.calls[0];
    expect(userId).toBe('campaign-user-1');
    expect(action).toBe('autonomous_campaign_parse');
    expect(request.config).toEqual({ temperature: 0 });
    expect(request.config).not.toHaveProperty('provider');

    await vi.waitFor(() => {
      expect(mocks.db.acquisitionCampaign.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'campaign-1' },
          data: expect.objectContaining({ status: 'failed', errorMessage: 'Discovery job not found' }),
        }),
      );
    });
  });
});
