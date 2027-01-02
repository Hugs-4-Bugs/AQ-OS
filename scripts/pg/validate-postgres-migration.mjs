#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — PostgreSQL Migration Validation Script (mandate §20)
//
// Validates SQLite → PostgreSQL migration readiness in three phases:
//
//   Phase A (always, no database):
//     - static schema portability check (all Prisma types map to PG)
//     - generates PostgreSQL DDL from prisma/schema.prisma via
//       `prisma migrate diff --from-empty --to-schema-datamodel`
//       (pure schema transformation — NO database connection)
//
//   Phase B (EXTERNAL_DEPENDENCY — requires POSTGRES_VALIDATION_URL):
//     Applies the generated schema to a DISPOSABLE PostgreSQL and
//     verifies the applied state equals the desired schema. The URL
//     MUST point at a throwaway database (docker run postgres / CI
//     service container). It must NEVER point at production.
//
//   Phase C (optional, --source-sqlite PATH):
//     Read-only row-count report from the source SQLite file
//     (node:sqlite opened in read-only mode) to feed the runbook's
//     reconciliation step. Compare against PG counts with psql or the
//     generated SQL in the runbook.
//
// This script NEVER touches db/*.db in write mode, NEVER modifies
// prisma/schema.prisma, and NEVER edits connection settings.
//
// Usage:
//   node scripts/pg/validate-postgres-migration.mjs
//   POSTGRES_VALIDATION_URL=postgres://user:pass@localhost:5432/disposable_db \
//     node scripts/pg/validate-postgres-migration.mjs
//   node scripts/pg/validate-postgres-migration.mjs --source-sqlite db/custom.db
// ═══════════════════════════════════════════════════════════════════

import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CANONICAL_SCHEMA = join(PROJECT_ROOT, 'prisma', 'schema.prisma');
const PRISMA_BIN = join(PROJECT_ROOT, 'node_modules', '.bin', 'prisma');

const args = process.argv.slice(2);
const sourceSqliteArg = args.includes('--source-sqlite')
  ? args[args.indexOf('--source-sqlite') + 1]
  : null;

let failures = 0;
function ok(message) { console.log(`  ✔ ${message}`); }
function fail(message) { failures += 1; console.error(`  ✘ ${message}`); }
function section(title) { console.log(`\n━━━ ${title} ━━━`); }

console.log('AcquisitionOS — PostgreSQL migration validation');
console.log(`Project root: ${PROJECT_ROOT}`);

// ─── Phase A: static portability (no database) ─────────────────────

section('Phase A — static schema portability (no database)');

const schemaText = readFileSync(CANONICAL_SCHEMA, 'utf8');

if (/provider\s*=\s*"sqlite"/.test(schemaText)) {
  ok('Canonical schema is SQLite-provider (untouched — correct for this validation)');
} else {
  fail('Canonical schema provider is not "sqlite" — investigate before running this script');
}

// Collect distinct scalar types used in field declarations.
const fieldRegex = /^\s{2,}[A-Za-z_]\w*\s+(String|Int|Float|Boolean|DateTime|Json|BigInt|Decimal|Bytes)\??\s/mg;
const types = new Set();
for (const m of schemaText.matchAll(fieldRegex)) types.add(m[1]);
const portable = new Set(['String', 'Int', 'Float', 'Boolean', 'DateTime', 'Json', 'BigInt']);
const unmapped = [...types].filter((t) => !portable.has(t));
if (unmapped.length === 0) {
  ok(`All ${types.size} distinct Prisma types used (${[...types].sort().join(', ')}) have PostgreSQL mappings`);
} else {
  fail(`Unmapped Prisma types (need a mapping decision): ${unmapped.join(', ')}`);
}

const modelCount = (schemaText.match(/^model\s+\w+/gm) ?? []).length;
ok(`Models in canonical schema: ${modelCount}`);

// Derive the postgres flavor (pure text transform — the file is never written back).
let pgSchema = schemaText.replace(/provider\s*=\s*"sqlite"/, 'provider = "postgresql"');
if (!/directUrl\s*=/.test(pgSchema)) {
  pgSchema = pgSchema.replace(/(datasource\s+db\s*\{[^}]*)\}/, '$1  directUrl = env("DIRECT_URL")\n}');
}

const tmpDir = join(tmpdir(), `aqos-pg-validate-${Date.now()}`);
mkdirSync(tmpDir, { recursive: true });
const tmpSchemaPath = join(tmpDir, 'schema.pg.prisma');
writeFileSync(tmpSchemaPath, pgSchema, 'utf8');

let pgDdl = '';
try {
  pgDdl = execFileSync(
    PRISMA_BIN,
    ['migrate', 'diff', '--from-empty', '--to-schema-datamodel', tmpSchemaPath, '--script'],
    { encoding: 'utf8', timeout: 120_000 }
  );
  const createTableCount = (pgDdl.match(/CREATE TABLE/g) ?? []).length;
  if (createTableCount === modelCount) {
    ok(`Generated PostgreSQL DDL with CREATE TABLE for all ${modelCount} models (no database touched)`);
  } else {
    fail(`DDL creates ${createTableCount} tables but schema has ${modelCount} models`);
  }
  for (const pgType of ['TIMESTAMP(3)', 'BOOLEAN', 'DOUBLE PRECISION', 'JSONB']) {
    if (pgDdl.includes(pgType)) ok(`DDL uses PostgreSQL-native ${pgType}`);
    else fail(`DDL does not contain ${pgType}`);
  }
  for (const sqliteIsm of ['AUTOINCREMENT', 'sqlite_master', 'PRAGMA']) {
    if (pgDdl.includes(sqliteIsm)) fail(`DDL contains SQLite-only syntax: ${sqliteIsm}`);
  }
} catch (error) {
  fail(`Prisma DDL generation failed: ${error.message}`);
}

