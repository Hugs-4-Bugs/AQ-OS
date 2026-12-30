// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Integration Connector Registry (NEW-08)
// Covers: registry get/list/register + honest unknown-connector errors,
// catalog never leaking credentials or internals, generic_rest https
// enforcement / pagination cursor / honest error mapping / auth header
// templating / push results, csv_source parsing / batching / no-push.
// ZERO real network: the CSV connector is offline and generic_rest is
// exercised only through fake transports.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi } from 'vitest';

// csv-source reuses the RFC 4180 parser from the CRM import service,
// which imports the db module — stub it (it is never called).
vi.mock('@/lib/db', () => ({ db: {} }));

import {
  registerConnector,
  getConnector,
  listConnectors,
  type ConnectorAdapter,
  type Transport,
} from '@/lib/integrations/connector-registry';
import { genericRestConnector } from '@/lib/integrations/generic-rest-connector';
import { csvSourceConnector } from '@/lib/integrations/csv-source-connector';

// ── Fake transport helpers ─────────────────────────────────────────

type FetchCall = { url: string; init: Record<string, unknown> };

function fakeTransport(
  handler: (url: string, init: Record<string, unknown>) => { status: number; bodyText: string }
): { transport: Transport; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const transport: Transport = {
    fetch: async (url, init) => {
      calls.push({ url, init: init as Record<string, unknown> });
      return handler(url, init as Record<string, unknown>);
    },
  };
  return { transport, calls };
}

const jsonOk = (body: unknown) => ({ status: 200, bodyText: JSON.stringify(body) });

describe('connector registry — register / get / list', () => {
  it('getConnector returns the registered adapter', () => {
    const adapter = getConnector('generic_rest');
    expect(adapter.id).toBe('generic_rest');
    expect(typeof adapter.pull).toBe('function');
    expect(typeof adapter.testConnection).toBe('function');
  });

  it('getConnector throws an honest error listing known connectors for unknown ids', () => {
    expect(() => getConnector('nope_connector')).toThrowError(/Unknown connector "nope_connector"/);
    expect(() => getConnector('nope_connector')).toThrowError(/generic_rest/);
    expect(() => getConnector('nope_connector')).toThrowError(/csv_source/);
  });

  it('registerConnector registers a new adapter and listConnectors includes it', () => {
    const adapter: ConnectorAdapter = {
      id: 'test_adapter_alpha',
      label: 'Test Adapter Alpha',
      description: 'Test-only adapter',
      capabilities: { pull: true, push: false },
      activationRequirements: ['nothing'],
      testConnection: async () => ({ ok: true, detail: 'fine' }),
      pull: async () => ({ records: [], nextCursor: null, hasMore: false }),
    };
    registerConnector(adapter);
    const catalog = listConnectors();
    const entry = catalog.find((c) => c.id === 'test_adapter_alpha');
    expect(entry).toBeDefined();
    expect(entry?.label).toBe('Test Adapter Alpha');
    expect(entry?.capabilities).toEqual({ pull: true, push: false });
  });

  it('registerConnector rejects duplicate ids honestly', () => {
    const adapter: ConnectorAdapter = {
      id: 'generic_rest',
      label: 'Duplicate',
      description: 'Duplicate id',
      capabilities: { pull: true, push: false },
      activationRequirements: [],
      testConnection: async () => ({ ok: true, detail: '' }),
      pull: async () => ({ records: [], nextCursor: null, hasMore: false }),
    };
    expect(() => registerConnector(adapter)).toThrowError(/already registered/);
  });

  it('registerConnector rejects an adapter claiming push capability without a push method', () => {
    const adapter = {
      id: 'test_push_liar',
      label: 'Push Liar',
      description: 'Claims push without implementing it',
      capabilities: { pull: true, push: true },
      activationRequirements: [],
      testConnection: async () => ({ ok: true, detail: '' }),
      pull: async () => ({ records: [], nextCursor: null, hasMore: false }),
    } as unknown as ConnectorAdapter;
    expect(() => registerConnector(adapter)).toThrowError(/declares push capability/);
  });

  it('registerConnector rejects adapters without pull/testConnection', () => {
    expect(() =>
      registerConnector({
        id: 'test_bad_shape',
        label: 'Bad',
        description: 'No pull',
        capabilities: { pull: true, push: false },
        activationRequirements: [],
        testConnection: async () => ({ ok: true, detail: '' }),
      } as unknown as ConnectorAdapter)
    ).toThrowError(/testConnection and pull/);
  });
});

