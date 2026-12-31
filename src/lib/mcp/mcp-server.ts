// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — MCP (Model Context Protocol) Server (NEW-07)
//
// JSON-RPC 2.0 over HTTP POST, mounted at /api/mcp. Authenticated with
// the SAME withApiKey middleware as the v1 REST API (scope leads.read —
// MCP is strictly read-only). Every tool and resource reuses the
// tenant-scoped v1 lead-queries (or equally scoped read-only queries),
// so an MCP client can never see data the underlying API key could
// not read directly.
//
// Methods:
//   initialize      → protocol/server info
//   tools/list      → the 3 read-only tools with scope documentation
//   tools/call      → execute a tool with bounded output
//   resources/list  → the 4 read-only resource DESCRIPTORS (no contents)
//   resources/read  → read one allowlisted resource (tenant-scoped,
//                     exact-URI allowlist — no globbing)
//   prompts/*       → -32601 Method not found (deliberately not implemented)
//
// Visibility: every SUCCESS response carries
//   result._meta = { requestId, usage: { recorded, bestEffort } }
// — the HTTP request id (X-Request-Id) that correlates with the
// ApiKeyUsage row, and an honest statement that usage recording is
// best-effort (recordApiKeyUsage failures never fail the request;
// the JSON-RPC layer cannot observe the write outcome). Tool and
// resource failures keep the isError flag and add errorData details.
//
// JSON-RPC error contract: { jsonrpc: '2.0', id, error: { code, message } }
//   -32600 invalid request · -32601 method not found · -32602 invalid params
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import {
  v1ListLeads,
  v1GetLead,
  v1GetPipelineSummary,
  type V1LeadOrderByField,
} from '@/lib/api-v1/lead-queries';
import type { ApiKeyContext } from '@/lib/api-v1/middleware';
import { getMetricsCatalogSummary } from '@/lib/analytics/metrics/metrics-computation';
import { METRIC_CATALOG } from '@/lib/analytics/metrics/metric-catalog';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const MCP_SERVER_INFO = { name: 'acquisitionos-mcp', version: '1.0.0' } as const;

/** Hard cap on any single tool result text (bounded output guarantee). */
export const MCP_MAX_TOOL_TEXT_CHARS = 20_000;

/** Bounded page size for the recent-leads resource. */
export const MCP_RECENT_LEADS_LIMIT = 20;

export interface JsonRpcError {
  code: number;
  message: string;
}

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: Record<string, unknown>; error?: undefined }
  | { jsonrpc: '2.0'; id: string | number | null; error: JsonRpcError; result?: undefined };

/** Response metadata (MCP _meta convention): request correlation +
 *  honest visibility that usage recording is best-effort. */
export interface McpResultMeta {
  /** HTTP request id (X-Request-Id) — correlates with the ApiKeyUsage row. */
  requestId: string;
  usage: {
    /** true when this request's usage is recorded at the HTTP layer
     *  (withApiKey → recordApiKeyUsage writes one ApiKeyUsage row). */
    recorded: boolean;
    /** recording is best-effort: a recording failure never fails the
     *  request, and the JSON-RPC layer cannot observe the write
     *  outcome — `recorded` describes the mechanism, not a confirmed row. */
    bestEffort: true;
  };
}

/** JSON-RPC ids must be strings, numbers or null — anything else reads as null. */
function normalizeId(id: unknown): string | number | null {
  if (typeof id === 'string' || typeof id === 'number') return id;
  return null;
}

/** Honest best-effort usage-recording metadata; omitted only when the
 *  context carries no request id (a context without a request id
 *  cannot be correlated with a usage row). */
function responseMeta(context: ApiKeyContext | undefined): McpResultMeta | undefined {
  if (!context || typeof context.requestId !== 'string' || context.requestId.length === 0) {
    return undefined;
  }
  return {
    requestId: context.requestId,
    usage: { recorded: true, bestEffort: true },
  };
}

