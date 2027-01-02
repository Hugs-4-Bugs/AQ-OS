// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — PostgreSQL Migration Readiness (mandate §20)
//
// STATIC, DATABASE-FREE portability analysis of the SQLite-based
// Prisma schema. Used by:
//   - tests/unit/postgres-migration-readiness.test.ts (vitest gate)
//   - scripts/pg/validate-postgres-migration.mjs (operator script)
//
// This module NEVER opens a database, NEVER writes to prisma/, and
// NEVER modifies connection settings. Live verification against a
// disposable PostgreSQL is an EXTERNAL_DEPENDENCY (see the runbook:
// docs/operations/POSTGRESQL-MIGRATION-RUNBOOK.md).
// ═══════════════════════════════════════════════════════════════════

// ─── Data-type mapping: Prisma (SQLite) → PostgreSQL DDL ──────────

export interface PgTypeMapping {
  prismaType: string;
  /** PostgreSQL DDL type produced by Prisma for postgresql provider. */
  pgType: string;
  /** What changes for stored data during backfill. */
  backfillNote: string;
}

/**
 * Mapping of every Prisma scalar type USED in prisma/schema.prisma to
 * its PostgreSQL representation, with the data conversion required.
 * Types NOT in this map are not portable without a schema decision
 * (and none are used today — the test enforces this).
 */
export const SQLITE_TO_PG_TYPE_MAP: Readonly<Record<string, PgTypeMapping>> = {
  String: {
    prismaType: 'String',
    pgType: 'TEXT',
    backfillNote: 'Direct copy (UTF-8). Verify column length expectations; SQLite TEXT is unbounded, TEXT in PG is too.',
  },
  DateTime: {
    prismaType: 'DateTime',
    pgType: 'TIMESTAMP(3)',
    backfillNote: 'SQLite stores ISO-8601 strings; PG stores native timestamps. The migration loader converts; verify timezone assumptions (all stored values are UTC ISO strings).',
  },
  Boolean: {
    prismaType: 'Boolean',
    pgType: 'BOOLEAN',
    backfillNote: 'SQLite stores 0/1 integers; PG uses true/false. The loader (or the boolean-typed export mode) must convert; spot-check every boolean column after backfill.',
  },
  Int: {
    prismaType: 'Int',
    pgType: 'INTEGER',
    backfillNote: 'Direct copy. INTEGER PRIMARY KEY columns that relied on SQLite rowid/AUTOINCREMENT must have their PG sequence re-synced with setval() after backfill.',
  },
  Float: {
    prismaType: 'Float',
    pgType: 'DOUBLE PRECISION',
    backfillNote: 'Direct copy (both 64-bit IEEE-754). Financial values keep their existing precision caveats — no rounding change.',
  },
  Json: {
    prismaType: 'Json',
    pgType: 'JSONB',
    backfillNote: 'SQLite stores JSON as TEXT; PG JSONB is binary. The loader inserts the JSON text; PG parses it. Validate with jsonb_typeof() per column afterwards.',
  },
  BigInt: {
    prismaType: 'BigInt',
    pgType: 'BIGINT',
    backfillNote: 'Direct copy; JS consumers already use BigInt.',
  },
};

/** Prisma scalar types that have an explicit mapping. */
export const PORTABLE_PRISMA_TYPES = Object.keys(SQLITE_TO_PG_TYPE_MAP);

// ─── Schema parsing (static, read-only) ───────────────────────────

export interface SchemaTypeScan {
  /** Distinct Prisma scalar types found in field declarations. */
  fieldTypes: string[];
  /** Field declarations using a type with NO mapping (portability blockers). */
  unmappedTypes: string[];
  /** Number of `model` blocks found. */
  modelCount: number;
}

/** Extract the distinct scalar types used in a Prisma schema text. */
export function scanPrismaFieldTypes(schemaText: string): SchemaTypeScan {
  const modelMatches = schemaText.match(/^model\s+\w+/gm) ?? [];
  // Field declarations look like: `  fieldName  String?  @id ...`
  const fieldRegex = /^\s{2,}[A-Za-z_]\w*\s+(String|Int|Float|Boolean|DateTime|Json|BigInt|Decimal|Bytes)\??\s/mg;
  const types = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = fieldRegex.exec(schemaText)) !== null) {
    types.add(match[1]);
  }
  const fieldTypes = [...types].sort();
  return {
    fieldTypes,
    unmappedTypes: fieldTypes.filter((t) => !(t in SQLITE_TO_PG_TYPE_MAP)),
    modelCount: modelMatches.length,
  };
}

// ─── PostgreSQL schema derivation (pure text transform) ──────────

export interface PgSchemaDerivation {
  /** The schema text with provider swapped to postgresql (+directUrl). */
  text: string;
  /** Non-fatal notes about the transformation. */
  warnings: string[];
}

/**
 * Derive a PostgreSQL flavor of the schema WITHOUT touching the file:
 *   - `provider = "sqlite"` → `provider = "postgresql"`
 *   - append `directUrl = env("DIRECT_URL")` for pooled connections
 *     (Supabase/PgBouncer; harmless when unset in single-connection use).
 */
