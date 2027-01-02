// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: MCP Server (NEW-07 + #244)
// Covers: initialize / tools/list / tools/call shapes, unknown method
// (-32601), invalid params (-32602), invalid request (-32600), the
// auth failure path (401 through the real route), tool result
// bounding, resources/list descriptors, the resources/read strict
// allowlist with tenant scoping, the metrics-catalog and api-key-usage
// resources, _meta usage/request-id visibility, tool failure isError
// regression, prompts/* staying -32601, and malformed JSON (-32700)
// at the route. No real network calls — the route never fetches
// anything; the metrics catalog resource calls the same underlying
// catalog functions as /api/analytics/metrics/catalog (no HTTP fetch).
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
    aiUsageEvent: { findMany: vi.fn(), groupBy: vi.fn() },
    aiCostRecord: { findMany: vi.fn(), groupBy: vi.fn() },
    apiKeyUsage: { count: vi.fn() },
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

import { handleMcpRequest, MCP_MAX_TOOL_TEXT_CHARS, MCP_RECENT_LEADS_LIMIT } from '@/lib/mcp/mcp-server';
import { GET, POST } from '@/app/api/mcp/route';
import { db } from '@/lib/db';
import { verifyApiKey } from '@/lib/api-key-service';
import { METRIC_CATALOG } from '@/lib/analytics/metrics/metric-catalog';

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
  mockDb.apiKeyUsage.count.mockResolvedValue(0);
});

describe('initialize', () => {
  it('returns the protocol version, server info and capabilities (tools + resources)', async () => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'initialize' },
      makeContext()
    );
    expect(res.jsonrpc).toBe('2.0');
    expect(res.id).toBe(1);
    const result = res.result as Record<string, any>;
    expect(result.protocolVersion).toBe('2025-06-18');
    expect(result.serverInfo).toEqual({ name: 'acquisitionos-mcp', version: '1.0.0' });
    expect(result.capabilities).toEqual({ tools: {}, resources: {} });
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

describe('tools/call — failure regression (isError + errorData)', () => {
  it('keeps isError true on a tool execution failure and adds errorData details', async () => {
    mockDb.lead.findFirst.mockRejectedValue(new Error('database unavailable'));
    const res = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'get_lead', arguments: { id: 'lead-1' } },
      },
      makeContext()
    );
    const result = res.result as {
      content: Array<{ text: string }>;
      isError: boolean;
      errorData?: { tool: string; message: string };
    };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Tool execution failed: database unavailable/);
    expect(result.errorData).toEqual({ tool: 'get_lead', message: 'database unavailable' });
  });
});

// ── Resources (NEW-07, #244) ──────────────────────────────────────

describe('resources/list', () => {
  it('returns exactly the four descriptors with the correct URIs and mimeType', async () => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 20, method: 'resources/list' },
      makeContext()
    );
    const resources = (res.result as {
      resources: Array<{ uri: string; name: string; description: string; mimeType: string }>;
    }).resources;
    expect(resources.map((r) => r.uri)).toEqual([
      'aq://pipeline/summary',
      'aq://leads/recent',
      'aq://metrics/catalog',
      'aq://account/api-key-usage',
    ]);
    for (const resource of resources) {
      expect(resource.name.length).toBeGreaterThan(0);
      expect(resource.description.length).toBeGreaterThan(0);
      expect(resource.mimeType).toBe('application/json');
    }
  });

  it('descriptors carry no resource contents (metadata only)', async () => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 21, method: 'resources/list' },
      makeContext()
    );
    expect((res.result as Record<string, unknown>).resources).toHaveLength(4);
    for (const key of ['contents', 'content', 'text']) {
      expect((res.result as Record<string, unknown>)[key]).toBeUndefined();
    }
  });
});

describe('resources/read — allowlist', () => {
  it('rejects an unknown uri with -32602 (strict exact match, no globbing)', async () => {
    for (const uri of [
      'aq://leads/recent/foo',
      'aq://metrics/catalog/extra',
      'aq://pipeline/summary?limit=1',
      'aq://',
      'aq://account/api-key-usage/other',
      'not-a-uri',
    ]) {
      const res = await handleMcpRequest(
        { jsonrpc: '2.0', id: 22, method: 'resources/read', params: { uri } },
        makeContext()
      );
      expect((res as { error: { code: number; message: string } }).error.code).toBe(-32602);
      expect((res as { error: { message: string } }).error.message).toContain(uri);
    }
  });

  it('rejects a missing uri param with -32602', async () => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 23, method: 'resources/read', params: {} },
      makeContext()
    );
    expect((res as { error: { code: number } }).error.code).toBe(-32602);
  });
});

