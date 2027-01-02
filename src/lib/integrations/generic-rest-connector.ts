// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Generic REST Connector (NEW-08)
//
// A configuration-driven REST adapter for simple list-style external
// CRM/business APIs. Implements the ConnectorAdapter contract for id
// 'generic_rest'.
//
// Config (stored per connection, JSON):
//   {
//     baseUrl:    string   // REQUIRED, must start with https:// (enforced)
//     listPath:   string   // REQUIRED, e.g. '/api/contacts'
//     pushPath?:  string   // defaults to listPath when pushing
//     pageSize?:  number   // optional cap on the request page size
//     idField?:   string   // record id field in responses (default 'id')
//     modifiedAtField?: string // default 'updatedAt'
//     authHeaderName?: string    // e.g. 'Authorization'
//     authHeaderTemplate?: string // e.g. 'Bearer {apiKey}' — {apiKey} is
//                                 // substituted from DECRYPTED credentials
//   }
//
// Pull cursor: { page: number } (1-based page index).
//
// All HTTP I/O goes through the injected Transport — this adapter never
// touches the global fetch and performs zero network calls on its own.
// Errors are honest: transport failures and non-2xx responses produce
// thrown Errors carrying the status code and a bounded body snippet.
// Credentials never appear in errors or logs.
// ═══════════════════════════════════════════════════════════════════

import type {
  ConnectorAdapter,
  ConnectorContext,
  ConnectorTestResult,
  ExternalRecord,
  OutboundRecord,
  PullBatch,
  PushResult,
} from './connector-registry';

const BODY_SNIPPET_LIMIT = 200;

interface GenericRestConfig {
  baseUrl?: unknown;
  listPath?: unknown;
  pushPath?: unknown;
  pageSize?: unknown;
  idField?: unknown;
  modifiedAtField?: unknown;
  authHeaderName?: unknown;
  authHeaderTemplate?: unknown;
}

function readConfig(config: GenericRestConfig) {
  const baseUrl = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : '';
  const listPath = typeof config.listPath === 'string' ? config.listPath.trim() : '';
  const pushPath = typeof config.pushPath === 'string' && config.pushPath.trim() ? config.pushPath.trim() : listPath;
  const pageSize =
    typeof config.pageSize === 'number' && Number.isFinite(config.pageSize) && config.pageSize > 0
      ? Math.floor(config.pageSize)
      : undefined;
  const idField = typeof config.idField === 'string' && config.idField.trim() ? config.idField.trim() : 'id';
  const modifiedAtField =
    typeof config.modifiedAtField === 'string' && config.modifiedAtField.trim()
      ? config.modifiedAtField.trim()
      : 'updatedAt';
  return {
    baseUrl,
    listPath,
    pushPath,
    pageSize,
    idField,
    modifiedAtField,
    authHeaderName: typeof config.authHeaderName === 'string' ? config.authHeaderName.trim() : '',
    authHeaderTemplate:
      typeof config.authHeaderTemplate === 'string' ? config.authHeaderTemplate.trim() : '',
  };
}

function requireHttps(baseUrl: string): void {
  if (!baseUrl) {
    throw new Error('generic_rest: config.baseUrl is required');
  }
  if (!baseUrl.toLowerCase().startsWith('https://')) {
    throw new Error('generic_rest: config.baseUrl must start with https:// (plaintext http is not allowed)');
  }
}

function requireListPath(listPath: string): void {
  if (!listPath) {
    throw new Error('generic_rest: config.listPath is required');
  }
}

/** Build auth headers from the template. Never embeds credentials in errors. */
function buildAuthHeaders(
  authHeaderName: string,
  authHeaderTemplate: string,
  credentials: Record<string, string>
): Record<string, string> {
  if (!authHeaderName) {
    if (authHeaderTemplate) {
      throw new Error('generic_rest: authHeaderName is required when authHeaderTemplate is set');
    }
    return {};
  }
  if (!authHeaderTemplate) {
    throw new Error('generic_rest: authHeaderTemplate is required when authHeaderName is set');
  }
  const value = authHeaderTemplate.replace(/\{(\w+)\}/g, (_match, key: string) => {
    if (!(key in credentials)) {
      throw new Error(`generic_rest: authHeaderTemplate references credential "${key}" which was not provided`);
    }
    return credentials[key];
  });
  return { [authHeaderName]: value };
}

function snippet(bodyText: string): string {
  const flat = bodyText.replace(/\s+/g, ' ').trim();
  return flat.length > BODY_SNIPPET_LIMIT ? `${flat.slice(0, BODY_SNIPPET_LIMIT)}…` : flat;
}