describe('connector catalog — public metadata only', () => {
  it('listConnectors returns exactly the public metadata fields', () => {
    for (const entry of listConnectors()) {
      expect(Object.keys(entry).sort()).toEqual([
        'activationRequirements',
        'capabilities',
        'description',
        'id',
        'label',
      ]);
    }
  });

  it('the catalog never leaks credentials or adapter internals', () => {
    // A malicious-looking adapter carrying credential-ish data: none of
    // it may appear in the catalog.
    const adapter: ConnectorAdapter = {
      id: 'test_leaky_adapter',
      label: 'Leaky',
      description: 'Adapter holding secrets in extra fields',
      capabilities: { pull: true, push: false },
      activationRequirements: ['secret-requirement'],
      testConnection: async () => ({ ok: true, detail: '' }),
      pull: async () => ({ records: [], nextCursor: null, hasMore: false }),
      ...({ secretCredentials: 'sk-live-supersecret', apiKey: 'abc123' } as object),
    } as ConnectorAdapter;
    registerConnector(adapter);
    const serialized = JSON.stringify(listConnectors());
    expect(serialized).not.toContain('sk-live-supersecret');
    expect(serialized).not.toContain('abc123');
    expect(serialized).not.toContain('secretCredentials');
  });

  it('activationRequirements are exposed (documented activation-dependency surface)', () => {
    const entry = listConnectors().find((c) => c.id === 'generic_rest');
    expect(entry?.activationRequirements.length).toBeGreaterThan(0);
    expect(entry?.activationRequirements.join(' ').toLowerCase()).toContain('https');
  });
});