// ─── Phase B: disposable PostgreSQL application (EXTERNAL_DEPENDENCY) ─

section('Phase B — disposable PostgreSQL application');

const pgUrl = process.env.POSTGRES_VALIDATION_URL;
if (!pgUrl) {
  console.log('  ⚠ SKIPPED — EXTERNAL_DEPENDENCY: POSTGRES_VALIDATION_URL is not set.');
  console.log('    To validate against a disposable PostgreSQL:');
  console.log('      docker run -d --name aqos-pg-validate -e POSTGRES_PASSWORD=test -p 5433:5432 postgres:16');
  console.log('      POSTGRES_VALIDATION_URL=postgres://postgres:test@localhost:5433/postgres \\');
  console.log('        node scripts/pg/validate-postgres-migration.mjs');
  console.log('    Live verification status: EXTERNAL_DEPENDENCY (not performed in this environment).');
} else {
  if (pgUrl.includes('localhost') || pgUrl.includes('127.0.0.1') || process.env.AQOS_PG_VALIDATE_CONFIRM === 'yes') {
    try {
      console.log('  Applying generated schema to the disposable database (prisma db push --skip-generate)…');
      execFileSync(
        PRISMA_BIN,
        ['db', 'push', '--schema', tmpSchemaPath, '--skip-generate'],
        { encoding: 'utf8', timeout: 300_000, env: { ...process.env, DATABASE_URL: pgUrl, DIRECT_URL: pgUrl } }
      );
      ok('Schema applied to the disposable PostgreSQL');

      // Verify the applied state matches the desired schema: the diff
      // from the live database to the schema must be EMPTY.
      const residual = execFileSync(
        PRISMA_BIN,
        ['migrate', 'diff', '--from-url', pgUrl, '--to-schema-datamodel', tmpSchemaPath, '--script'],
        { encoding: 'utf8', timeout: 120_000 }
      );
      const hasStatements = /CREATE|ALTER|DROP/.test(residual);
      if (!hasStatements) {
        ok('Applied schema matches the desired schema exactly (empty residual diff)');
      } else {
        fail('Residual diff between the database and the schema is non-empty:\n' + residual);
      }
    } catch (error) {
      fail(`Disposable PostgreSQL validation failed: ${error.message}`);
    } finally {
      console.log('  Reminder: tear down the disposable database (docker rm -f aqos-pg-validate).');
    }
  } else {
    fail('Refusing to run against a non-localhost PostgreSQL without AQOS_PG_VALIDATE_CONFIRM=yes (safety guard for production).');
  }
}

// ─── Phase C: source row-count report (read-only) ─────────────────

section('Phase C — source row counts (read-only reconciliation input)');

if (sourceSqliteArg) {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    // READ-ONLY open — the source database is never mutated.
    const db = new DatabaseSync(sourceSqliteArg, { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    console.log(`  Source database: ${sourceSqliteArg} (${tables.length} tables, READ-ONLY)`);
    const counts = {};
    for (const { name } of tables) {
      try {
        counts[name] = db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n;
      } catch { counts[name] = 'error'; }
    }
    const reportPath = join(tmpDir, 'expected-row-counts.json');
    writeFileSync(reportPath, JSON.stringify(counts, null, 2), 'utf8');
    console.log(`  ✔ Row-count report written to ${reportPath}`);
    console.log('    Non-empty tables (feed the runbook reconciliation step):');
    for (const [name, n] of Object.entries(counts)) {
      if (n > 0) console.log(`      ${name}: ${n}`);
    }
    db.close();
  } catch (error) {
    fail(`Could not read source SQLite (${sourceSqliteArg}): ${error.message}`);
  }
} else {
  console.log('  ⚠ SKIPPED — pass --source-sqlite <path> for the read-only row-count report.');
}

rmSync(tmpDir, { recursive: true, force: true });

// ─── Summary ───────────────────────────────────────────────────────

console.log('\n━━━ Summary ━━━');
if (failures === 0) {
  console.log('✔ All executed validation phases passed.');
  console.log('  Static portability: VERIFIED (no database).');
  console.log(`  Disposable PostgreSQL application: ${pgUrl ? 'VERIFIED' : 'EXTERNAL_DEPENDENCY (not run — POSTGRES_VALIDATION_URL unset)'}.`);
  console.log('  End-to-end data migration: NOT CLAIMED — requires the runbook cutover (docs/operations/POSTGRESQL-MIGRATION-RUNBOOK.md).');
  process.exit(0);
} else {
  console.error(`✘ ${failures} validation failure(s). Do NOT proceed with migration.`);
  process.exit(1);
}