function rpcResult(
  id: unknown,
  result: Record<string, unknown>,
  context?: ApiKeyContext
): JsonRpcResponse {
  const meta = responseMeta(context);
  return {
    jsonrpc: '2.0',
    id: normalizeId(id),
    result: meta ? { ...result, _meta: meta } : result,
  };
}

function rpcError(id: unknown, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id: normalizeId(id), error: { code, message } };
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOLS: ToolDefinition[] = [
  {
    name: 'search_leads',
    description:
      'Search the workspace leads visible to the authenticated API key (scope: leads.read). ' +
      'Matches business names containing the query text; optionally filters by exact stage. ' +
      'Returns at most `limit` leads (default 20, max 100) with bounded output.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Business-name substring to search for.' },
        stage: { type: 'string', description: 'Optional exact stage filter (e.g. "contacted").' },
        limit: { type: 'integer', description: 'Max leads to return (1-100, default 20).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_lead',
    description:
      'Fetch a single lead by id (scope: leads.read). Only leads visible to the ' +
      'authenticated API key can be returned; anything else is an honest not-found.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Lead id.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'list_pipeline_summary',
    description:
      'Aggregate lead counts per pipeline stage for the API key\'s workspace (scope: leads.read). ' +
      'Returns one row per stage with the lead count — bounded, no lead details.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: 'Max leads per stage to count (1-1000, default 100). Counts are capped at this value.',
        },
      },
      required: [],
    },
  },
];

// ── Resources (NEW-07, #244) — read-only, tenant-scoped ─────────────

export const MCP_RESOURCE_URIS = {
  pipelineSummary: 'aq://pipeline/summary',
  recentLeads: 'aq://leads/recent',
  metricsCatalog: 'aq://metrics/catalog',
  apiKeyUsage: 'aq://account/api-key-usage',
} as const;

interface ResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: 'application/json';
}

const RESOURCES: ResourceDefinition[] = [
  {
    uri: MCP_RESOURCE_URIS.pipelineSummary,
    name: 'Pipeline stage summary',
    description:
      'Lead counts per pipeline stage for the API key\'s workspace (scope: leads.read, read-only).',
    mimeType: 'application/json',
  },
  {
    uri: MCP_RESOURCE_URIS.recentLeads,
    name: 'Recent leads',
    description:
      `The ${MCP_RECENT_LEADS_LIMIT} most recently created leads visible to the API key's workspace (scope: leads.read, read-only).`,
    mimeType: 'application/json',
  },
  {
    uri: MCP_RESOURCE_URIS.metricsCatalog,
    name: 'Metric catalog',
    description:
      'The AcquisitionOS metric catalog listing (ids, labels, formulas, sources, dedup keys, observed/derived flags). Definitions only — no computed values.',
    mimeType: 'application/json',
  },
  {
    uri: MCP_RESOURCE_URIS.apiKeyUsage,
    name: 'API key usage & error counters',
    description:
      'Usage and error counters for THIS API key only (self-visibility): total and last-24h call and error counts from the ApiKeyUsage ledger.',
    mimeType: 'application/json',
  },
];

