// ═══════════════════════════════════════════════════════════════════
// NEW-12 Unit Tests — Data Inventory integrity
//
// Verifies the machine-readable inventory against the REAL generated
// Prisma client (DMMF). No database connection is needed: integrity is
// a pure metadata comparison. Sabotage tests prove that invented
// models/fields/paths FAIL integrity instead of shipping false claims.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  DATA_INVENTORY,
  verifyInventoryIntegrity,
  summarizeInventoryByCategory,
  type DataInventoryEntry,
} from '@/lib/security/data-inventory';

describe('NEW-12 data inventory — schema truthfulness', () => {
  it('integrity passes against the real generated Prisma client', () => {
    const result = verifyInventoryIntegrity();
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('every inventory modelName exists in the Prisma DMMF', () => {
    const modelNames = new Set(
      Prisma.dmmf.datamodel.models.map((m: { name: string }) => m.name),
    );
    for (const entry of DATA_INVENTORY) {
      expect(modelNames.has(entry.modelName)).toBe(true);
    }
  });

  it('has no duplicate entry ids', () => {
    const ids = DATA_INVENTORY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('every entry has a non-empty deletionPath and exportPath', () => {
    for (const entry of DATA_INVENTORY) {
      expect(entry.deletionPath.trim().length).toBeGreaterThan(0);
      expect(entry.exportPath.trim().length).toBeGreaterThan(0);
    }
  });

  it('every declared field exists on its declared model (DMMF field check)', () => {
    const models = new Map<string, Set<string>>();
    for (const model of Prisma.dmmf.datamodel.models) {
      models.set(
        model.name,
        new Set(model.fields.map((f) => f.name)),
      );
    }
    for (const entry of DATA_INVENTORY) {
      const fields = models.get(entry.modelName);
      expect(fields, `model ${entry.modelName} should exist`).toBeDefined();
      for (const field of entry.fields) {
        expect(fields!.has(field.name), `${entry.modelName}.${field.name}`).toBe(true);
      }
    }
  });

  it('covers the core models required by the NEW-12 scope', () => {
    const modelNames = new Set(DATA_INVENTORY.map((e) => e.modelName));
    const required = [
      'User',
      'Organization',
      'Lead',
      'Communication',
      'Meeting',
      'ApiKey',
      'UserAIProvider',
      'EmailVerification',
      'EmailSuppression',
      'SocialDraft',
      'AuditLog',
      'UserSession',
      'Subscription',
      'CreditsLedger',
    ];
    for (const requiredModel of required) {
      expect(modelNames.has(requiredModel), `inventory should cover ${requiredModel}`).toBe(true);
    }
  });

  it('identifies sensitive credential fields honestly', () => {
    const byModel = new Map(DATA_INVENTORY.map((e) => [e.modelName, e]));
    const aiProvider = byModel.get('UserAIProvider')!;
    const encrypted = aiProvider.fields.find((f) => f.name === 'encryptedCredential');
    expect(encrypted?.classification).toBe('sensitive');

    const apiKey = byModel.get('ApiKey')!;
    expect(apiKey.fields.find((f) => f.name === 'keyHash')?.classification).toBe('sensitive');

    const user = byModel.get('User')!;
    expect(user.fields.find((f) => f.name === 'passwordHash')?.classification).toBe('sensitive');
    expect(user.fields.find((f) => f.name === 'email')?.classification).toBe('pii_direct');
  });

  it('states application-level encryption only for actually-encrypted credential stores', () => {
    const applicationLevel = DATA_INVENTORY.filter(
      (e) => e.encryptionAtRest === 'application-level (AES-256-GCM for credential columns)',
    ).map((e) => e.modelName);
    expect(applicationLevel).toContain('UserAIProvider');
    expect(applicationLevel).toContain('EmailAccount');
    expect(applicationLevel).toContain('GoogleCalendarToken');
    // AuditLog and financial models must NOT claim application-level encryption.
    expect(applicationLevel).not.toContain('AuditLog');
    expect(applicationLevel).not.toContain('CreditsLedger');
  });

  it('documents the audit log as protected (never deleted)', () => {
    const auditEntry = DATA_INVENTORY.find((e) => e.modelName === 'AuditLog')!;
    expect(auditEntry.deletionPath).toMatch(/none/i);
    expect(auditEntry.retention.policy).toMatch(/PROTECTED/i);
  });

  it('summarizes categories with counts that add up', () => {
    const summary = summarizeInventoryByCategory();
    const total = Object.values(summary).reduce((a, b) => a + b, 0);
    expect(total).toBe(
      DATA_INVENTORY.reduce((acc, entry) => acc + entry.categories.length, 0),
    );
    expect(summary.pii).toBeGreaterThan(0);
    expect(summary.credentials).toBeGreaterThan(0);
    expect(summary.financial).toBeGreaterThan(0);
  });
});

describe('NEW-12 data inventory — sabotage tests (integrity must FAIL)', () => {
  function pushFakeEntry(entry: Partial<DataInventoryEntry>): void {
    DATA_INVENTORY.push({
      id: 'sabotage-entry',
      modelName: 'User',
      categories: ['pii'],
      fields: [],
      purpose: 'sabotage test entry',
      retention: { policy: 'test', controller: 'test' },
      encryptionAtRest: 'not-required (non-sensitive)',
      deletionPath: 'test',
      exportPath: 'test',
      ...entry,
    });
  }

  it('rejects an invented Prisma model', () => {
    pushFakeEntry({ id: 'fake-model', modelName: 'DefinitelyNotAModel' });
    const result = verifyInventoryIntegrity();
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('DefinitelyNotAModel');
    expect(result.errors.join(' ')).toMatch(/does not exist in the Prisma schema/);
    DATA_INVENTORY.pop();
  });

  it('rejects an invented field on a real model', () => {
    pushFakeEntry({ id: 'fake-field', modelName: 'User', fields: [{ name: 'notARealField', classification: 'internal' }] });
    const result = verifyInventoryIntegrity();
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/notARealField/);
    DATA_INVENTORY.pop();
  });

  it('rejects duplicate ids', () => {
    pushFakeEntry({ id: 'user-account' }); // duplicates an existing id
    const result = verifyInventoryIntegrity();
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/Duplicate inventory id: user-account/);
    DATA_INVENTORY.pop();
  });

  it('rejects an empty deletionPath', () => {
    pushFakeEntry({ id: 'empty-deletion', deletionPath: '   ' });
    const result = verifyInventoryIntegrity();
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/deletionPath must be non-empty/);
    DATA_INVENTORY.pop();
  });

  it('rejects an empty exportPath', () => {
    pushFakeEntry({ id: 'empty-export', exportPath: '' });
    const result = verifyInventoryIntegrity();
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/exportPath must be non-empty/);
    DATA_INVENTORY.pop();
  });

  it('integrity recovers after sabotage entries are removed', () => {
    pushFakeEntry({ id: 'temporary-bad', modelName: 'NopeModel' });
    expect(verifyInventoryIntegrity().ok).toBe(false);
    DATA_INVENTORY.pop();
    expect(verifyInventoryIntegrity().ok).toBe(true);
  });
});
