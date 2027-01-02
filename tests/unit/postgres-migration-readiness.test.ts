// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: PostgreSQL Migration Readiness (§20)
//
// DATABASE-FREE portability gate. It:
//   1. statically verifies the canonical schema's types all have a
//      PostgreSQL mapping (no unmapped Prisma types),
//   2. derives a postgres-provider schema WITHOUT touching prisma/
//      (pure in-memory transform into a temp dir),
//   3. generates PostgreSQL DDL from that temp schema via the Prisma
//      CLI (`migrate diff --from-empty --to-schema-datamodel --script`
//      — a pure schema transformation, NO database connection),
//   4. asserts the DDL creates every model with PG-native types and
//      contains no SQLite-only syntax,
//   5. asserts the SQLite-specific code inventory stays accurate.
//
// Live verification against a disposable PostgreSQL is EXTERNAL_
// DEPENDENCY — see scripts/pg/validate-postgres-migration.mjs and
// docs/operations/POSTGRESQL-MIGRATION-RUNBOOK.md.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect } from 'vitest';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { execFileSync } from 'child_process';
import {
  SQLITE_TO_PG_TYPE_MAP,
  scanPrismaFieldTypes,
  derivePostgresSchemaText,
  findSqliteOnlySyntax,
  SQLITE_SPECIFIC_CODE_SITES,
  SQLITE_ONLY_SQL_TOKENS,
  PRODUCTION_SCHEMA_ARTIFACT,
  PRODUCTION_SCHEMA_PREAMBLE,
} from '@/lib/postgres-readiness';

const PROJECT_ROOT = resolve(__dirname, '../..');
const CANONICAL_SCHEMA_PATH = join(PROJECT_ROOT, 'prisma', 'schema.prisma');
const PRISMA_BIN = join(PROJECT_ROOT, 'node_modules', '.bin', 'prisma');

const schemaText = readFileSync(CANONICAL_SCHEMA_PATH, 'utf8');
const scan = scanPrismaFieldTypes(schemaText);

// ─── 1. Static type portability ───────────────────────────────────

describe('schema type portability (static)', () => {
  it('the canonical schema is still SQLite-provider (untouched by this work)', () => {
    expect(schemaText).toMatch(/provider\s*=\s*"sqlite"/);
    expect(schemaText).not.toMatch(/provider\s*=\s*"postgresql"/);
  });

  it('every Prisma scalar type used in the schema has a PostgreSQL mapping', () => {
    expect(scan.unmappedTypes).toEqual([]);
    expect(scan.fieldTypes.length).toBeGreaterThan(0);
  });

  it('the type map documents a PG DDL type for every used type', () => {
    for (const type of scan.fieldTypes) {
      expect(SQLITE_TO_PG_TYPE_MAP[type]).toBeDefined();
      expect(SQLITE_TO_PG_TYPE_MAP[type].pgType).toMatch(/[A-Z]/);
      expect(SQLITE_TO_PG_TYPE_MAP[type].backfillNote.length).toBeGreaterThan(10);
    }
  });

  it('finds the expected number of models (177 as of this gate)', () => {
    // Guard: if models are added, this test reminds the operator to
    // re-run the DDL generation gate below (which derives everything
    // dynamically anyway).
    expect(scan.modelCount).toBeGreaterThanOrEqual(177);
  });
});

// ─── 2. PostgreSQL DDL generation (Prisma CLI, NO database) ────────

