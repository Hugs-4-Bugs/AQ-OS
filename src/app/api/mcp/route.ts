// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — MCP over HTTP (NEW-07)
// POST /api/mcp — JSON-RPC 2.0, authenticated with the SAME withApiKey
// middleware as the v1 REST API (scope: leads.read — MCP is read-only).
// GET is not supported.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withApiKey } from '@/lib/api-v1/middleware';
import { getRequiredScope } from '@/lib/api-v1/scope-map';
import { handleMcpRequest } from '@/lib/mcp/mcp-server';

export async function POST(request: NextRequest) {
  return withApiKey(
    request,
    async (req, context) => {
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return NextResponse.json(
          {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: body must be valid JSON-RPC 2.0.' },
          },
          { status: 400 }
        );
      }
      const response = await handleMcpRequest(body, context);
      const status = response.error && response.error.code === -32600 ? 400 : 200;
      return NextResponse.json(response, { status });
    },
    { requiredScope: getRequiredScope('/api/mcp', 'POST') ?? 'leads.read' }
  );
}

export async function GET() {
  return NextResponse.json({ error: 'POST JSON-RPC only' }, { status: 405 });
}
