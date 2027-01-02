// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — External Integration Connector Registry (NEW-08)
//
// The connector contract for external CRM / business-system integrations.
//
// Design rules (issue #214 — EXP-08):
//   - Adapters NEVER use the global `fetch`. All network I/O goes through
//     an injected `Transport` so tests run with fakes and zero real
//     network traffic.
//   - Credentials are passed DECRYPTED inside ConnectorContext and must
//     never be logged, serialized into errors, or returned from
//     `listConnectors()` (public metadata only).
//   - Errors are honest: transport failures, non-2xx statuses and
//     malformed payloads surface as thrown Errors with a bounded,
//     human-readable message — never as fake success.
//   - Duplicate registration with the same id is rejected (honest error).
// ═══════════════════════════════════════════════════════════════════

import { genericRestConnector } from './generic-rest-connector';
import { csvSourceConnector } from './csv-source-connector';

// ── Transport (injected network boundary) ─────────────────────────

/**
 * Minimal injected transport. Adapters call `transport.fetch(...)` instead
 * of the global fetch. API routes adapt `globalThis.fetch` into this shape
 * (the single documented place where the platform transport is wired in);
 * unit tests always inject fakes.
 */
export interface Transport {
  fetch(
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: string }
  ): Promise<{ status: number; bodyText: string }>;
}

/** Decrypted connector runtime context. NEVER log `credentials`. */
export interface ConnectorContext {
  config: Record<string, unknown>;
  credentials: Record<string, string>;
  transport: Transport;
}

// ── Record shapes ─────────────────────────────────────────────────

/** One record pulled from the external system. */
export interface ExternalRecord {
  externalId: string;
  data: Record<string, unknown>;
  /** Remote-side last-modified timestamp (ISO string) when available. */
  modifiedAt?: string;
}

/** One local record pushed to the external system. */
export interface OutboundRecord {
  externalId: string;
  data: Record<string, unknown>;
}

export interface PullBatch {
  records: ExternalRecord[];
  nextCursor: unknown;
  hasMore: boolean;
}

export interface PushResult {
  delivered: number;
  failed: { externalId: string; error: string }[];
}

export interface ConnectorTestResult {
  ok: boolean;
  detail: string;
}

// ── Connector contract ────────────────────────────────────────────

export interface ConnectorAdapter {
  id: string;
  label: string;
  description: string;
  capabilities: { pull: boolean; push: boolean };
  /** Human-readable env/credential requirements shown in UI + docs. */
  activationRequirements: string[];
  testConnection(config: ConnectorContext): Promise<ConnectorTestResult>;
  pull(config: ConnectorContext, cursor: unknown, batchLimit: number): Promise<PullBatch>;
  /** Optional — only connectors that can write to the external system. */
  push?(config: ConnectorContext, records: OutboundRecord[]): Promise<PushResult>;
}

/** Public catalog entry — no credentials, no config, no internals. */
export interface ConnectorCatalogEntry {
  id: string;
  label: string;
  description: string;
  capabilities: { pull: boolean; push: boolean };
  activationRequirements: string[];
}

// ── Registry ──────────────────────────────────────────────────────

const registry = new Map<string, ConnectorAdapter>();

export function registerConnector(adapter: ConnectorAdapter): void {
  if (!adapter || typeof adapter !== 'object') {
    throw new Error('registerConnector: adapter must be an object');
  }
  if (!adapter.id || typeof adapter.id !== 'string') {
    throw new Error('registerConnector: adapter.id must be a non-empty string');
  }
  if (typeof adapter.pull !== 'function' || typeof adapter.testConnection !== 'function') {
    throw new Error(`registerConnector: adapter "${adapter.id}" must implement testConnection and pull`);
  }
  if (adapter.capabilities.push === true && typeof adapter.push !== 'function') {
    throw new Error(`registerConnector: adapter "${adapter.id}" declares push capability but has no push() method`);
  }
  if (registry.has(adapter.id)) {
    throw new Error(`registerConnector: connector "${adapter.id}" is already registered`);
  }
  registry.set(adapter.id, adapter);
}

export function getConnector(id: string): ConnectorAdapter {
  const adapter = registry.get(id);
  if (!adapter) {
    const known = [...registry.keys()].sort().join(', ');
    throw new Error(
      `Unknown connector "${id}". Registered connectors: ${known || '(none)'}`
    );
  }
  return adapter;
}

/**
 * Public catalog for UI/docs. Returns ONLY public metadata
 * (id/label/description/capabilities/activationRequirements) — never
 * credentials, config, or adapter internals.
 */
export function listConnectors(): ConnectorCatalogEntry[] {
  return [...registry.values()]
    .map((adapter) => ({
      id: adapter.id,
      label: adapter.label,
      description: adapter.description,
      capabilities: { pull: adapter.capabilities.pull, push: adapter.capabilities.push },
      activationRequirements: [...adapter.activationRequirements],
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

// ── Platform transport (route-layer injection point) ───────────────

/**
 * Adapts the platform's global fetch into the injected Transport shape.
 * This is the ONE place in the integration stack that references the
 * global fetch: API routes call it and pass the result into services,
 * and services pass it into adapters. Adapters themselves never touch
 * the global fetch, and unit tests always inject fakes — so no test
 * ever performs real network I/O.
 */
export function createGlobalFetchTransport(): Transport {
  return {
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      return { status: response.status, bodyText: await response.text() };
    },
  };
}

// ── Built-in connectors (registered on module load) ───────────────
// The two adapters import ONLY types from this module (`import type`),
// so there is no runtime circular dependency: by the time these calls
// execute, both adapter modules are fully initialized.

registerConnector(genericRestConnector);
registerConnector(csvSourceConnector);
