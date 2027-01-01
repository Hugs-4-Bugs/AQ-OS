#!/usr/bin/env python3
# ═══════════════════════════════════════════════════════════════════
# AcquisitionOS — Existing-Database Reconciliation Tool (additive only)
#
# Reconciles a DRIFTED existing SQLite database (built via `db push`,
# no _prisma_migrations) to the current Prisma migration-chain end
# state, WITHOUT destructive operations.
#
# How it works (one ATOMIC top-level transaction):
#
#   PRE-PASS (additive, inside the same transaction):
#     a) the column-completion migration's ALTER ADD COLUMN statements
#        are applied first (duplicates tolerated);
#     b) for every CREATE TABLE IF NOT EXISTS in the chain whose table
#        already exists in the drift DB, missing columns are added
#        additively. This covers drift tables whose older shape lacks
#        columns that later migrations' indexes reference (SQLite 3.55
#        raises a misleading IntegrityError for a unique index on a
#        missing column). NOT NULL columns without a constant default
#        cannot be added by SQLite ALTER — those are recorded in notes.
#
#   CHAIN: every migration is applied in order inside a SAVEPOINT.
#     Statements failing ONLY with "already exists" / "duplicate
#     column" errors are skipped (expected on a drift DB). ANY other
#     error rolls back to the savepoint and aborts the whole run.
#
#   BASELINE: _prisma_migrations rows are inserted for every migration
#     (idempotent) so future `prisma migrate deploy` starts consistent.
#
#   VERIFY: PRAGMA integrity_check + per-table row counts compared to
#     the pre-run baseline. Every table must keep >= its baseline rows.
#     Any row loss aborts everything.
#
# Usage:
#   python3 scripts/reconcile_existing_db.py --db /path/to/custom.db [--apply]
#
#   Default mode is DRY RUN: the entire operation is executed inside a
#   transaction that is ROLLED BACK at the end, producing an exact
#   preview. --apply COMMITS at the end (all-or-nothing).
#
#   ALWAYS run the dry run first and keep a backup before --apply.
# ═══════════════════════════════════════════════════════════════════
import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
import uuid

TOLERABLE = (
    "already exists",
    "duplicate column name",
)

PREPASS_TOLERABLE = (
    "duplicate column name",
    "no such table",
)


def tolerable(msg: str) -> bool:
    m = msg.lower()
    return any(t in m for t in TOLERABLE)


def prepass_tolerable(msg: str) -> bool:
    m = msg.lower()
    return any(t in m for t in PREPASS_TOLERABLE)


def integrity(con) -> str:
    return con.execute("PRAGMA integrity_check").fetchone()[0]


def foreign_key_violations(con):
    """Return every SQLite foreign-key violation as JSON-safe diagnostics."""
    return [
        {
            "table": row[0],
            "rowid": row[1],
            "parent": row[2],
            "fkid": row[3],
        }
        for row in con.execute("PRAGMA foreign_key_check").fetchall()
    ]


def table_row_counts(con):
    tables = [r[0] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type='table' "
        "AND name NOT LIKE 'sqlite_%' ORDER BY name").fetchall()]
    out = {}
    for t in tables:
        try:
            out[t] = con.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0]
        except sqlite3.DatabaseError:
            out[t] = -1
    return out


def load_migrations(mig_dir):
    migs = []
    for name in sorted(os.listdir(mig_dir)):
        sql_path = os.path.join(mig_dir, name, "migration.sql")
        if os.path.isfile(sql_path):
            migs.append((name, open(sql_path, encoding="utf-8").read()))
    return migs


def split_statements(sql_text: str):
    """Small SQL splitter that strips comments safely and skips empty parts."""
    stmts, buf = [], []
    in_string = False
    i = 0
    while i < len(sql_text):
        ch = sql_text[i]
        if in_string:
            buf.append(ch)
            if ch == "'":
                if i + 1 < len(sql_text) and sql_text[i + 1] == "'":
                    buf.append("'")
                    i += 1
                else:
                    in_string = False
        else:
            if ch == "'":
                in_string = True
                buf.append(ch)
            elif ch == "-" and sql_text.startswith("--", i):
                nl = sql_text.find("\n", i)
                if nl == -1:
                    break
                i = nl
                continue
            else:
                buf.append(ch)
        i += 1
    text = "".join(buf)
    for raw in text.split(";"):
        s = raw.strip()
        if not s or re.fullmatch(r"(?i)\s*(begin|commit)(\s+transaction)?\s*", s):
            continue
        stmts.append(s)
    return stmts