describe('PostgreSQL DDL generation', () => {
  const tmpDir = join(tmpdir(), `aqos-pg-readiness-${Date.now()}`);
  let pgDdl = '';

  it('derives a postgres-provider schema WITHOUT modifying prisma/schema.prisma', () => {
    const derivation = derivePostgresSchemaText(schemaText);
    expect(derivation.text).toMatch(/provider\s*=\s*"postgresql"/);
    expect(derivation.text).toMatch(/directUrl\s*=\s*env\("DIRECT_URL"\)/);
    // The original file on disk is untouched:
    expect(readFileSync(CANONICAL_SCHEMA_PATH, 'utf8')).toMatch(/provider\s*=\s*"sqlite"/);

    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(join(tmpDir, 'schema.pg.prisma'), derivation.text, 'utf8');
  });

  it('generates valid PostgreSQL DDL for every model (Prisma migrate diff, no DB)', () => {
    // `prisma migrate diff --from-empty --to-schema-datamodel` is a
    // pure schema→DDL transformation: it never connects to a database.
    pgDdl = execFileSync(
      PRISMA_BIN,
      [
        'migrate', 'diff',
        '--from-empty',
        '--to-schema-datamodel', join(tmpDir, 'schema.pg.prisma'),
        '--script',
      ],
      { encoding: 'utf8', timeout: 120_000 }
    );
    expect(pgDdl.length).toBeGreaterThan(1000);
  });

  it('the DDL creates a table for EVERY model in the canonical schema', () => {
    const createTableCount = (pgDdl.match(/CREATE TABLE/g) ?? []).length;
    expect(createTableCount).toBe(scan.modelCount);
  });

  it('the DDL uses PostgreSQL-native types and contains NO SQLite-only syntax', () => {
    // PG-native types present:
    expect(pgDdl).toContain('TEXT NOT NULL');
    expect(pgDdl).toContain('TIMESTAMP(3)');
    expect(pgDdl).toContain('BOOLEAN');
    expect(pgDdl).toContain('INTEGER');
    expect(pgDdl).toContain('DOUBLE PRECISION');
    expect(pgDdl).toContain('JSONB');

    // SQLite-isms absent:
    for (const token of SQLITE_ONLY_SQL_TOKENS) {
      expect(pgDdl.includes(token)).toBe(false);
    }
    expect(pgDdl).not.toMatch(/AUTOINCREMENT/);
    expect(pgDdl).not.toMatch(/`\w+`/); // no SQLite backtick quoting
  });

  it('the DDL preserves unique constraints and indexes', () => {
    expect((pgDdl.match(/CREATE UNIQUE INDEX/g) ?? []).length).toBeGreaterThan(50);
    expect((pgDdl.match(/CREATE INDEX/g) ?? []).length).toBeGreaterThan(100);
    // Foreign keys are declared (PG enforces them; SQLite may not have).
    expect((pgDdl.match(/FOREIGN KEY/g) ?? []).length).toBeGreaterThan(100);
  });

  it('cleans up the temp artifacts', () => {
    rmSync(tmpDir, { recursive: true, force: true });
  });
});

// ─── 3. SQLite-specific code inventory accuracy ────────────────────

describe('SQLite-specific code inventory', () => {
  it('every inventory site exists and still contains SQLite-specific syntax', () => {
    for (const site of SQLITE_SPECIFIC_CODE_SITES) {
      const filePath = join(PROJECT_ROOT, site.file);
      let contents = '';
      expect(() => {
        contents = readFileSync(filePath, 'utf8');
      }, `inventory file missing: ${site.file}`).not.toThrow();

      const isBash = site.file.endsWith('.sh');
      const found = findSqliteOnlySyntax(contents).length > 0 ||
        (isBash && /sqlite3|sqlite/i.test(contents)) ||
        /PRAGMA|sqlite_master|\$queryRawUnsafe/.test(contents);
      expect(found, `${site.file} no longer contains SQLite-specific syntax — update SQLITE_SPECIFIC_CODE_SITES and the runbook`).toBe(true);
    }
  });

  it('the production schema artifact is in FULL parity with the canonical schema (regenerated, never stale)', () => {
    const productionText = readFileSync(
      join(PROJECT_ROOT, PRODUCTION_SCHEMA_ARTIFACT.file),
      'utf8'
    );
    // Byte-exact derivation: preamble + provider-swapped canonical text.
    const expected = PRODUCTION_SCHEMA_PREAMBLE + derivePostgresSchemaText(schemaText).text;
    expect(productionText).toBe(expected);
    // Parity invariants (redundant with byte-exactness, but they make
    // failures readable if the derivation ever changes shape):
    const productionModels = (productionText.match(/^model\s+\w+/gm) ?? []).length;
    expect(productionModels).toBe(scan.modelCount);
    expect(productionText).toMatch(/provider\s*=\s*"postgresql"/);
    expect(productionText).toMatch(/directUrl\s*=\s*env\("DIRECT_URL"\)/);
  });
});

// ─── 4. Derivation purity ─────────────────────────────────────────

describe('derivePostgresSchemaText', () => {
  it('is a pure function — repeated derivation is stable', () => {
    const a = derivePostgresSchemaText(schemaText);
    const b = derivePostgresSchemaText(schemaText);
    expect(a.text).toBe(b.text);
  });

  it('reports a warning when the provider literal is absent', () => {
    const result = derivePostgresSchemaText('model X { id String @id }');
    expect(result.warnings.some((w) => w.includes('provider'))).toBe(true);
  });

  it('does not double-add directUrl on re-derivation', () => {
    const once = derivePostgresSchemaText(schemaText);
    const twice = derivePostgresSchemaText(once.text);
    expect((twice.text.match(/directUrl/g) ?? []).length).toBe((once.text.match(/directUrl/g) ?? []).length);
  });
});
