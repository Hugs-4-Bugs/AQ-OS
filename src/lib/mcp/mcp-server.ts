// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — MCP (Model Context Protocol) Server (NEW-07)
//
// JSON-RPC 2.0 over HTTP POST, mounted at /api/mcp. Authenticated with
// the SAME withApiKey middleware as the v1 REST API (scope leads.read —
// MCP is strictly read-only). Every tool reuses the tenant-scoped v1
// lead-queries, so an MCP client can never see data the underlying API
// key could not read directly.
//
// Methods:
//   initialize      → protocol/server info
//   tools/list      → the 3 read-only tools with scope documentation
//   tools/call      → execute a tool with bounded output
//
// JSON-RPC error contract: { jsonrpc: '2.0', id, error: { code, message } }
//   -32600 invalid request · -32601 method not found · -32602 invalid params
// ═══════════════════════════════════════════════════════════════════

import {
  v1ListLeads,
  v1GetLead,
  v1GetPipelineSummary,
  type V1LeadOrderByField,
} from '@/lib/api-v1/lead-queries';
import type { ApiKeyContext } from '@/lib/api-v1/middleware';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const MCP_SERVER_INFO = { name: 'acquisitionos-mcp', version: '1.0.0' } as const;

/** Hard cap on any single tool result text (bounded output guarantee). */
export const MCP_MAX_TOOL_TEXT_CHARS = 20_000;

export interface JsonRpcError {
  code: number;
  message: string;
}

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: Record<string, unknown>; error?: undefined }
  | { jsonrpc: '2.0'; id: string | number | null; error: JsonRpcError; result?: undefined };

/** JSON-RPC ids must be strings, numbers or null — anything else reads as null. */
function normalizeId(id: unknown): string | number | null {
  if (typeof id === 'string' || typeof id === 'number') return id;
  return null;
}

function rpcResult(id: unknown, result: Record<string, unknown>): JsonRpcResponse {
  return { jsonrpc: '2.0', id: normalizeId(id), result };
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
      return rpcResult(rpcId, {
        ...textContent({ leads: result.leads, total: result.total, limit: result.limit }),
      });
    }
    case 'get_lead': {
      const id = args.id;
      if (typeof id !== 'string' || !id.trim()) {
        return rpcError(null, -32602, "Invalid params: 'id' must be a non-empty string.");
      }
      const lead = await v1GetLead(id.trim(), context);
      if (!lead) {
        return rpcResult(rpcId, {
          content: [{ type: 'text', text: `Lead ${id} not found (or not visible to this API key).` }],
          isError: true,
        });
      }
      return rpcResult(rpcId, textContent(lead));
    }
    case 'list_pipeline_summary': {
      const limit = clampInt(args.limit, 100, 1, 1000);
      const stages = await v1GetPipelineSummary(context, { limit });
      return rpcResult(rpcId, textContent({ stages }));
    }
    default:
      return rpcError(rpcId, -32602, `Invalid params: unknown tool "${name}". Available: ${TOOLS.map((t) => t.name).join(', ')}.`);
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
      return rpcResult(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        serverInfo: { ...MCP_SERVER_INFO },
        capabilities: { tools: {} },
      });

    case 'tools/list':
      return rpcResult(id, { tools: TOOLS });

    case 'tools/call': {
      const name = params.name;
      if (typeof name !== 'string' || !name) {
        return rpcError(id, -32602, "Invalid params: 'name' must be a non-empty string.");
      }
      const args = isRecord(params.arguments) ? params.arguments : {};
      try {
        return await callTool(name, args, context, id);
      } catch (error) {
        return rpcResult(id, {
          content: [
            {
              type: 'text',
              text: `Tool execution failed: ${error instanceof Error ? error.message : 'unknown error'}`,
            },
          ],
          isError: true,
        });
      }
    }

    default:
      return rpcError(id, -32601, `Method not found: ${rpc.method}`);
  }
}
