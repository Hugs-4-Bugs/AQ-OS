import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  fileContextCreate: vi.fn(),
  fileContextFindMany: vi.fn(),
  fileContextUpdateMany: vi.fn(),
  resolveLead: vi.fn(),
  chunkAndIndex: vi.fn(),
  generateEmbedding: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    fileContext: {
      create: state.fileContextCreate,
      findMany: state.fileContextFindMany,
      updateMany: state.fileContextUpdateMany,
    },
  },
}));

vi.mock('@/lib/lead-resolution', () => ({
  resolveLeadForExecution: state.resolveLead,
}));

vi.mock('@/lib/rag-service', () => ({
  chunkAndIndex: state.chunkAndIndex,
}));

vi.mock('@/lib/vector-search-service', () => ({
  generateEmbedding: state.generateEmbedding,
}));

import {
  associateFileWithContext,
  getFileContext,
  ingestFile,
} from '@/lib/file-context-service';

describe('file context service tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.resolveLead.mockResolvedValue({
      ok: true,
      lead: { id: 'lead-a', userId: 'user-a', orgId: null },
    });
    state.chunkAndIndex.mockResolvedValue({
      chunks: [{ id: 'chunk-a', documentId: 'file-a', content: 'private content', startIndex: 0, endIndex: 15 }],
      documentEmbedding: [0.2, 0.8],
    });
    state.fileContextCreate.mockResolvedValue({ id: 'file-context-a' });
    state.fileContextFindMany.mockResolvedValue([]);
    state.fileContextUpdateMany.mockResolvedValue({ count: 1 });
  });

  it('does not ingest a file against a lead owned by another user', async () => {
    state.resolveLead.mockResolvedValue({
      ok: false,
      reason: 'LEAD_ACCESS_DENIED',
      userMessage: 'Lead not found',
    });

    const result = await ingestFile({
      userId: 'user-b',
      fileName: 'notes.txt',
      fileContent: 'private content',
      leadId: 'lead-a',
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('LEAD_ACCESS_DENIED');
    expect(state.chunkAndIndex).not.toHaveBeenCalled();
    expect(state.fileContextCreate).not.toHaveBeenCalled();
  });

  it('does not return file context for a lead the caller does not own', async () => {
    state.resolveLead.mockResolvedValue({
      ok: false,
      reason: 'LEAD_ACCESS_DENIED',
      userMessage: 'Lead not found',
    });

    await expect(getFileContext('lead-a', 'user-b')).resolves.toEqual([]);

    expect(state.fileContextFindMany).not.toHaveBeenCalled();
  });

  it('does not associate another user file with the caller-owned lead', async () => {
    state.resolveLead.mockResolvedValue({
      ok: false,
      reason: 'LEAD_ACCESS_DENIED',
      userMessage: 'Lead not found',
    });

    await expect(associateFileWithContext('file-context-a', 'lead-a', 'user-b')).resolves.toBe(false);

    expect(state.fileContextUpdateMany).not.toHaveBeenCalled();
  });

  it('scopes the association update by both file owner and lead owner', async () => {
    state.fileContextUpdateMany.mockResolvedValue({ count: 0 });

    await expect(associateFileWithContext('file-context-a', 'lead-a', 'user-a')).resolves.toBe(false);

    expect(state.resolveLead).toHaveBeenCalledWith('user-a', 'lead-a');
    expect(state.fileContextUpdateMany).toHaveBeenCalledWith({
      where: { id: 'file-context-a', userId: 'user-a' },
      data: { leadId: 'lead-a' },
    });
  });
});
