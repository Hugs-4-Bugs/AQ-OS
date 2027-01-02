# PostgreSQL Migration Runbook — SQLite → PostgreSQL (Mandate §20)

**Status:** Architecture + operational readiness DELIVERED. Static portability is **verified by automated test** (`tests/unit/postgres-migration-readiness.test.ts`). Live application to a disposable PostgreSQL is **EXTERNAL_DEPENDENCY** (`scripts/pg/validate-postgres-migration.mjs`, Phase B). **No migration has been run against any real database; production connection settings are unchanged.**

**Scope guardrails (AGENTS.md):** `prisma/schema.prisma`, `package.json` and `.gitignore` are owner-controlled and were NOT modified. This runbook describes every required change instead. The canonical schema's SQLite setup and `db/*.db` are untouched.

---

## 1. Current state (verified)

| Item | State | Evidence |
|---|---|---|
| Prisma schema | SQLite provider, 177 models, 6 scalar types (String, DateTime, Boolean, Int, Float, Json) — **all portable** | `tests/unit/postgres-migration-readiness.test.ts` (static scan) |
| PostgreSQL DDL generation | Generates cleanly for all 177 models via `prisma migrate diff --from-empty --to-schema-datamodel` (pure schema transform, no DB) | same test + `scripts/pg/validate-postgres-migration.mjs` Phase A |
| SQLite-specific raw SQL in app code | 4 code sites (maintenance/health/diagnostics only) — inventory enforced by test | `SQLITE_SPECIFIC_CODE_SITES` in `src/lib/postgres-readiness.ts` |
| Existing phase-L9 bash migration script | `scripts/migrate-to-postgresql.sh` (812 lines) — functional but **edits `prisma/schema.prisma` in place (step 3)**; requires owner approval before use | inventory + script |
| Production artifact | `prisma/schema.production.prisma` regenerated in full parity with the canonical schema (preamble + `derivePostgresSchemaText()` derivation) — safe for `prisma db push`; parity is test-enforced so it can never drift stale again | `PRODUCTION_SCHEMA_ARTIFACT` / `PRODUCTION_SCHEMA_PREAMBLE` in `src/lib/postgres-readiness.ts` (test-asserted byte-exact) |
| Backup infrastructure | `scripts/backup/{backup,restore,retention,snapshot,migration-rollback}.sh` exist | repo |

## 2. Data-type mapping (SQLite → PostgreSQL)

Implemented in `SQLITE_TO_PG_TYPE_MAP` (`src/lib/postgres-readiness.ts`); the readiness test asserts the map covers **every** type the schema uses.

| Prisma type | SQLite storage | PostgreSQL DDL | Backfill conversion |
|---|---|---|---|
| String | TEXT | `TEXT` | direct copy (UTF-8) |
| DateTime | ISO-8601 TEXT | `TIMESTAMP(3)` | loader parses ISO strings; all stored values are UTC |
| Boolean | 0/1 INTEGER | `BOOLEAN` | loader converts 0/1 → false/true; spot-check every boolean column |
| Int | INTEGER | `INTEGER` | direct copy; `INTEGER PRIMARY KEY AUTOINCREMENT` columns need `setval()` sequence re-sync |
| Float | 64-bit REAL | `DOUBLE PRECISION` | direct copy (both IEEE-754) |
| Json | TEXT | `JSONB` | loader inserts JSON text; PG parses; validate with `jsonb_typeof()` |

Not used in the schema (no decision needed): `Decimal`, `Bytes`. If introduced later, they need explicit mappings (`DECIMAL(65,30)`, `BYTEA`).

## 3. Migration + backfill flow (validated steps)

**Preconditions (owner-approved window only):**
1. Fresh SQLite backup: `./scripts/backup/backup.sh` (also keep a raw copy of the `.db` file).
2. Disposable PostgreSQL available (never production): `docker run -d --name aqos-pg-validate -e POSTGRES_PASSWORD=test -p 5433:5432 postgres:16`.
3. Run the static + disposable validation: `POSTGRES_VALIDATION_URL=postgres://postgres:test@localhost:5433/postgres node scripts/pg/validate-postgres-migration.mjs` — all phases must pass.
4. Read-only expected row counts: `node scripts/pg/validate-postgres-migration.mjs --source-sqlite <sqlite copy>` → `expected-row-counts.json`.

**Cutover (downtime window, app stopped):**
1. Final incremental backup of SQLite; record `sqlite3 <db> ".tables"` output.
2. Freeze writes (stop app / maintenance mode). Take a final file-level backup.
3. Create the PG database; apply the schema using the **temp derived schema** (never edit `prisma/schema.prisma` in place without owner approval):
   ```bash
   node -e "const {readFileSync,writeFileSync}=require('fs');const t=readFileSync('prisma/schema.prisma','utf8').replace('provider = \"sqlite\"','provider = \"postgresql\"');writeFileSync('/tmp/schema.pg.prisma',t)"
   DATABASE_URL=$PG_URL npx prisma db push --schema /tmp/schema.pg.prisma --skip-generate
   ```
4. **Backfill data** using the phase-L9 script's export/import steps or `pgloader`/`sqlite3 .dump | psql` with the boolean/JSON conversions from §2. Prefer per-table `INSERT ... SELECT` via the loader so 0/1→boolean and TEXT→JSONB are converted.
5. **Sequence re-sync** for autoincrement integer PKs:
   ```sql
   SELECT setval(pg_get_serial_sequence('"User"','id'), COALESCE((SELECT MAX(id) FROM "User"), 0) + 1, false);
   ```
   (repeat per table; generate the statement list from `information_schema.tables`).