export function derivePostgresSchemaText(sqliteSchemaText: string): PgSchemaDerivation {
  const warnings: string[] = [];
  let text = sqliteSchemaText.replace(
    /provider\s*=\s*"sqlite"/,
    'provider = "postgresql"'
  );
  if (text === sqliteSchemaText) {
    warnings.push('No `provider = "sqlite"` literal found — datasource block may have changed shape.');
  }
  if (!/directUrl\s*=/.test(text)) {
    text = text.replace(
      /(datasource\s+db\s*\{[^}]*)\}/,
      '$1  directUrl = env("DIRECT_URL")\n}'
    );
    warnings.push('Added directUrl = env("DIRECT_URL") for pooled deployments. Set it (or ignore) per the runbook.');
  }
  return { text, warnings };
}

// ─── SQLite-specific raw SQL inventory ────────────────────────────

/** Tokens that only exist in the SQLite dialect. */
export const SQLITE_ONLY_SQL_TOKENS = [
  'PRAGMA',
  'sqlite_master',
  'AUTOINCREMENT',
  'julianday',
  'strftime(',
  'randomblob',
  'ATTACH DATABASE',
] as const;

/**
 * Known code sites containing SQLite-specific raw SQL, with the
 * PostgreSQL equivalent for each. The readiness test asserts this
 * inventory stays accurate (files exist and still contain the token),
 * so a new SQLite-ism cannot appear without the inventory being
 * updated — and the runbook teaching operators what changes.
 */
export const SQLITE_SPECIFIC_CODE_SITES: ReadonlyArray<{
  file: string;
  what: string;
  sqliteSyntax: string;
  postgresEquivalent: string;
}> = [
  {
    file: 'src/lib/performance/db-optimizer.ts',
    what: 'Maintenance endpoints: PRAGMA optimize, ANALYZE, PRAGMA wal_checkpoint(TRUNCATE), EXPLAIN QUERY PLAN introspection.',
    sqliteSyntax: 'PRAGMA optimize / wal_checkpoint',
    postgresEquivalent: 'VACUUM (ANALYZE); autovacuum handles routine reclaim; no WAL checkpoint concept (PG WAL is always on).',
  },
  {
    file: 'src/app/api/health/database/route.ts',
    what: 'Health route: table count via sqlite_master, page_count/PRAGMA page_size, cache size and index introspection.',
    sqliteSyntax: 'sqlite_master / PRAGMA page_count',
    postgresEquivalent: 'information_schema.tables / pg_database_size(), pg_stat_user_tables; page-size queries are meaningless in PG.',
  },
  {
    file: 'src/lib/admin-operations-service.ts',
    what: 'Admin DB diagnostics: SQLite-specific $queryRawUnsafe returning BigInt rows.',
    sqliteSyntax: 'SQLite $queryRawUnsafe diagnostics query',
    postgresEquivalent: 'Same $queryRaw works on the PG dialect; re-check BigInt/driver return shapes.',
  },
  {
    file: 'src/lib/db.ts',
    what: 'Monitor classifies PRAGMA statements (SQLite-only operation class).',
    sqliteSyntax: "trimmed.startsWith('PRAGMA')",
    postgresEquivalent: 'No PRAGMA statements exist on PG; the classifier branch becomes dead but harmless.',
  },
  {
    file: 'scripts/migrate-to-postgresql.sh',
    what: 'Phase-L9 operator script: in-place schema provider swap + dump/load migration. NOTE: it edits prisma/schema.prisma in place (step 3) — owner approval required before use; prefer the non-destructive temp-schema flow in the runbook.',
    sqliteSyntax: 'sqlite3 .dump / INSERT loader',
    postgresEquivalent: 'The script itself targets PG; see POSTGRESQL-MIGRATION-RUNBOOK.md for the validated flow.',
  },
];

/** Scan source text for SQLite-dialect tokens. */
export function findSqliteOnlySyntax(
  sourceText: string
): Array<{ token: string; line: number; lineText: string }> {
  const findings: Array<{ token: string; line: number; lineText: string }> = [];
  const lines = sourceText.split('\n');
  lines.forEach((lineText, i) => {
    for (const token of SQLITE_ONLY_SQL_TOKENS) {
      if (lineText.includes(token)) {
        findings.push({ token, line: i + 1, lineText: lineText.trim() });
      }
    }
  });
  return findings;
}

/**
 * The production (PostgreSQL) schema artifact.
 * prisma/schema.production.prisma is a GENERATED derivation of the
 * canonical SQLite schema: PRODUCTION_SCHEMA_PREAMBLE +
 * derivePostgresSchemaText(<prisma/schema.prisma>).text.
 *
 * Parity (every model, postgres provider, directUrl) is enforced by
 * tests/unit/postgres-migration-readiness.test.ts — the artifact can
 * never silently drift stale again. To regenerate after changing the
 * canonical schema, re-run that derivation (see
 * scripts/pg/validate-postgres-migration.mjs and the runbook).
 */
export const PRODUCTION_SCHEMA_ARTIFACT = {
  file: 'prisma/schema.production.prisma',
} as const;

/**
 * Header prepended to the derived schema text when writing the
 * production artifact. Single source of truth: the parity test
 * asserts the artifact equals PREAMBLE + derivation, so editing the
 * artifact by hand fails the gate.
 */
export const PRODUCTION_SCHEMA_PREAMBLE = `// Production Schema — PostgreSQL (Supabase)
// GENERATED artifact — do NOT hand-edit. Derived from prisma/schema.prisma
// via derivePostgresSchemaText() (src/lib/postgres-readiness.ts); parity with
// the canonical schema (every model, postgres provider, directUrl) is enforced
// by tests/unit/postgres-migration-readiness.test.ts.
// To use: DATABASE_URL="postgresql://..." npx prisma db push --schema=prisma/schema.production.prisma

`;
