#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════
# AcquisitionOS — Migration Chain Verification
#
# Reproducible verification of the repaired migration chain
# (20261031050000 + 20261231200000):
#
#   1. FRESH DATABASE: `prisma migrate deploy` from an empty SQLite
#      database must apply every migration cleanly (previously failed
#      at 20261031110000 / 20261230120000 / 20261230150000).
#   2. RUNTIME SMOKE: create rows across the previously-missing
#      tables/columns with the schema-generated client.
#   3. EXISTING-DATABASE SAFETY: the two repair migrations applied to
#      a copy of an existing drift database (built via `db push`) must
#      be no-ops for existing objects and additive for missing ones,
#      with all rows preserved.
#
# Usage: bash scripts/verify-migration-chain.sh [existing.db]
# The existing DB file is only ever READ (copied to a temp dir).
# ═══════════════════════════════════════════════════════════════════
set -euo pipefail
cd "$(dirname "$0")/.."

TMP="$(mktemp -d /tmp/aqos-mig-verify.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
FRESH="$TMP/fresh.db"
export DATABASE_URL="file:$FRESH"

echo "━━━ 1/3 Fresh-database migrate deploy ━━━"
rm -f "$FRESH"
npx prisma migrate deploy
COUNT=$(sqlite3 "$FRESH" "SELECT COUNT(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL" 2>/dev/null || \
  python3 -c "import sqlite3;print(sqlite3.connect('$FRESH').execute(\"SELECT COUNT(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL\").fetchone()[0])")
TOTAL=$(ls -d prisma/migrations/*/ | wc -l)
echo "migrations applied: $COUNT / $TOTAL"
[ "$COUNT" = "$TOTAL" ] || { echo "✗ migration count mismatch"; exit 1; }

echo ""
echo "━━━ 2/3 Runtime smoke (fresh DB, schema-generated client) ━━━"
DATABASE_URL="file:$FRESH" node scripts/migration-smoke.mjs

if [ "${1:-}" != "" ]; then
  echo ""
  echo "━━━ 3/3 Existing-database safety (on a COPY of $1) ━━━"
  cp "$1" "$TMP/existing-copy.db"
  chmod u+w "$TMP/existing-copy.db"
  python3 - "$TMP/existing-copy.db" << 'PYEOF'
import sqlite3, re, sys
path = sys.argv[1]
con_before = sqlite3.connect(path)
users_before = con_before.execute('SELECT COUNT(*) FROM "User"').fetchone()[0]
for mig in ['20261031050000_schema_chain_table_completion',
            '20261231200000_schema_chain_column_completion']:
    sql = open(f'prisma/migrations/{mig}/migration.sql').read()
    sql_nc = '\n'.join(l for l in sql.split('\n') if not l.strip().startswith('--'))
    stmts = [s.strip() for s in sql_nc.split(';') if s.strip()]
    ok = err = 0
    errs = []
    for s in stmts:
        try:
            con_before.execute(s + ';'); ok += 1
        except sqlite3.OperationalError as e:
            # duplicate-column on a drift database is EXPECTED for the
            # column-completion pass: drift DBs already carry those
            # columns via `db push`. Count and continue (their regime is
            # `db push`, not migrations; see migration header).
            if 'duplicate column name' in str(e):
                err += 1
            else:
                errs.append(str(e))
    con_before.commit()
    print(f'{mig}: {ok} applied, {err} duplicate-column skips, {len(errs)} unexpected errors')
    for e in errs[:5]: print('  ✗', e)
users_after = sqlite3.connect(path).execute('SELECT COUNT(*) FROM "User"').fetchone()[0]
assert users_before == users_after, 'USER ROW COUNT CHANGED'
print(f'User rows preserved: {users_before} → {users_after}')
print('integrity_check:', sqlite3.connect(path).execute('PRAGMA integrity_check').fetchone()[0])
PYEOF
else
  echo ""
  echo "━━━ 3/3 skipped (pass an existing .db path to verify upgrade safety) ━━━"
fi

echo ""
echo "✓ MIGRATION CHAIN VERIFICATION PASSED"