6. **Validation** (all must pass before continuing):
   - Row counts per table equal `expected-row-counts.json` (Phase C report).
   - `SELECT jsonb_typeof(<col>) FROM <table> WHERE <col> IS NOT NULL LIMIT 1` for each of the 10 Json columns.
   - Spot-check booleans (e.g. `SELECT COUNT(*) FROM "User" WHERE "isActive" NOT IN (true,false)` → 0).
   - `prisma migrate diff --from-url $PG_URL --to-schema-datamodel /tmp/schema.pg.prisma --script` → empty diff.
   - App-level: health route green, login works, lead list counts match.
7. **Switch runtime config** (§4) and restart the app against PostgreSQL.

**Rollback (SQLite-first strategy):** the SQLite database is never modified during any of the above — it remains the live system of record until validation passes. Rollback at ANY step = repoint `DATABASE_URL` back to the SQLite connection string and restart. No data loss is possible before step 7; after step 7, roll back by replaying writes made to PG back into SQLite is NOT attempted — instead: announce, restore from the step-2 backup into SQLite, and reconcile manually (that window must be kept short).

## 4. Environment / deployment configuration

Current SQLite runtime (unchanged, default):

```bash
DATABASE_URL="file:./db/custom.db"   # SQLite — DO NOT change until cutover
```

PostgreSQL target (introduced only at cutover):

```bash
DATABASE_URL="postgresql://app:***@pg-host:5432/acquisitionos?schema=public&pgbouncer=true&connection_limit=10"
DIRECT_URL="postgresql://app:***@pg-host:5432/acquisitionos?schema=public"   # migrations/direct, unpooled
```

- The derived temp schema (`derivePostgresSchemaText`) adds `directUrl = env("DIRECT_URL")` — that addition to `prisma/schema.prisma` is the **only schema-file change the migration requires** and needs owner approval (described here, not applied).
- `pgbouncer=true` (Prisma `pgbouncer` driver flag) is required when connecting through a transaction-mode pooler (Supabase pooler, PgBouncer): Prisma uses prepared statements that break under transaction pooling unless the flag is set.
- `connection_limit` on the URL caps Prisma's pool; default is `num_cpus * 2 + 1`. For small deployments keep `connection_limit=10` or lower and let the pooler multiplex.

### Connection pooling notes
- **Serverless (Vercel) + Supabase:** use the Supavisor pooler URL (port 6543, transaction mode) as `DATABASE_URL` with `pgbouncer=true`; use the direct URL (5432) as `DIRECT_URL` for `prisma migrate`/`db push`.
- **Long-running server (Railway/EC2/Docker):** no pooler needed initially — Prisma's built-in pool with `connection_limit=10` is sufficient at current scale; add PgBouncer when measured connection counts approach PG's `max_connections` budget.
- **Health/monitoring:** `src/lib/db.ts` `getConnectionPoolStats()` currently reports SQLite-shaped stats (1 active connection); on PG it must be updated to query `pg_stat_activity` — listed as a required post-cutover code change in §6.
- Zero-downtime dual-run is OUT OF SCOPE at current scale (per the owner's Phase-1 scale clarification, AGENTS.md §50): single-instance downtime-window cutover is the approved model.

## 5. Backup / restore

- **Pre-migration (SQLite):** `scripts/backup/backup.sh` (encrypted, timestamped) + a raw `.db` file copy. Verify the backup restores (`scripts/backup/restore.sh`) BEFORE the window opens.
- **Post-migration (PostgreSQL):** `pg_dump -Fc` daily + WAL archiving (or managed provider PITR). Retention via `scripts/backup/retention.sh` stays applicable for files.
- **Restore drill (must be executed before cutover is called done):** restore the SQLite backup into a scratch copy and boot the app against it (DATABASE_URL=file:...scratch.db) to prove the rollback path actually works. This drill is EXTERNAL_DEPENDENCY in this environment (no live app run was performed).
- Existing operational docs: `docs/operations/DATABASE-OPERATIONS.md`, `docs/runbooks/database.md`.

## 6. Code changes required at cutover (described; NOT applied)

1. `prisma/schema.prisma`: `provider = "postgresql"` + optional `directUrl` — owner approval required (the temp-schema flow avoids needing this for validation).
2. `src/lib/performance/db-optimizer.ts`: replace `PRAGMA optimize` / `wal_checkpoint` with `VACUUM (ANALYZE)`; keep `ANALYZE` as-is.
3. `src/app/api/health/database/route.ts`: replace `sqlite_master`/`PRAGMA page_count` introspection with `information_schema`/`pg_database_size()`.
4. `src/lib/admin-operations-service.ts`: re-verify the raw diagnostics query under the PG dialect (BigInt row shapes).
5. `src/lib/db.ts`: `getConnectionPoolStats()` → `pg_stat_activity`.
6. Regenerate or delete `prisma/schema.production.prisma` (stale, 6/177 models) — replace with the derived-schema flow.
7. `.gitignore`: no change needed (databases are already ignored); no `package.json` change needed (`pg` driver ships inside Prisma).

## 7. Verification matrix (honesty table)

| Check | Status |
|---|---|
| Schema type portability (static) | ✅ VERIFIED — automated test |
| PostgreSQL DDL generation for 177 models | ✅ VERIFIED — automated test (Prisma migrate diff, no DB) |
| SQLite-ism inventory accuracy | ✅ VERIFIED — automated test |
| Disposable PG application + empty residual diff | ⏳ EXTERNAL_DEPENDENCY — script ready (`scripts/pg/validate-postgres-migration.mjs`), needs a disposable PG |
| Full data backfill + row-count reconciliation | ⏳ EXTERNAL_DEPENDENCY — operator runbook §3 steps 4–6 |
| Production cutover + rollback drill | ⏳ EXTERNAL_DEPENDENCY — owner-approved window required |