/** Clamp an integer param between min and max; NaN → fallback. */
function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Build the tools/call content, bounding the serialized text size. */
function textContent(payload: unknown): { content: Array<{ type: 'text'; text: string }>; isError?: boolean } {
  const text = JSON.stringify(payload);
  if (text.length > MCP_MAX_TOOL_TEXT_CHARS) {
    return {
      content: [
        {
          type: 'text',
          text: `Result exceeds ${MCP_MAX_TOOL_TEXT_CHARS} characters — narrow the query or reduce the limit.`,
        },
      ],
      isError: true,
    };
  }
  return { content: [{ type: 'text', text }] };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  context: ApiKeyContext,
  rpcId: string | number | null
) {
  switch (name) {
    case 'search_leads': {
      const query = args.query;
      if (typeof query !== 'string' || !query.trim()) {
        return rpcError(null, -32602, "Invalid params: 'query' must be a non-empty string.");
      }
      const stage = typeof args.stage === 'string' && args.stage.trim() ? args.stage.trim() : undefined;
      const limit = clampInt(args.limit, 20, 1, 100);
      const result = await v1ListLeads({
        apiKeyContext: context,
        filters: { search: query.trim(), ...(stage ? { stage } : {}) },
        pagination: { limit, offset: 0 },
        orderBy: 'createdAt' as V1LeadOrderByField,
        orderDirection: 'desc',
      });
      return rpcResult(
        rpcId,
        { ...textContent({ leads: result.leads, total: result.total, limit: result.limit }) },
        context
      );
    }
    case 'get_lead': {
      const id = args.id;
      if (typeof id !== 'string' || !id.trim()) {
        return rpcError(null, -32602, "Invalid params: 'id' must be a non-empty string.");
      }
      const lead = await v1GetLead(id.trim(), context);
      if (!lead) {
        return rpcResult(
          rpcId,
          {
            content: [{ type: 'text', text: `Lead ${id} not found (or not visible to this API key).` }],
            isError: true,
          },
          context
        );
      }
      return rpcResult(rpcId, textContent(lead), context);
    }
    case 'list_pipeline_summary': {
      const limit = clampInt(args.limit, 100, 1, 1000);
      const stages = await v1GetPipelineSummary(context, { limit });
      return rpcResult(rpcId, textContent({ stages }), context);
    }
    default:
      return rpcError(rpcId, -32602, `Invalid params: unknown tool "${name}". Available: ${TOOLS.map((t) => t.name).join(', ')}.`);
  }
}

// ── Resource payloads ──────────────────────────────────────────────

/** Metric catalog listing — the SAME underlying functions the
 *  /api/analytics/metrics/catalog route uses (no HTTP self-fetch). */
function buildMetricsCatalogPayload() {
  return {
    summary: getMetricsCatalogSummary(),
    metrics: METRIC_CATALOG.map((m) => ({
      id: m.id,
      label: m.label,
      description: m.description,
      category: m.category,
      formula: m.formula,
      sources: m.sources,
      dedupKey: m.dedupKey,
      observed: m.observed,
      unit: m.unit,
      filters: m.filters,
      available: m.available,
      ...(m.unavailableReason ? { unavailableReason: m.unavailableReason } : {}),
    })),
  };
}

/** This API key's OWN usage/error counters (self-visibility only):
 *  aggregated from the durable ApiKeyUsage ledger, scoped strictly to
 *  the authenticated key id — never another key's rows. */
async function buildApiKeyUsagePayload(context: ApiKeyContext) {
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const keyWhere = { apiKeyId: context.apiKeyId };
  const [totalCalls, totalErrors, calls24h, errors24h] = await Promise.all([
    db.apiKeyUsage.count({ where: keyWhere }),
    db.apiKeyUsage.count({ where: { ...keyWhere, statusCode: { gte: 400 } } }),
    db.apiKeyUsage.count({ where: { ...keyWhere, createdAt: { gte: since24h } } }),
    db.apiKeyUsage.count({
      where: { ...keyWhere, createdAt: { gte: since24h }, statusCode: { gte: 400 } },
    }),
  ]);
  return {
    apiKeyId: context.apiKeyId,
    environment: context.environment,
    usage: {
      totalCalls,
      totalErrors,
      last24hCalls: calls24h,
      last24hErrors: errors24h,
    },
    note: 'Self-visibility only: counters for this API key alone. Errors are usage rows with statusCode >= 400. Usage recording itself is best-effort — a failed recording attempt leaves no row.',
  };
}

type ResourcePayload =
  | { ok: true; value: unknown }
  | { ok: false; code: -32602; message: string };

/** Read one allowlisted resource. STRICT exact-match allowlist —
 *  no globbing, no prefixes; unknown URIs are rejected with -32602. */