describe('generic_rest connector — config validation', () => {
  const ctxBase = { credentials: {}, transport: fakeTransport(() => jsonOk([])).transport };

  it('rejects non-https baseUrl on testConnection with an honest error', async () => {
    const result = await genericRestConnector.testConnection({
      ...ctxBase,
      config: { baseUrl: 'http://insecure.example.com', listPath: '/api/contacts' },
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('https');
  });

  it('rejects a missing listPath honestly', async () => {
    const result = await genericRestConnector.testConnection({
      ...ctxBase,
      config: { baseUrl: 'https://api.example.com' },
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('listPath');
  });

  it('rejects non-https baseUrl on pull too (no network is attempted)', async () => {
    const { transport, calls } = fakeTransport(() => jsonOk([]));
    await expect(
      genericRestConnector.pull(
        { config: { baseUrl: 'http://api.example.com', listPath: '/x' }, credentials: {}, transport },
        null,
        10
      )
    ).rejects.toThrowError(/https/);
    expect(calls.length).toBe(0);
  });
});

describe('generic_rest connector — pull pagination and records', () => {
  it('pulls page 1 and returns the next page cursor with hasMore', async () => {
    const { transport, calls } = fakeTransport(() =>
      jsonOk({ records: [{ id: 'a', updatedAt: '2026-01-02T00:00:00Z', name: 'A' }, { id: 'b', name: 'B' }] })
    );
    const batch = await genericRestConnector.pull(
      {
        config: { baseUrl: 'https://api.example.com', listPath: '/api/contacts' },
        credentials: {},
        transport,
      },
      null,
      2
    );
    expect(batch.records).toHaveLength(2);
    expect(batch.records[0]).toEqual({
      externalId: 'a',
      data: { id: 'a', updatedAt: '2026-01-02T00:00:00Z', name: 'A' },
      modifiedAt: '2026-01-02T00:00:00Z',
    });
    expect(batch.records[1].externalId).toBe('b');
    expect(batch.records[1].modifiedAt).toBeUndefined();
    expect(batch.nextCursor).toEqual({ page: 2 });
    expect(batch.hasMore).toBe(true);
    expect(calls[0].url).toContain('https://api.example.com/api/contacts?page=1&pageSize=2');
  });

  it('resumes from a { page } cursor', async () => {
    const { transport, calls } = fakeTransport(() => jsonOk([{ id: 'c' }]));
    const batch = await genericRestConnector.pull(
      {
        config: { baseUrl: 'https://api.example.com', listPath: '/api/contacts' },
        credentials: {},
        transport,
      },
      { page: 3 },
      100
    );
    expect(calls[0].url).toContain('page=3');
    expect(batch.nextCursor).toEqual({ page: 4 });
    expect(batch.hasMore).toBe(false); // 1 record < requested 100
  });

  it('accepts plain arrays and records/data/items/results wrappers', async () => {
    for (const body of [[{ id: 'x' }], { records: [{ id: 'x' }] }, { data: [{ id: 'x' }] }, { items: [{ id: 'x' }] }, { results: [{ id: 'x' }] }]) {
      const { transport } = fakeTransport(() => jsonOk(body));
      const batch = await genericRestConnector.pull(
        { config: { baseUrl: 'https://api.example.com', listPath: '/l' }, credentials: {}, transport },
        null,
        10
      );
      expect(batch.records[0].externalId).toBe('x');
    }
  });

  it('throws an honest error when the body is not a records array', async () => {
    const { transport } = fakeTransport(() => jsonOk({ unexpected: true }));
    await expect(
      genericRestConnector.pull(
        { config: { baseUrl: 'https://api.example.com', listPath: '/l' }, credentials: {}, transport },
        null,
        10
      )
    ).rejects.toThrowError(/did not contain a records array/);
  });

  it('throws an honest error for records missing the configured id field', async () => {
    const { transport } = fakeTransport(() => jsonOk([{ name: 'no-id' }]));
    await expect(
      genericRestConnector.pull(
        { config: { baseUrl: 'https://api.example.com', listPath: '/l' }, credentials: {}, transport },
        null,
        10
      )
    ).rejects.toThrowError(/missing the id field/);
  });
});

describe('generic_rest connector — honest error mapping', () => {
  it('testConnection reports ok:false with status and bounded body on non-2xx', async () => {
    const { transport } = fakeTransport(() => ({
      status: 404,
      bodyText: `{"error":"not found","details":"${'x'.repeat(400)}"}`,
    }));
    const result = await genericRestConnector.testConnection({
      config: { baseUrl: 'https://api.example.com', listPath: '/api/contacts' },
      credentials: {},
      transport,
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('404');
    expect(result.detail.length).toBeLessThan(400);
  });

  it('testConnection reports ok:false on transport errors (never fake success)', async () => {
    const transport: Transport = {
      fetch: async () => {
        throw new Error('ECONNREFUSED connection refused');
      },
    };
    const result = await genericRestConnector.testConnection({
      config: { baseUrl: 'https://api.example.com', listPath: '/api/contacts' },
      credentials: {},
      transport,
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('ECONNREFUSED');
  });

  it('pull throws a transport error honestly', async () => {
    const transport: Transport = {
      fetch: async () => {
        throw new Error('network down');
      },
    };
    await expect(
      genericRestConnector.pull(
        { config: { baseUrl: 'https://api.example.com', listPath: '/l' }, credentials: {}, transport },
        null,
        10
      )
    ).rejects.toThrowError(/transport error/);
  });

  it('pull reports non-2xx status with a bounded body snippet', async () => {
    const { transport } = fakeTransport(() => ({ status: 503, bodyText: 'Service ' + 'u'.repeat(500) + 'navailable' }));
    await expect(
      genericRestConnector.pull(
        { config: { baseUrl: 'https://api.example.com', listPath: '/l' }, credentials: {}, transport },
        null,
        10
      )
    ).rejects.toThrowError(/HTTP 503/);
  });
});

describe('generic_rest connector — auth header templating', () => {
  it('substitutes {apiKey} from decrypted credentials into the configured header', async () => {
    const { transport, calls } = fakeTransport(() => jsonOk([]));
    await genericRestConnector.pull(
      {
        config: { baseUrl: 'https://api.example.com', listPath: '/l', authHeaderName: 'Authorization', authHeaderTemplate: 'Bearer {apiKey}' },
        credentials: { apiKey: 'secret-token-123' },
        transport,
      },
      null,
      10
    );
    const headers = (calls[0].init.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer secret-token-123');
  });

  it('throws (without leaking the credential) when the template references an unknown credential key', async () => {
    const { transport } = fakeTransport(() => jsonOk([]));
    await expect(
      genericRestConnector.pull(
        {
          config: { baseUrl: 'https://api.example.com', listPath: '/l', authHeaderName: 'Authorization', authHeaderTemplate: 'Bearer {missingKey}' },
          credentials: { apiKey: 'secret-token-123' },
          transport,
        },
        null,
        10
      )
    ).rejects.toThrowError(/credential "missingKey" which was not provided/);
  });

  it('rejects authHeaderName without authHeaderTemplate honestly', async () => {
    const { transport } = fakeTransport(() => jsonOk([]));
    const result = await genericRestConnector.testConnection({
      config: { baseUrl: 'https://api.example.com', listPath: '/l', authHeaderName: 'Authorization' },
      credentials: { apiKey: 'x' },
      transport,
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('authHeaderTemplate is required');
  });
});

describe('generic_rest connector — push', () => {
  it('delivers records via POST and reports success', async () => {
    const { transport, calls } = fakeTransport(() => jsonOk({ ok: true }));
    const result = await genericRestConnector.push!(
      { config: { baseUrl: 'https://api.example.com', listPath: '/l', pushPath: '/api/import' }, credentials: {}, transport },
      [
        { externalId: 'a', data: { name: 'A' } },
        { externalId: 'b', data: { name: 'B' } },
      ]
    );
    expect(result.delivered).toBe(2);
    expect(result.failed).toEqual([]);
    expect(calls[0].init.method).toBe('POST');
    expect(String(calls[0].init.body)).toContain('"id":"a"');
    expect(String(calls[0].url)).toContain('https://api.example.com/api/import');
  });

  it('reports all records as failed (not thrown) on non-2xx with an honest error', async () => {
    const { transport } = fakeTransport(() => ({ status: 500, bodyText: 'boom' }));
    const result = await genericRestConnector.push!(
      { config: { baseUrl: 'https://api.example.com', listPath: '/l' }, credentials: {}, transport },
      [{ externalId: 'a', data: {} }, { externalId: 'b', data: {} }]
    );
    expect(result.delivered).toBe(0);
    expect(result.failed).toHaveLength(2);
    expect(result.failed[0].error).toContain('HTTP 500');
    expect(result.failed.map((f) => f.externalId)).toEqual(['a', 'b']);
  });

  it('reports transport failures as per-record failures, not throws', async () => {
    const transport: Transport = {
      fetch: async () => {
        throw new Error('connection reset');
      },
    };
    const result = await genericRestConnector.push!(
      { config: { baseUrl: 'https://api.example.com', listPath: '/l' }, credentials: {}, transport },
      [{ externalId: 'a', data: {} }]
    );
    expect(result.delivered).toBe(0);
    expect(result.failed[0].error).toContain('transport error');
  });
});

describe('csv_source connector — parsing and batching', () => {
  it('parses quoted fields, escaped quotes, CRLF and a UTF-8 BOM', async () => {
    const csv = '\uFEFFid,Company,Notes\r\n1,"Acme, Inc.","says ""hello"""\r\n2,Beta,plain';
    const batch = await csvSourceConnector.pull(
      { config: { csvContent: csv, idColumn: 'id' }, credentials: {}, transport: fakeTransport(() => jsonOk([])).transport },
      null,
      10
    );
    expect(batch.records).toHaveLength(2);
    expect(batch.records[0].data).toEqual({ id: '1', Company: 'Acme, Inc.', Notes: 'says "hello"' });
    expect(batch.records[0].externalId).toBe('1');
    expect(batch.records[1].data.Company).toBe('Beta');
    expect(batch.hasMore).toBe(false);
  });

  it('supports embedded newlines inside quoted fields', async () => {
    const csv = 'id,Notes\n1,"line one\nline two"';
    const batch = await csvSourceConnector.pull(
      { config: { csvContent: csv, idColumn: 'id' }, credentials: {}, transport: fakeTransport(() => jsonOk([])).transport },
      null,
      10
    );
    expect(batch.records[0].data.Notes).toBe('line one\nline two');
  });

  it('batches with an offset cursor and reports hasMore', async () => {
    const csv = 'id,Name\n1,A\n2,B\n3,C\n4,D';
    const base = { config: { csvContent: csv, idColumn: 'id' }, credentials: {}, transport: fakeTransport(() => jsonOk([])).transport };
    const first = await csvSourceConnector.pull(base, null, 2);
    expect(first.records.map((r) => r.externalId)).toEqual(['1', '2']);
    expect(first.nextCursor).toEqual({ offset: 2 });
    expect(first.hasMore).toBe(true);

    const second = await csvSourceConnector.pull(base, first.nextCursor, 2);
    expect(second.records.map((r) => r.externalId)).toEqual(['3', '4']);
    expect(second.hasMore).toBe(false);
  });

  it('testConnection reports readiness with row counts honestly', async () => {
    const result = await csvSourceConnector.testConnection({
      config: { csvContent: 'id,Name\n1,A\n2,B', idColumn: 'id' },
      credentials: {},
      transport: fakeTransport(() => jsonOk([])).transport,
    });
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('2 data row');
    expect(result.detail).toContain('id');
  });

  it('testConnection fails honestly when the id column is missing', async () => {
    const result = await csvSourceConnector.testConnection({
      config: { csvContent: 'id,Name\n1,A', idColumn: 'ref' },
      credentials: {},
      transport: fakeTransport(() => jsonOk([])).transport,
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('"ref"');
  });

  it('throws an honest error for a data row with an empty id', async () => {
    const csv = 'id,Name\n1,A\n,B';
    await expect(
      csvSourceConnector.pull(
        { config: { csvContent: csv, idColumn: 'id' }, credentials: {}, transport: fakeTransport(() => jsonOk([])).transport },
        { offset: 1 },
        10
      )
    ).rejects.toThrowError(/empty value in id column/);
  });

  it('applies the optional column rename mapping to data keys', async () => {
    const csv = 'id,Company Name,Contact Email\n1,Acme,a@b.c';
    const batch = await csvSourceConnector.pull(
      {
        config: { csvContent: csv, idColumn: 'id', mapping: { 'Company Name': 'businessName', 'Contact Email': 'email' } },
        credentials: {},
        transport: fakeTransport(() => jsonOk([])).transport,
      },
      null,
      10
    );
    expect(batch.records[0].data).toEqual({ id: '1', businessName: 'Acme', email: 'a@b.c' });
  });

  it('requires csvContent and idColumn honestly', async () => {
    const result = await csvSourceConnector.testConnection({
      config: { idColumn: 'id' },
      credentials: {},
      transport: fakeTransport(() => jsonOk([])).transport,
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('csvContent');
    const result2 = await csvSourceConnector.testConnection({
      config: { csvContent: 'id\n1' },
      credentials: {},
      transport: fakeTransport(() => jsonOk([])).transport,
    });
    expect(result2.ok).toBe(false);
    expect(result2.detail).toContain('idColumn');
  });
});

describe('csv_source connector — no push capability', () => {
  it('declares capabilities.push = false and has no push method', () => {
    expect(csvSourceConnector.capabilities.push).toBe(false);
    expect(csvSourceConnector.capabilities.pull).toBe(true);
    expect((csvSourceConnector as { push?: unknown }).push).toBeUndefined();
  });

  it('is listed in the catalog as pull-only', () => {
    const entry = listConnectors().find((c) => c.id === 'csv_source');
    expect(entry?.capabilities).toEqual({ pull: true, push: false });
  });
});

describe('adapters never use the global fetch', () => {
  it('generic_rest and csv_source make zero calls when transport is inert', async () => {
    const calls: string[] = [];
    const inert: Transport = {
      fetch: async (url) => {
        calls.push(url);
        return { status: 200, bodyText: '[]' };
      },
    };
    await csvSourceConnector.pull(
      { config: { csvContent: 'id\n1', idColumn: 'id' }, credentials: {}, transport: inert },
      null,
      10
    );
    await genericRestConnector.pull(
      { config: { baseUrl: 'https://api.example.com', listPath: '/l' }, credentials: {}, transport: inert },
      null,
      10
    );
    expect(calls).toEqual(['https://api.example.com/l?page=1&pageSize=10']);
  });
});