describe('resources/read — aq://pipeline/summary', () => {
  it('reuses the tenant-scoped pipeline summary query and wraps it as a JSON resource', async () => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 24, method: 'resources/read', params: { uri: 'aq://pipeline/summary' } },
      makeContext()
    );
    // Same tenant scope as the list_pipeline_summary tool.
    expect(mockDb.lead.groupBy.mock.calls[0][0].where).toEqual({
      userId: 'user-1',
      isActive: true,
      deletedAt: null,
    });
    const contents = (res.result as {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    }).contents;
    expect(contents).toHaveLength(1);
    expect(contents[0].uri).toBe('aq://pipeline/summary');
    expect(contents[0].mimeType).toBe('application/json');
    expect(JSON.parse(contents[0].text)).toEqual({ stages: [{ stage: 'contacted', leadCount: 3 }] });
  });

  it('scopes to the org when the key is workspace-bound', async () => {
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 25, method: 'resources/read', params: { uri: 'aq://pipeline/summary' } },
      makeContext({ orgId: 'org-1' })
    );
    expect(mockDb.lead.groupBy.mock.calls[0][0].where.orgId).toBe('org-1');
  });
});

describe('resources/read — aq://leads/recent', () => {
  it('returns the 20 most recent leads through the tenant-scoped list query', async () => {
    mockDb.lead.findMany.mockResolvedValue([leadRow()]);
    mockDb.lead.count.mockResolvedValue(1);

    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 26, method: 'resources/read', params: { uri: 'aq://leads/recent' } },
      makeContext()
    );
    const callArgs = mockDb.lead.findMany.mock.calls[0][0];
    expect(callArgs.where).toEqual({ userId: 'user-1', isActive: true, deletedAt: null });
    expect(callArgs.take).toBe(MCP_RECENT_LEADS_LIMIT);
    expect(callArgs.orderBy).toEqual({ createdAt: 'desc' });

    const parsed = JSON.parse(
      (res.result as { contents: Array<{ text: string }> }).contents[0].text
    );
    expect(parsed.leads[0].id).toBe('lead-1');
    expect(parsed.limit).toBe(MCP_RECENT_LEADS_LIMIT);
    expect(parsed.total).toBe(1);
  });

  it('scopes recent leads to the workspace for an org-bound key', async () => {
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 27, method: 'resources/read', params: { uri: 'aq://leads/recent' } },
      makeContext({ orgId: 'org-1' })
    );
    expect(mockDb.lead.findMany.mock.calls[0][0].where.orgId).toBe('org-1');
  });
});

describe('resources/read — aq://metrics/catalog', () => {
  it('returns the metric catalog listing built by the same functions as the catalog route', async () => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 28, method: 'resources/read', params: { uri: 'aq://metrics/catalog' } },
      makeContext()
    );
    // No lead/usage queries — the catalog is definitions only.
    expect(mockDb.lead.findMany).not.toHaveBeenCalled();
    expect(mockDb.apiKeyUsage.count).not.toHaveBeenCalled();

    const parsed = JSON.parse(
      (res.result as { contents: Array<{ text: string }> }).contents[0].text
    );
    expect(parsed.summary.total).toBe(METRIC_CATALOG.length);
    expect(parsed.summary.available).toBe(METRIC_CATALOG.filter((m) => m.available).length);
    expect(parsed.metrics).toHaveLength(METRIC_CATALOG.length);
    for (const metric of parsed.metrics) {
      expect(metric.id).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(metric.formula.length).toBeGreaterThan(10);
      if (metric.available) {
        expect(metric.sources.length).toBeGreaterThan(0);
      }
      expect(metric.dedupKey.length).toBeGreaterThan(5);
      expect(typeof metric.observed).toBe('boolean');
      expect(['count', 'rate', 'currency', 'credits', 'distribution']).toContain(metric.unit);
    }
    const provider = parsed.metrics.find((m: { id: string }) => m.id === 'provider_source_reconciliation');
    expect(provider).toBeDefined();
    expect(provider.observed).toBe(true);
  });
});

describe('resources/read — aq://account/api-key-usage', () => {
  it("returns THIS key's own usage/error counters only (self-visibility)", async () => {
    mockDb.apiKeyUsage.count.mockImplementation(async ({ where }: any) => {
      const hasErrors = where.statusCode?.gte === 400;
      const hasWindow = Boolean(where.createdAt?.gte);
      if (hasErrors && hasWindow) return 2;
      if (hasErrors) return 7;
      if (hasWindow) return 5;
      return 42;
    });

    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 29, method: 'resources/read', params: { uri: 'aq://account/api-key-usage' } },
      makeContext({ apiKeyId: 'key-1' })
    );
    // Every counter query is scoped to the authenticated key only.
    expect(mockDb.apiKeyUsage.count).toHaveBeenCalledTimes(4);
    for (const call of mockDb.apiKeyUsage.count.mock.calls) {
      expect(call[0].where.apiKeyId).toBe('key-1');
    }

    const parsed = JSON.parse(
      (res.result as { contents: Array<{ text: string }> }).contents[0].text
    );
    expect(parsed.apiKeyId).toBe('key-1');
    expect(parsed.usage).toEqual({
      totalCalls: 42,
      totalErrors: 7,
      last24hCalls: 5,
      last24hErrors: 2,
    });
    expect(parsed.note).toMatch(/Self-visibility only/i);
  });

  it('counts errors as usage rows with statusCode >= 400', async () => {
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 30, method: 'resources/read', params: { uri: 'aq://account/api-key-usage' } },
      makeContext({ apiKeyId: 'key-9' })
    );
    const errorCalls = mockDb.apiKeyUsage.count.mock.calls.filter(
      (call: any[]) => call[0].where.statusCode
    );
    expect(errorCalls).toHaveLength(2);
    for (const call of errorCalls) {
      expect(call[0].where.statusCode).toEqual({ gte: 400 });
      expect(call[0].where.apiKeyId).toBe('key-9');
    }
  });
});