def run_prepass(con, migrations, mig_dir, report):
    """Additive pre-pass inside the caller's transaction. See module docstring."""
    pre_added = pre_skipped = pre_cols_added = 0
    pre_notes = []

    prepass_name = "20261231200000_schema_chain_column_completion"
    prepass_path = os.path.join(mig_dir, prepass_name, "migration.sql")
    if os.path.isfile(prepass_path):
        for s in split_statements(open(prepass_path, encoding="utf-8").read()):
            if not s.upper().startswith("ALTER TABLE"):
                continue
            try:
                con.execute(s)
                pre_added += 1
            except sqlite3.OperationalError as e:
                if prepass_tolerable(str(e)):
                    pre_skipped += 1
                else:
                    raise RuntimeError(f"prepass-alter: {e}\nSTATEMENT: {s[:300]}")

    create_re = re.compile(r'CREATE TABLE IF NOT EXISTS "([^"]+)" \((.*?)\);',
                           re.DOTALL | re.IGNORECASE)
    col_re = re.compile(r'^\s*"([^"]+)"\s+([A-Za-z]+)(.*)$')
    for _, sql_text in migrations:
        for m in create_re.finditer(sql_text):
            table, body = m.group(1), m.group(2)
            have = {r[1] for r in con.execute(
                f'PRAGMA table_info("{table}")').fetchall()}
            if not have:
                continue  # table will be created by the chain itself
            for line in body.split("\n"):
                line = line.split("--")[0].rstrip(",").strip()
                if not line or line.upper().startswith((
                        "PRIMARY KEY", "FOREIGN KEY", "UNIQUE", "CHECK", "CONSTRAINT")):
                    continue
                cm = col_re.match(line)
                if not cm:
                    continue
                col_name, col_type, rest = cm.group(1), cm.group(2), cm.group(3)
                if col_name in have:
                    continue
                rest = rest.strip().rstrip(",").strip()
                rest_u = rest.upper()
                if "PRIMARY KEY" in rest_u or "UNIQUE" in rest_u:
                    continue  # cannot ADD COLUMN with PK/UNIQUE inline
                if "NOT NULL" in rest_u and "DEFAULT" not in rest_u:
                    pre_notes.append(f"skipped {table}.{col_name}: NOT NULL without default")
                    continue
                stmt = f'ALTER TABLE "{table}" ADD COLUMN "{col_name}" {col_type}'
                if rest:
                    stmt += f" {rest}"
                try:
                    con.execute(stmt)
                    pre_cols_added += 1
                except sqlite3.OperationalError as e:
                    msg = str(e)
                    if "non-constant default" in msg:
                        # SQLite cannot ALTER ADD COLUMN with DEFAULT CURRENT_TIMESTAMP.
                        # Retry additively without it (recorded note; Prisma
                        # @updatedAt/@default(now()) supplies values at runtime).
                        fallback = re.sub(r"\s+NOT NULL\s+DEFAULT\s+CURRENT_TIMESTAMP",
                                          "", stmt, flags=re.IGNORECASE)
                        try:
                            con.execute(fallback)
                            pre_cols_added += 1
                            pre_notes.append(
                                f"added {table}.{col_name} without non-constant default")
                        except sqlite3.OperationalError as e2:
                            if prepass_tolerable(str(e2)):
                                pre_skipped += 1
                            else:
                                raise RuntimeError(f"prepass-col: {e2}\nSTATEMENT: {fallback}")
                    elif prepass_tolerable(msg):
                        pre_skipped += 1
                    else:
                        raise RuntimeError(f"prepass-col: {e}\nSTATEMENT: {stmt}")

    report["prepass_columns_added"] = pre_added
    report["prepass_generic_columns_added"] = pre_cols_added
    report["prepass_columns_skipped"] = pre_skipped
    report["prepass_notes"] = pre_notes
    print(f"  PREPASS (alter {pre_added} added, {pre_cols_added} table-cols added, "
          f"{pre_skipped} skipped)")