async function requestJson(
  ctx: ConnectorContext,
  cfg: ReturnType<typeof readConfig>,
  path: string,
  init: { method: string; body?: string }
): Promise<{ status: number; json: unknown }> {
  requireHttps(cfg.baseUrl);
  const headers: Record<string, string> = { Accept: 'application/json' };
  Object.assign(headers, buildAuthHeaders(cfg.authHeaderName, cfg.authHeaderTemplate, ctx.credentials));
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const url = `${cfg.baseUrl.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
  let response: { status: number; bodyText: string };
  try {
    response = await ctx.transport.fetch(url, { ...init, headers });
  } catch (error) {
    throw new Error(
      `generic_rest: transport error during ${init.method} ${path}: ${
        error instanceof Error ? error.message : 'unknown transport failure'
      }`
    );
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`generic_rest: ${init.method} ${path} failed with HTTP ${response.status}: ${snippet(response.bodyText)}`);
  }
  try {
    return { status: response.status, json: JSON.parse(response.bodyText) };
  } catch {
    throw new Error(`generic_rest: ${init.method} ${path} returned a non-JSON body: ${snippet(response.bodyText)}`);
  }
}

function withPageQuery(listPath: string, page: number, pageSize: number): string {
  const joiner = listPath.includes('?') ? '&' : '?';
  return `${listPath}${joiner}page=${page}&pageSize=${pageSize}`;
}

function extractRecordsArray(json: unknown): unknown[] {
  if (Array.isArray(json)) return json;
  if (json && typeof json === 'object') {
    for (const key of ['records', 'data', 'items', 'results']) {
      const value = (json as Record<string, unknown>)[key];
      if (Array.isArray(value)) return value;
    }
  }
  throw new Error('generic_rest: response body did not contain a records array (expected a JSON array or an object with records/data/items/results)');
}

export const genericRestConnector: ConnectorAdapter = {
  id: 'generic_rest',
  label: 'Generic REST API',
  description:
    'Connect to any list-style REST API. Pulls paginated record lists over HTTPS and can push records back via POST. Configure the base URL, list path and an auth header built from stored credentials.',
  capabilities: { pull: true, push: true },
  activationRequirements: [
    'config.baseUrl must be an HTTPS endpoint of the external system (http is rejected)',
    'config.listPath pointing at the paginated record list endpoint (e.g. /api/contacts)',
    'Optional auth: config.authHeaderName + config.authHeaderTemplate (e.g. "Bearer {apiKey}") with the referenced credentials stored on the connection',
    'The list endpoint must return JSON: either an array or an object with a records/data/items/results array',
    'Each record must have an id field (config.idField, default "id"); timestamps are read from config.modifiedAtField (default "updatedAt")',
  ],

  async testConnection(ctx: ConnectorContext): Promise<ConnectorTestResult> {
    try {
      const cfg = readConfig(ctx.config as GenericRestConfig);
      requireHttps(cfg.baseUrl);
      requireListPath(cfg.listPath);
      const { json } = await requestJson(ctx, cfg, withPageQuery(cfg.listPath, 1, 1), { method: 'GET' });
      const records = extractRecordsArray(json);
      return {
        ok: true,
        detail: `Connection test succeeded: endpoint responded with ${records.length} record(s) on page 1.`,
      };
    } catch (error) {
      // Honest failure — never claim success when the transport or the
      // endpoint errored. Error messages never include credentials.
      return {
        ok: false,
        detail: error instanceof Error ? error.message : 'Connection test failed for an unknown reason.',
      };
    }
  },

  async pull(ctx: ConnectorContext, cursor: unknown, batchLimit: number): Promise<PullBatch> {
    const cfg = readConfig(ctx.config as GenericRestConfig);
    requireHttps(cfg.baseUrl);
    requireListPath(cfg.listPath);
    const page =
      cursor && typeof cursor === 'object' && typeof (cursor as { page?: unknown }).page === 'number'
        ? Math.max(1, Math.floor((cursor as { page: number }).page))
        : 1;
    const requestedSize = Math.max(1, Math.min(batchLimit, cfg.pageSize ?? batchLimit));
    const { json } = await requestJson(ctx, cfg, withPageQuery(cfg.listPath, page, requestedSize), {
      method: 'GET',
    });
    const items = extractRecordsArray(json);
    const records: ExternalRecord[] = items.map((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error(`generic_rest: record at index ${index} of page ${page} is not a JSON object`);
      }
      const record = item as Record<string, unknown>;
      const rawId = record[cfg.idField];
      if (rawId === undefined || rawId === null || rawId === '') {
        throw new Error(
          `generic_rest: record at index ${index} of page ${page} is missing the id field "${cfg.idField}"`
        );
      }
      const rawModified = record[cfg.modifiedAtField];
      const modifiedAt = typeof rawModified === 'string' && rawModified ? rawModified : undefined;
      return {
        externalId: String(rawId),
        data: record,
        ...(modifiedAt ? { modifiedAt } : {}),
      };
    });
    return {
      records,
      nextCursor: { page: page + 1 },
      hasMore: records.length >= requestedSize,
    };
  },

  async push(ctx: ConnectorContext, records: OutboundRecord[]): Promise<PushResult> {
    const cfg = readConfig(ctx.config as GenericRestConfig);
    requireHttps(cfg.baseUrl);
    if (!cfg.pushPath) {
      throw new Error('generic_rest: config.pushPath (or config.listPath) is required for push');
    }
    try {
      await requestJson(ctx, cfg, cfg.pushPath, {
        method: 'POST',
        body: JSON.stringify({ records: records.map((r) => ({ id: r.externalId, ...r.data })) }),
      });
      return { delivered: records.length, failed: [] };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'push failed for an unknown reason';
      return {
        delivered: 0,
        failed: records.map((r) => ({ externalId: r.externalId, error: message })),
      };
    }
  },
};