async function readResource(uri: string, context: ApiKeyContext): Promise<ResourcePayload> {
  switch (uri) {
    case MCP_RESOURCE_URIS.pipelineSummary: {
      // Same tenant-scoped query as the list_pipeline_summary tool.
      const stages = await v1GetPipelineSummary(context, { limit: 100 });
      return { ok: true, value: { stages } };
    }
    case MCP_RESOURCE_URIS.recentLeads: {
      // Same tenant-scoped list query as search_leads, bounded page 1.
      const result = await v1ListLeads({
        apiKeyContext: context,
        pagination: { limit: MCP_RECENT_LEADS_LIMIT, offset: 0 },
        orderBy: 'createdAt' as V1LeadOrderByField,
        orderDirection: 'desc',
      });
      return {
        ok: true,
        value: { leads: result.leads, total: result.total, limit: result.limit, offset: result.offset },
      };
    }
    case MCP_RESOURCE_URIS.metricsCatalog:
      // Static catalog definitions — bounded by catalog size.
      return { ok: true, value: buildMetricsCatalogPayload() };
    case MCP_RESOURCE_URIS.apiKeyUsage:
      return { ok: true, value: await buildApiKeyUsagePayload(context) };
    default:
      return {
        ok: false,
        code: -32602,
        message: `Invalid params: unknown resource uri "${uri}" (strict exact-match allowlist, no globbing). Available: ${RESOURCES.map((r) => r.uri).join(', ')}.`,
      };
  }
}

/**
 * Handle a single JSON-RPC 2.0 request against the MCP server.
 * Never performs auth — the route already authenticated the caller.
 */
export async function handleMcpRequest(
  rpc: unknown,
  context: ApiKeyContext
): Promise<JsonRpcResponse> {
  if (!isRecord(rpc) || typeof rpc.method !== 'string' || rpc.method.length === 0) {
    return rpcError(rpc && isRecord(rpc) ? rpc.id : null, -32600, 'Invalid Request: expected a JSON-RPC 2.0 object with a method.');
  }
  const id = normalizeId(rpc.id);
  const params = isRecord(rpc.params) ? rpc.params : {};

  switch (rpc.method) {
    case 'initialize':
      return rpcResult(
        id,
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          serverInfo: { ...MCP_SERVER_INFO },
          capabilities: { tools: {}, resources: {} },
        },
        context
      );

    case 'tools/list':
      return rpcResult(id, { tools: TOOLS }, context);

    case 'tools/call': {
      const name = params.name;
      if (typeof name !== 'string' || !name) {
        return rpcError(id, -32602, "Invalid params: 'name' must be a non-empty string.");
      }
      const args = isRecord(params.arguments) ? params.arguments : {};
      try {
        return await callTool(name, args, context, id);
      } catch (error) {
        return rpcResult(
          id,
          {
            content: [
              {
                type: 'text',
                text: `Tool execution failed: ${error instanceof Error ? error.message : 'unknown error'}`,
              },
            ],
            isError: true,
            errorData: {
              tool: name,
              message: error instanceof Error ? error.message : 'unknown error',
            },
          },
          context
        );
      }
    }

    case 'resources/list':
      // Descriptors only — no resource contents.
      return rpcResult(id, { resources: RESOURCES.map((r) => ({ ...r })) }, context);

    case 'resources/read': {
      const uri = params.uri;
      if (typeof uri !== 'string' || !uri.trim()) {
        return rpcError(id, -32602, "Invalid params: 'uri' must be a non-empty string.");
      }
      const trimmed = uri.trim();
      let payload: ResourcePayload;
      try {
        payload = await readResource(trimmed, context);
      } catch (error) {
        return rpcResult(
          id,
          {
            contents: [],
            isError: true,
            errorData: {
              uri: trimmed,
              message: error instanceof Error ? error.message : 'unknown error',
            },
          },
          context
        );
      }
      if (!payload.ok) {
        return rpcError(id, payload.code, payload.message);
      }
      return rpcResult(
        id,
        {
          contents: [
            {
              uri: trimmed,
              mimeType: 'application/json',
              text: JSON.stringify(payload.value),
            },
          ],
        },
        context
      );
    }

    default:
      // prompts/* and everything else stay honestly unimplemented.
      return rpcError(id, -32601, `Method not found: ${rpc.method}`);
  }
}
