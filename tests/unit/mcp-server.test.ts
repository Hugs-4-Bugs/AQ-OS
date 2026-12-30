// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: MCP Server (NEW-07)
// Covers: initialize / tools/list / tools/call shapes, unknown method
// (-32601), invalid params (-32602), invalid request (-32600), the
// auth failure path (401 through the real route), and tool result
// bounding. No real network calls — the route never fetches anything.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findMany: vi.fn(),
      count: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      groupBy: vi.fn().mockResolvedValue([]),
    },
    leadActivity: { findMany: vi.fn(), count: vi.fn() },
    deal: { findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
    meeting: { findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
    user: { findUnique: vi.fn() },
    organization: { findUnique: vi.fn() },
  },
}));

vi.mock('@/lib/api-key-service', () => ({
  verifyApiKey: vi.fn(),
  recordApiKeyUsage: vi.fn().mockResolvedValue(undefined),
  isValidKeyFormat: vi.fn(
    (key: string) =>
      (key.startsWith('aq_live_') || key.startsWith('aq_test_')) && key.length > 20
  ),
  checkApiKeyLeadLimit: vi.fn().mockResolvedValue({ allowed: true, limit: 500, used: 0, remaining: 500 }),
}));

import { handleMcpRequest, MCP_MAX_TOOL_TEXT_CHARS } from '@/lib/mcp/mcp-server';
import { GET, POST } from '@/app/api/mcp/route';
import { db } from '@/lib/db';
import { verifyApiKey } from '@/lib/api-key-service';

const mockDb = db as any;
const mockVerify = verifyApiKey as ReturnType<typeof vi.fn>;

const VALID_KEY = 'aq_live_0123456789abcdef0123456789abcdef';

function makeContext(overrides: Record<string, unknown> = {}) {
  return {
    apiKeyId: 'key-1',
    userId: 'user-1',
    orgId: null,
    environment: 'live',
    scopes: ['leads.read'],
    rateLimitPerHour: 1000,
    requestId: 'req-1',
    ...overrides,
  } as any;
}

const leadRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'lead-1',
  businessName: 'Cafe One',
  ownerName: null,
  website: null,
  email: 'a@b.co',
  phone: null,
  city: 'Lisbon',
  country: 'Portugal',
  niche: 'cafes',
  stage: 'contacted',
  tags: '[]',
  rating: 4,
  source: 'api_v1',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.lead.findMany.mockResolvedValue([]);
  mockDb.lead.count.mockResolvedValue(0);
  mockDb.lead.findFirst.mockResolvedValue(null);
  mockDb.lead.groupBy.mockResolvedValue([{ stage: 'contacted', _count: { _all: 3 } }]);
});

describe('initialize', () => {
  it('returns the protocol version, server info and capabilities', async () => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'initialize' },
      makeContext()
    );
    expect(res.jsonrpc).toBe('2.0');
    expect(res.id).toBe(1);
    expect(res.result).toEqual({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'acquisitionos-mcp', version: '1.0.0' },
      capabilities: { tools: {} },
    });
  });
});

describe('tools/list', () => {
  it('lists exactly the 3 read-only tools with scope documentation', async () => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      makeContext()
    );
    const tools = (res.result as { tools: Array<{ name: string; description: string; inputSchema: unknown }> }).tools;
    expect(tools.map((t) => t.name)).toEqual(['search_leads', 'get_lead', 'list_pipeline_summary']);
    for (const tool of tools) {
      expect(tool.description).toMatch(/leads\.read/);
      expect(tool.inputSchema).toBeDefined();
    }
  });
});

describe('tools/call — search_leads', () => {
  it('returns bounded text content with tenant-scoped results', async () => {
    mockDb.lead.findMany.mockResolvedValue([leadRow()]);
    mockDb.lead.count.mockResolvedValue(1);

    const res = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'search_leads', arguments: { query: 'cafe', limit: 5 } },
      },
      makeContext()
    );
    // Tenant scoping flows through the shared v1 query layer.
    const where = mockDb.lead.findMany.mock.calls[0][0].where;
    expect(where.userId).toBe('user-1');
    expect(where.businessName).toEqual({ contains: 'cafe' });
    expect(mockDb.lead.findMany.mock.calls[0][0].take).toBe(5);

    const content = (res.result as { content: Array<{ type: string; text: string }> }).content;
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe('text');
    const parsed = JSON.parse(content[0].text);
    expect(parsed.leads[0].businessName).toBe('Cafe One');
    expect(parsed.total).toBe(1);
  });

  it('bounds the limit argument to 100', async () => {
    await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'search_leads', arguments: { query: 'x', limit: 99999 } },
      },
      makeContext()
    );
    expect(mockDb.lead.findMany.mock.calls[0][0].take).toBe(100);
  });

  it('rejects a missing query with -32602', async () => {
    const res = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'search_leads', arguments: {} },
      },
      makeContext()
    );
    expect((res as { error: { code: number } }).error.code).toBe(-32602);
  });

  it('bounds oversized tool output with an honest isError message', async () => {
    mockDb.lead.findMany.mockResolvedValue([
      leadRow({ businessName: 'x'.repeat(MCP_MAX_TOOL_TEXT_CHARS) }),
    ]);
    mockDb.lead.count.mockResolvedValue(1);

    const res = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'search_leads', arguments: { query: 'x' } },
      },
      makeContext()
    );
    const result = res.result as { content: Array<{ text: string }>; isError: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/exceeds \d+ characters/);
  });
});

