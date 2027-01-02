// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Integration Connection Service (NEW-08)
//
// Lifecycle for external-system connections:
//   draft → testing → active ⇄ paused → disconnected
//
// The human-approval boundary for external side effects:
//   - A connection starts in 'draft'.
//   - Running a test moves draft → 'testing' and records an HONEST
//     lastHealth result (a transport error is a failed test, never a
//     success).
//   - Activation is ONLY possible from 'testing' AND the last recorded
//     test result was ok=true. No passing test → no activation.
//   - Only 'active' connections may run syncs (enforced here via
//     resume rules and in the sync engine + routes).
//   - Disconnection is a real revocation: credentials are CLEARED
//     (set to null), not just hidden.
//   - Changing the config resets the connection to 'draft' (the tested
//     endpoint definition changed — re-test and re-activate).
//
// Credentials are AES-256-GCM encrypted (crypto/encryption.ts) before
// persistence. Decrypted credentials are NEVER returned by any read
// path — views expose only a `hasCredentials` boolean.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { encryptCredential, decryptCredential } from '@/lib/crypto/encryption';
import { getConnector, type ConnectorTestResult, type Transport } from './connector-registry';
import { validateMappings, type FieldMapping } from './field-mapping-service';

export type ConnectionStatus = 'draft' | 'testing' | 'active' | 'paused' | 'disconnected';
export type ConflictPolicy = 'newest_wins' | 'source_wins' | 'target_wins' | 'manual';
export type SyncDirectionOption = 'pull' | 'push' | 'bidirectional';

const CONFLICT_POLICIES: ConflictPolicy[] = ['newest_wins', 'source_wins', 'target_wins', 'manual'];
const SYNC_DIRECTIONS: SyncDirectionOption[] = ['pull', 'push', 'bidirectional'];
const NAME_MAX_LENGTH = 120;