describe('resources/read — failure shape', () => {
  it('returns isError with errorData (never a fake empty success) when the query fails', async () => {
    mockDb.lead.groupBy.mockRejectedValue(new Error('db down'));
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 31, method: 'resources/read', params: { uri: 'aq://pipeline/summary' } },
      makeContext()
    );
    const result = res.result as {
      contents: unknown[];
      isError: boolean;
      errorData: { uri: string; message: string };
    };
    expect(result.isError).toBe(true);
    expect(result.contents).toEqual([]);
    expect(result.errorData).toEqual({ uri: 'aq://pipeline/summary', message: 'db down' });
  });
});

// ── _meta visibility (#244) ────────────────────────────────────────

describe('result._meta usage/request visibility', () => {
  it('attaches _meta.requestId and best-effort usage recording info on initialize', async () => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 40, method: 'initialize' },
      makeContext()
    );
    const meta = (res.result as { _meta: { requestId: string; usage: { recorded: boolean; bestEffort: true } } })._meta;
    expect(meta.requestId).toBe('req-1');
    expect(meta.usage.recorded).toBe(true);
    expect(meta.usage.bestEffort).toBe(true);
  });

  it('attaches _meta on tools/call and resources/read success responses', async () => {
    const toolRes = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 41,
        method: 'tools/call',
        params: { name: 'list_pipeline_summary', arguments: {} },
      },
      makeContext({ requestId: 'req-tool' })
    );
    expect((toolRes.result as { _meta: { requestId: string } })._meta.requestId).toBe('req-tool');

    const resourceRes = await handleMcpRequest(
      { jsonrpc: '2.0', id: 42, method: 'resources/read', params: { uri: 'aq://metrics/catalog' } },
      makeContext({ requestId: 'req-resource' })
    );
    expect((resourceRes.result as { _meta: { requestId: string } })._meta.requestId).toBe('req-resource');
    expect((resourceRes.result as { _meta: { usage: { recorded: boolean } } })._meta.usage.recorded).toBe(true);
  });

  it('keeps _meta out of the serialized tool text (metadata rides the result, not the payload)', async () => {
    mockDb.lead.findMany.mockResolvedValue([leadRow()]);
    mockDb.lead.count.mockResolvedValue(1);
    const res = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 43,
        method: 'tools/call',
        params: { name: 'search_leads', arguments: { query: 'cafe' } },
      },
      makeContext()
    );
    const parsed = JSON.parse((res.result as { content: Array<{ text: string }> }).content[0].text);
    expect(parsed._meta).toBeUndefined();
    expect((res.result as { _meta: unknown })._meta).toBeDefined();
  });
});

// ── JSON-RPC error contract ───────────────────────────────────────

describe('JSON-RPC error contract', () => {
  it('prompts/list stays -32601 (deliberately not implemented)', async () => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 44, method: 'prompts/list' },
      makeContext()
    );
    expect((res as { error: { code: number; message: string } }).error.code).toBe(-32601);
    expect((res as { error: { message: string } }).error.message).toMatch(/Method not found: prompts\/list/);
  });

  it('prompts/get stays -32601', async () => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 45, method: 'prompts/get', params: { name: 'x' } },
      makeContext()
    );
    expect((res as { error: { code: number } }).error.code).toBe(-32601);
  });

  it('unknown method → -32601', async () => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 46, method: 'bogus/unimplemented' },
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

  it('POST with a REVOKED key → 401 INVALID_API_KEY (revocation is enforced at the MCP chain, fail-closed)', async () => {
    // The /api/mcp chain shares verifyApiKey with the v1 REST API: a
    // revoked key must be refused BEFORE any JSON-RPC handling — no
    // tenant data, no tools/resources, no _meta usage row.
    mockVerify.mockResolvedValue({
      valid: false,
      error: 'API key has been revoked',
      code: 'revoked',
    });
    const res = await POST(
      new NextRequest('http://localhost/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${VALID_KEY}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
    );
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error.code).toBe('INVALID_API_KEY');
    expect(body.error.message).toContain('revoked');
    expect(mockDb.lead.findMany).not.toHaveBeenCalled();
    // No usage row is recorded for a refused request.
    const { recordApiKeyUsage } = await import('@/lib/api-key-service');
    expect(recordApiKeyUsage).not.toHaveBeenCalled();
  });

  it('POST with malformed JSON body → -32700 parse error', async () => {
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
        body: '{not valid json',
      })
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.jsonrpc).toBe('2.0');
    expect(body.error.code).toBe(-32700);
    expect(body.error.message).toMatch(/Parse error/i);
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
    expect(body.result._meta.requestId).toBeTypeOf('string');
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