describe('tools/call — get_lead', () => {
  it('returns the serialized lead for a visible id', async () => {
    mockDb.lead.findFirst.mockResolvedValue(leadRow());
    const res = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'get_lead', arguments: { id: 'lead-1' } },
      },
      makeContext()
    );
    expect(mockDb.lead.findFirst.mock.calls[0][0].where).toEqual({
      id: 'lead-1',
      userId: 'user-1',
      isActive: true,
      deletedAt: null,
    });
    const parsed = JSON.parse((res.result as { content: Array<{ text: string }> }).content[0].text);
    expect(parsed.id).toBe('lead-1');
    expect((res.result as { isError?: boolean }).isError).toBeUndefined();
  });

  it('reports an honest isError for a lead outside the tenant', async () => {
    mockDb.lead.findFirst.mockResolvedValue(null);
    const res = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'get_lead', arguments: { id: 'lead-foreign' } },
      },
      makeContext()
    );
    const result = res.result as { content: Array<{ text: string }>; isError: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not found');
  });

  it('rejects a missing id with -32602', async () => {
    const res = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'get_lead', arguments: {} },
      },
      makeContext()
    );
    expect((res as { error: { code: number } }).error.code).toBe(-32602);
  });
});

describe('tools/call — list_pipeline_summary', () => {
  it('aggregates per-stage counts tenant-scoped', async () => {
    const res = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'list_pipeline_summary', arguments: {} },
      },
      makeContext()
    );
    expect(mockDb.lead.groupBy.mock.calls[0][0].where).toEqual({
      userId: 'user-1',
      isActive: true,
      deletedAt: null,
    });
    const parsed = JSON.parse((res.result as { content: Array<{ text: string }> }).content[0].text);
    expect(parsed.stages).toEqual([{ stage: 'contacted', leadCount: 3 }]);
  });
});

describe('JSON-RPC error contract', () => {
  it('unknown method → -32601', async () => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 10, method: 'resources/list' },
      makeContext()
    );
    expect((res as { error: { code: number; message: string } }).error.code).toBe(-32601);
  });

  it('unknown tool name → -32602', async () => {
    const res = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'delete_everything', arguments: {} },
      },
      makeContext()
    );
    expect((res as { error: { code: number } }).error.code).toBe(-32602);
  });

  it('invalid request (no method) → -32600', async () => {
    const res = await handleMcpRequest({ jsonrpc: '2.0', id: 12 }, makeContext());
    expect((res as { error: { code: number } }).error.code).toBe(-32600);
  });

  it('non-object body → -32600', async () => {
    const res = await handleMcpRequest('mcp', makeContext());
    expect((res as { error: { code: number } }).error.code).toBe(-32600);
  });
});

describe('/api/mcp route', () => {
  it('GET → 405 POST JSON-RPC only', async () => {
    const res = await GET();
    expect(res.status).toBe(405);
    expect(await res.json()).toEqual({ error: 'POST JSON-RPC only' });
  });

  it('POST without credentials → 401 AUTHENTICATION_REQUIRED (auth failure path)', async () => {
    const res = await POST(
      new NextRequest('http://localhost/api/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      })
    );
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error.code).toBe('AUTHENTICATION_REQUIRED');
    expect(typeof body.error.requestId).toBe('string');
  });

  it('POST with a malformed key → 401 AUTHENTICATION_REQUIRED', async () => {
    const res = await POST(
      new NextRequest('http://localhost/api/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: 'Bearer garbage' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      })
    );
    expect(res.status).toBe(401);
  });

  it('POST with a valid key (scope leads.read) runs initialize end-to-end', async () => {
    mockVerify.mockResolvedValue({
      valid: true,
      apiKey: {
        id: 'key-1',
        userId: 'user-1',
        orgId: null,
        environment: 'live',
        scopes: ['leads.read'],
        status: 'active',
        rateLimitPerHour: 1000,
      },
    });
    const res = await POST(
      new NextRequest('http://localhost/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${VALID_KEY}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'abc', method: 'initialize' }),
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.jsonrpc).toBe('2.0');
    expect(body.id).toBe('abc');
    expect(body.result.serverInfo.name).toBe('acquisitionos-mcp');
    expect(res.headers.get('X-Request-Id')).toBeTypeOf('string');
  });

  it('POST with a key lacking leads.read → 403 INSUFFICIENT_SCOPE (MCP is read-only)', async () => {
    mockVerify.mockResolvedValue({
      valid: false,
      error: 'Insufficient scope: leads.read',
      code: 'scope_denied',
    });
    const res = await POST(
      new NextRequest('http://localhost/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${VALID_KEY}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      })
    );
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error.code).toBe('INSUFFICIENT_SCOPE');
  });
});