interface ConnectionRow {
  id: string;
  userId: string;
  orgId: string | null;
  connectorId: string;
  name: string;
  status: string;
  credentialsEncrypted: string | null;
  config: string;
  fieldMappings: string;
  conflictPolicy: string;
  syncDirection: string;
  lastCursor: string | null;
  lastHealth: string;
  createdBy: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface ConnectionView {
  id: string;
  userId: string;
  orgId: string | null;
  connectorId: string;
  name: string;
  status: ConnectionStatus | string;
  config: Record<string, unknown>;
  fieldMappings: FieldMapping[];
  conflictPolicy: ConflictPolicy | string;
  syncDirection: SyncDirectionOption | string;
  lastCursor: unknown;
  lastHealth: { ok?: boolean; checkedAt?: string; detail?: string; [key: string]: unknown };
  hasCredentials: boolean;
  createdBy: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

// ── Audit (best-effort, never blocks the main flow) ────────────────

export async function writeIntegrationAudit(params: {
  userId: string;
  action: string;
  resourceId?: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    await db.auditLog.create({
      data: {
        userId: params.userId,
        action: params.action,
        resource: 'integration_connection',
        resourceId: params.resourceId ?? null,
        details: params.details ? JSON.stringify(params.details) : null,
      },
    });
  } catch (error) {
    // Audit is best-effort — never fail the main flow over it.
    console.error('[IntegrationAudit] Failed to log integration event:', error);
  }
}

// ── Helpers ────────────────────────────────────────────────────────

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}

function toView(row: ConnectionRow): ConnectionView {
  return {
    id: row.id,
    userId: row.userId,
    orgId: row.orgId ?? null,
    connectorId: row.connectorId,
    name: row.name,
    status: row.status,
    config: safeJsonParse<Record<string, unknown>>(row.config, {}),
    fieldMappings: safeJsonParse<FieldMapping[]>(row.fieldMappings, []),
    conflictPolicy: row.conflictPolicy,
    syncDirection: row.syncDirection,
    lastCursor: safeJsonParse<unknown>(row.lastCursor, null),
    lastHealth: safeJsonParse<ConnectionView['lastHealth']>(row.lastHealth, {}),
    // Presence only — decrypted credentials never leave this module.
    hasCredentials: Boolean(row.credentialsEncrypted),
    createdBy: row.createdBy ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function loadConnection(connectionId: string, userId: string): Promise<ConnectionRow> {
  const row = (await db.integrationConnection.findFirst({
    where: { id: connectionId, userId },
  })) as ConnectionRow | null;
  if (!row) {
    throw new Error('Integration connection not found (or not accessible for this user)');
  }
  return row;
}

/**
 * Per-connector static config validation at create/update time. The
 * registry contract itself stays transport-only, so connector-specific
 * config rules live here (documented decision).
 */
export function validateConnectorConfig(connectorId: string, config: unknown): Record<string, unknown> {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('config must be a JSON object of connector options');
  }
  const cfg = config as Record<string, unknown>;
  if (connectorId === 'generic_rest') {
    const baseUrl = typeof cfg.baseUrl === 'string' ? cfg.baseUrl.trim() : '';
    if (!baseUrl) throw new Error('generic_rest config: baseUrl is required');
    if (!baseUrl.toLowerCase().startsWith('https://')) {
      throw new Error('generic_rest config: baseUrl must start with https:// (plaintext http is not allowed)');
    }
    if (typeof cfg.listPath !== 'string' || cfg.listPath.trim() === '') {
      throw new Error('generic_rest config: listPath is required (e.g. /api/contacts)');
    }
    if (cfg.pushPath !== undefined && (typeof cfg.pushPath !== 'string' || cfg.pushPath.trim() === '')) {
      throw new Error('generic_rest config: pushPath must be a non-empty path when provided');
    }
    if (cfg.pageSize !== undefined && (typeof cfg.pageSize !== 'number' || !Number.isFinite(cfg.pageSize) || cfg.pageSize <= 0)) {
      throw new Error('generic_rest config: pageSize must be a positive number when provided');
    }
  }
  if (connectorId === 'csv_source') {
    if (typeof cfg.csvContent !== 'string' || cfg.csvContent.trim() === '') {
      throw new Error('csv_source config: csvContent is required (the CSV document as text)');
    }
    if (typeof cfg.idColumn !== 'string' || cfg.idColumn.trim() === '') {
      throw new Error('csv_source config: idColumn is required (the CSV column holding the record id)');
    }
    if (cfg.mapping !== undefined && (typeof cfg.mapping !== 'object' || Array.isArray(cfg.mapping))) {
      throw new Error('csv_source config: mapping must be an object of { csvColumn: dataKey } renames');
    }
  }
  return cfg;
}

function validateEnum<T extends string>(value: unknown, allowed: T[], label: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new Error(`${label} must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

// ── Create ─────────────────────────────────────────────────────────

export interface CreateConnectionParams {
  userId: string;
  orgId?: string | null;
  connectorId: string;
  name: string;
  config: Record<string, unknown>;
  credentials?: Record<string, string>;
  fieldMappings?: FieldMapping[];
  conflictPolicy?: ConflictPolicy;
  syncDirection?: SyncDirectionOption;
  createdBy?: string;
}

export async function createConnection(params: CreateConnectionParams): Promise<ConnectionView> {
  if (!params.userId) throw new Error('userId is required');
  if (!params.name || typeof params.name !== 'string' || params.name.trim() === '') {
    throw new Error('name is required');
  }
  if (params.name.trim().length > NAME_MAX_LENGTH) {
    throw new Error(`name must be at most ${NAME_MAX_LENGTH} characters`);
  }
  let connector;
  try {
    connector = getConnector(params.connectorId);
  } catch (error) {
    // Honest unknown-connector error from the registry, surfaced as-is.
    throw error instanceof Error ? error : new Error('Unknown connector');
  }
  const config = validateConnectorConfig(params.connectorId, params.config);
  const mappings = params.fieldMappings ?? [];
  const mappingValidation = validateMappings(mappings);
  if (!mappingValidation.valid) {
    throw new Error(`Invalid field mappings: ${mappingValidation.errors.join('; ')}`);
  }
  const conflictPolicy = params.conflictPolicy
    ? validateEnum(params.conflictPolicy, CONFLICT_POLICIES, 'conflictPolicy')
    : 'manual';
  const syncDirection = params.syncDirection
    ? validateEnum(params.syncDirection, SYNC_DIRECTIONS, 'syncDirection')
    : 'pull';

  // Credentials are encrypted BEFORE persistence — plaintext never hits the DB.
  let credentialsEncrypted: string | null = null;
  const credentialEntries = Object.entries(params.credentials ?? {}).filter(
    (entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string' && entry[1] !== ''
  );
  if (credentialEntries.length > 0) {
    credentialsEncrypted = encryptCredential(JSON.stringify(Object.fromEntries(credentialEntries)));
  }

  const row = (await db.integrationConnection.create({
    data: {
      userId: params.userId,
      orgId: params.orgId ?? null,
      connectorId: connector.id,
      name: params.name.trim(),
      status: 'draft',
      credentialsEncrypted,
      config: JSON.stringify(config),
      fieldMappings: JSON.stringify(mappings),
      conflictPolicy,
      syncDirection,
      createdBy: params.createdBy ?? params.userId,
    },
  })) as ConnectionRow;

  await writeIntegrationAudit({
    userId: params.userId,
    action: 'integration_connection_created',
    resourceId: row.id,
    details: { connectorId: connector.id, name: row.name, status: 'draft' },
  });
  return toView(row);
}

// ── Read ───────────────────────────────────────────────────────────

export async function getConnection(params: { connectionId: string; userId: string }): Promise<ConnectionView> {
  const row = await loadConnection(params.connectionId, params.userId);
  return toView(row);
}

export async function listConnections(params: { userId: string; orgId?: string | null }): Promise<ConnectionView[]> {
  const rows = (await db.integrationConnection.findMany({
    where: params.orgId ? { userId: params.userId, orgId: params.orgId } : { userId: params.userId },
    orderBy: { createdAt: 'desc' },
  })) as ConnectionRow[];
  return rows.map(toView);
}

// ── Test ───────────────────────────────────────────────────────────

export interface TestConnectionResult {
  ok: boolean;
  detail: string;
  status: string;
  connection: ConnectionView;
}

export async function testConnection(params: {
  connectionId: string;
  userId: string;
  transport: Transport;
  now?: Date;
}): Promise<TestConnectionResult> {
  const now = params.now ?? new Date();
  const connection = await loadConnection(params.connectionId, params.userId);
  if (connection.status === 'disconnected') {
    throw new Error('Connection is disconnected — its credentials were revoked. Recreate the connection to test again.');
  }
  const connector = getConnector(connection.connectorId);

  let credentials: Record<string, string> = {};
  if (connection.credentialsEncrypted) {
    try {
      credentials = safeJsonParse<Record<string, string>>(decryptCredential(connection.credentialsEncrypted), {});
    } catch {
      // Honest failure: an undecryptable credential is a failed test.
      const detail = 'Stored credentials could not be decrypted — re-enter them by recreating the connection.';
      const updatedRow = await db.integrationConnection.update({
        where: { id: connection.id },
        data: {
          lastHealth: JSON.stringify({ ok: false, checkedAt: now.toISOString(), detail }),
        },
      });
      await writeIntegrationAudit({
        userId: params.userId,
        action: 'integration_connection_tested',
        resourceId: connection.id,
        details: { ok: false, detail },
      });
      return { ok: false, detail, status: connection.status, connection: toView(updatedRow as ConnectionRow) };
    }
  }

  // testConnection returns an honest { ok, detail } — it must NEVER
  // claim success when the transport errored.
  const result: ConnectorTestResult = await connector.testConnection({
    config: safeJsonParse<Record<string, unknown>>(connection.config, {}),
    credentials,
    transport: params.transport,
  });

  const updatedRow = (await db.integrationConnection.update({
    where: { id: connection.id },
    data: {
      lastHealth: JSON.stringify({
        ok: result.ok === true,
        checkedAt: now.toISOString(),
        detail: result.detail,
      }),
      // draft → testing on the first test.
      ...(connection.status === 'draft' ? { status: 'testing' } : {}),
    },
  })) as ConnectionRow;

  await writeIntegrationAudit({
    userId: params.userId,
    action: 'integration_connection_tested',
    resourceId: connection.id,
    details: { ok: result.ok, detail: result.detail },
  });
  return { ok: result.ok, detail: result.detail, status: updatedRow.status, connection: toView(updatedRow) };
}

// ── Lifecycle transitions ───────────────────────────────────────────

export async function activateConnection(params: { connectionId: string; userId: string }): Promise<ConnectionView> {
  const connection = await loadConnection(params.connectionId, params.userId);
  if (connection.status !== 'testing') {
    throw new Error(
      `Activation requires the connection to be in status "testing" (current: "${connection.status}"). Run a connection test first.`
    );
  }
  const health = safeJsonParse<{ ok?: boolean; detail?: string }>(connection.lastHealth, {});
  if (health.ok !== true) {
    throw new Error(
      `Activation requires a passing connection test. Last test result: ${
        health.ok === false ? `failed (${health.detail ?? 'no detail recorded'})` : 'never tested'
      }. Run "Test connection" and try again once it passes.`
    );
  }
  const updatedRow = (await db.integrationConnection.update({
    where: { id: connection.id },
    data: { status: 'active' },
  })) as ConnectionRow;
  await writeIntegrationAudit({
    userId: params.userId,
    action: 'integration_connection_activated',
    resourceId: connection.id,
    details: { from: connection.status, to: 'active' },
  });
  return toView(updatedRow);
}

export async function pauseConnection(params: { connectionId: string; userId: string }): Promise<ConnectionView> {
  const connection = await loadConnection(params.connectionId, params.userId);
  if (connection.status !== 'active') {
    throw new Error(`Only active connections can be paused (current status: "${connection.status}")`);
  }
  const updatedRow = (await db.integrationConnection.update({
    where: { id: connection.id },
    data: { status: 'paused' },
  })) as ConnectionRow;
  await writeIntegrationAudit({
    userId: params.userId,
    action: 'integration_connection_paused',
    resourceId: connection.id,
    details: { from: 'active', to: 'paused' },
  });
  return toView(updatedRow);
}

export async function resumeConnection(params: { connectionId: string; userId: string }): Promise<ConnectionView> {
  const connection = await loadConnection(params.connectionId, params.userId);
  if (connection.status !== 'paused') {
    throw new Error(`Only paused connections can be resumed (current status: "${connection.status}")`);
  }
  const health = safeJsonParse<{ ok?: boolean; detail?: string }>(connection.lastHealth, {});
  if (health.ok !== true) {
    throw new Error(
      `Resuming requires the last connection test to have passed (last result: ${
        health.ok === false ? 'failed' : 'never tested'
      }). Run a passing test first.`
    );
  }
  const updatedRow = (await db.integrationConnection.update({
    where: { id: connection.id },
    data: { status: 'active' },
  })) as ConnectionRow;
  await writeIntegrationAudit({
    userId: params.userId,
    action: 'integration_connection_resumed',
    resourceId: connection.id,
    details: { from: 'paused', to: 'active' },
  });
  return toView(updatedRow);
}

/**
 * Revocation: sets status 'disconnected' and CLEARS the stored
 * credentials (set to null). After this the connection cannot test,
 * sync or resume — this is a real revocation, not just a UI state.
 */
export async function disconnectConnection(params: { connectionId: string; userId: string }): Promise<ConnectionView> {
  const connection = await loadConnection(params.connectionId, params.userId);
  if (connection.status === 'disconnected') {
    return toView(connection);
  }
  const updatedRow = (await db.integrationConnection.update({
    where: { id: connection.id },
    data: { status: 'disconnected', credentialsEncrypted: null },
  })) as ConnectionRow;
  await writeIntegrationAudit({
    userId: params.userId,
    action: 'integration_connection_disconnected',
    resourceId: connection.id,
    details: { from: connection.status, to: 'disconnected', credentialsCleared: true },
  });
  return toView(updatedRow);
}

export interface UpdateConnectionParams {
  connectionId: string;
  userId: string;
  name?: string;
  config?: Record<string, unknown>;
  fieldMappings?: FieldMapping[];
  conflictPolicy?: ConflictPolicy;
  syncDirection?: SyncDirectionOption;
  now?: Date;
}

export async function updateConnection(params: UpdateConnectionParams): Promise<ConnectionView> {
  const now = params.now ?? new Date();
  const connection = await loadConnection(params.connectionId, params.userId);
  if (connection.status === 'disconnected') {
    throw new Error('A disconnected connection cannot be updated — recreate it instead.');
  }

  const data: Record<string, unknown> = {};
  if (params.name !== undefined) {
    if (typeof params.name !== 'string' || params.name.trim() === '') {
      throw new Error('name must be a non-empty string');
    }
    if (params.name.trim().length > NAME_MAX_LENGTH) {
      throw new Error(`name must be at most ${NAME_MAX_LENGTH} characters`);
    }
    data.name = params.name.trim();
  }
  if (params.config !== undefined) {
    // Credentials are deliberately NOT updatable here — replacing them
    // requires recreating the connection (documented contract).
    const config = validateConnectorConfig(connection.connectorId, params.config);
    const changed = JSON.stringify(config) !== connection.config;
    data.config = JSON.stringify(config);
    if (changed && connection.status !== 'draft') {
      // The tested endpoint definition changed — the approval basis is
      // stale. Reset to draft so a re-test + re-activation is required.
      data.status = 'draft';
      data.lastHealth = JSON.stringify({
        ok: false,
        checkedAt: now.toISOString(),
        detail: 'Connection configuration changed — a new test is required before activation.',
      });
    }
  }
  if (params.fieldMappings !== undefined) {
    const validation = validateMappings(params.fieldMappings);
    if (!validation.valid) {
      throw new Error(`Invalid field mappings: ${validation.errors.join('; ')}`);
    }
    data.fieldMappings = JSON.stringify(params.fieldMappings);
  }
  if (params.conflictPolicy !== undefined) {
    data.conflictPolicy = validateEnum(params.conflictPolicy, CONFLICT_POLICIES, 'conflictPolicy');
  }
  if (params.syncDirection !== undefined) {
    data.syncDirection = validateEnum(params.syncDirection, SYNC_DIRECTIONS, 'syncDirection');
  }
  if (Object.keys(data).length === 0) {
    return toView(connection);
  }

  const updatedRow = (await db.integrationConnection.update({
    where: { id: connection.id },
    data,
  })) as ConnectionRow;
  await writeIntegrationAudit({
    userId: params.userId,
    action: 'integration_connection_updated',
    resourceId: connection.id,
    details: { fields: Object.keys(data), statusReset: data.status === 'draft' ? true : undefined },
  });
  return toView(updatedRow);
}

/**
 * Hard delete after revocation. Loads with the tenant guard, disconnects
 * (clearing credentials) if needed, then deletes the row. Cascading
 * sync history is intentionally preserved for auditability unless
 * `deleteRuns` is set.
 */
export async function deleteConnection(params: { connectionId: string; userId: string }): Promise<void> {
  const connection = await loadConnection(params.connectionId, params.userId);
  if (connection.status !== 'disconnected') {
    await disconnectConnection({ connectionId: connection.id, userId: params.userId });
  }
  await db.integrationConnection.delete({ where: { id: connection.id } });
  await writeIntegrationAudit({
    userId: params.userId,
    action: 'integration_connection_deleted',
    resourceId: connection.id,
    details: { name: connection.name, connectorId: connection.connectorId },
  });
}