def baseline_migration_row(con, name, sql_text):
    con.execute(
        'CREATE TABLE IF NOT EXISTS "_prisma_migrations" ('
        '"id" VARCHAR(36) PRIMARY KEY NOT NULL, '
        '"checksum" VARCHAR(64) NOT NULL, '
        '"finished_at" DATETIME, '
        '"migration_name" VARCHAR(255) NOT NULL, '
        '"logs" TEXT, '
        '"rolled_back_at" DATETIME, '
        '"applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0)'
    )
    have = con.execute(
        'SELECT COUNT(*) FROM "_prisma_migrations" WHERE "migration_name" = ?',
        (name,)).fetchone()[0]
    if not have:
        con.execute(
            'INSERT INTO "_prisma_migrations" '
            '("id","checksum","finished_at","migration_name","logs",'
            '"rolled_back_at","applied_steps_count") VALUES (?,?,?,?,?,?,?)',
            (str(uuid.uuid4()),
             hashlib.sha256(sql_text.encode("utf-8")).hexdigest(),
             time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime()),
             name, None, None, 1))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", required=True, help="Path to the existing SQLite database file")
    ap.add_argument("--apply", action="store_true", help="Actually apply (default: dry-run)")
    args = ap.parse_args()

    db_path = os.path.abspath(args.db)
    if not os.path.isfile(db_path):
        print(json.dumps({"ok": False, "error": f"database file not found: {db_path}"}))
        sys.exit(2)

    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    mig_dir = os.path.join(root, "prisma", "migrations")
    migrations = load_migrations(mig_dir)
    if not migrations:
        print(json.dumps({"ok": False, "error": f"no migrations found under {mig_dir}"}))
        sys.exit(2)

    con = sqlite3.connect(db_path)
    con.isolation_level = None  # explicit transaction control

    if integrity(con) != "ok":
        print(json.dumps({"ok": False, "error": "integrity_check failed before reconcile"}))
        con.close()
        sys.exit(2)

    preexisting_fk = foreign_key_violations(con)
    if preexisting_fk:
        print(json.dumps({
            "ok": False,
            "error": "foreign_key_check failed before reconcile",
            "foreign_key_violations": preexisting_fk,
        }, indent=2))
        con.close()
        sys.exit(2)

    baseline = table_row_counts(con)
    report = {
        "db": db_path,
        "mode": "apply" if args.apply else "dry-run",
        "migrations": len(migrations),
        "applied_migrations": 0,
        "skipped_statements": 0,
        "executed_statements": 0,
        "fatal_errors": [],
        "baseline_foreign_key_violations": len(preexisting_fk),
        "foreign_key_violations": [],
        "baseline_tables": len(baseline),
        "baseline_total_rows": sum(v for v in baseline.values() if v >= 0),
    }

    # ── ONE ATOMIC TOP-LEVEL TRANSACTION ─────────────────────────────
    con.execute("BEGIN")
    try:
        run_prepass(con, migrations, mig_dir, report)

        for name, sql_text in migrations:
            con.execute(f"SAVEPOINT mig_{report['applied_migrations']}")
            skipped = executed = 0
            try:
                for s in split_statements(sql_text):
                    try:
                        con.execute(s)
                        executed += 1
                    except sqlite3.DatabaseError as e:
                        if tolerable(str(e)):
                            skipped += 1
                        else:
                            raise RuntimeError(f"{name}: {e}\nSTATEMENT: {s[:300]}")
                baseline_migration_row(con, name, sql_text)
                con.execute(f"RELEASE SAVEPOINT mig_{report['applied_migrations']}")
                report["applied_migrations"] += 1
                report["skipped_statements"] += skipped
                report["executed_statements"] += executed
                print(f"  [{'APPLIED' if args.apply else 'dry-run'}] {name} "
                      f"({executed} executed, {skipped} skipped-duplicates)")
            except Exception as e:  # noqa: BLE001
                sp = f"mig_{report['applied_migrations']}"
                con.execute(f"ROLLBACK TO SAVEPOINT {sp}")
                con.execute(f"RELEASE SAVEPOINT {sp}")
                report["fatal_errors"].append(str(e))
                print(f"  [ABORT] {name}: {e}", file=sys.stderr)
                break

        # ── VERIFICATION (still inside the transaction) ──────────────
        if not report["fatal_errors"]:
            if integrity(con) != "ok":
                report["fatal_errors"].append("integrity_check failed AFTER reconcile")
        if not report["fatal_errors"]:
            fk_violations = foreign_key_violations(con)
            report["foreign_key_violations"] = fk_violations
            if fk_violations:
                report["fatal_errors"].append(
                    f"FOREIGN KEY VIOLATIONS DETECTED: {len(fk_violations)}"
                )
        if not report["fatal_errors"]:
            after = table_row_counts(con)
            report["after_tables"] = len(after)
            report["after_total_rows"] = sum(v for v in after.values() if v >= 0)
            missing_tables = sorted(set(baseline) - set(after))
            lost = {
                t: {"before": before, "after": after[t]}
                for t, before in baseline.items()
                if t in after and after[t] >= 0 and after[t] < before
            }
            report["missing_tables"] = missing_tables
            report["row_loss"] = lost
            if missing_tables:
                report["fatal_errors"].append(
                    f"BASELINE TABLES MISSING: {missing_tables[:10]}"
                )
            if lost:
                report["fatal_errors"].append(f"ROW LOSS DETECTED: {list(lost)[:10]}")
    except Exception as e:  # noqa: BLE001
        report["fatal_errors"].append(f"prepass: {e}")

    # ── COMMIT OR ROLLBACK ───────────────────────────────────────────
    if args.apply and not report["fatal_errors"]:
        con.execute("COMMIT")
        print("  COMMIT — database reconciled atomically")
    else:
        con.execute("ROLLBACK")
        if args.apply:
            print("  ROLLBACK — nothing changed (fatal errors present)")

    report["ok"] = not report["fatal_errors"]
    con.close()
    print(json.dumps(report, indent=2))
    sys.exit(0 if report["ok"] else 1)


if __name__ == "__main__":
    main()
