#!/usr/bin/env python3
"""Verify the 20261231100000_enterprise_functional_foundation migration
using the house apply-on-baseline convention (CI uses `prisma db push`,
not from-scratch migrate deploy — the pre-2026-10 chain is not
self-contained, so the baseline is created with db push of the pre-change
schema):

1. Baseline DB = `prisma db push` of the PREVIOUS schema (HEAD, without
   this change) — represents a real deployed database.
2. Apply this migration's SQL on top of the baseline — must succeed.
3. `prisma migrate diff --from-url <baseline+migration> --to-schema-datamodel
   <current schema>` must be EMPTY (the migration produces EXACTLY the new
   schema — no drift, nothing missing, nothing extra).
4. Rollback: drop only the 17 new tables → the baseline table set is
   exactly restored (nothing else lost).
5. Constraint spot-checks: the NULL-distinct partial unique indexes exist.
"""
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile

REPO = '/home/z/my-project/aq-os'
MIGRATION_SQL = os.path.join(REPO, 'prisma', 'migrations',
                             '20261231100000_enterprise_functional_foundation', 'migration.sql')
NEW_TABLES = [
    'CustomObjectLink', 'CustomObjectLinkValue', 'CustomObjectWorkflowRule',
    'CustomObjectWorkflowRun', 'CustomObjectSegment', 'Campaign', 'CampaignStep',
    'CampaignMembership', 'SuppressionEntry', 'BusinessUnit', 'BusinessUnitMember',
    'CustomObjectReport', 'WarmupMailbox', 'WarmupProviderConfig',
    'SocialAccountConnection', 'SocialExternalAction', 'LeadStageHistory',
]

def run(cmd, cwd=REPO, db_url=None):
    env = dict(os.environ)
    if db_url:
        env['DATABASE_URL'] = db_url
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, env=env)
    if r.returncode != 0:
        print(f"COMMAND FAILED: {' '.join(cmd)}\n{r.stdout}\n{r.stderr}")
        sys.exit(1)
    return r.stdout

def tables_of(db_path):
    con = sqlite3.connect(db_path)
    rows = con.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_prisma_%'"
    ).fetchall()
    con.close()
    return set(r[0] for r in rows)

tmp = tempfile.mkdtemp(prefix='aqos-mig-verify-')

print('[1] Baseline DB via db push of the PREVIOUS schema (pre-foundation commit)…')
PRE_FOUNDATION_COMMIT = '2f092d9fc'  # test head immediately before this migration
prev_schema = os.path.join(tmp, 'schema-prev.prisma')
with open(prev_schema, 'w') as f:
    f.write(subprocess.run(['git', '-C', REPO, 'show', f'{PRE_FOUNDATION_COMMIT}:prisma/schema.prisma'],
                           capture_output=True, text=True).stdout)
baseline_db = os.path.join(tmp, 'baseline.db')
baseline_url = f'file:{baseline_db}'
run(['npx', 'prisma', 'db', 'push', f'--schema={prev_schema}',
     '--skip-generate'], db_url=baseline_url)
baseline_tables = tables_of(baseline_db)
print(f'    baseline tables: {len(baseline_tables)}')

print('[2] Apply this migration SQL on top of the baseline…')
con = sqlite3.connect(baseline_db)
con.executescript(open(MIGRATION_SQL).read())
con.commit()
after_tables = tables_of(baseline_db)
con.close()
added = after_tables - baseline_tables
if added != set(NEW_TABLES):
    print(f'    UNEXPECTED: added tables {added ^ set(NEW_TABLES)}')
    sys.exit(1)
print(f'    exactly the {len(NEW_TABLES)} new tables added.')

print('[3] Drift check: baseline+migration vs current schema must be EMPTY…')
out = run(['npx', 'prisma', 'migrate', 'diff',
           f'--from-url=file:{baseline_db}',
           f'--to-schema-datamodel={os.path.join(REPO, "prisma", "schema.prisma")}'])
if out.strip() and 'No difference detected' not in out:
    print(f'    DRIFT DETECTED:\n{out}')
    sys.exit(1)
print('    No difference detected — migration produces exactly the current schema.')

print('[4] Rollback: drop the new tables, baseline set must be exactly restored…')
con = sqlite3.connect(baseline_db)
for t in NEW_TABLES:
    con.execute(f'DROP TABLE IF EXISTS "{t}"')
con.commit()
con.close()
rolled = tables_of(baseline_db)
if rolled != baseline_tables:
    print(f'    BASELINE CHANGED: lost={baseline_tables - rolled}, extra={rolled - baseline_tables}')
    sys.exit(1)
print(f'    rollback exact: all {len(baseline_tables)} baseline tables intact.')

print('[5] Partial unique indexes present (SQLite NULL-distinct gap)…')
con = sqlite3.connect(baseline_db)
# re-apply migration to inspect
con.executescript(open(MIGRATION_SQL).read())
con.commit()
idx = set(r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='index'").fetchall())
con.close()
for expected in ['Campaign_personal_key', 'SuppressionEntry_workspace_key',
                 'WarmupMailbox_personal_key', 'SocialAccountConnection_workspace_key',
                 'WarmupProviderConfig_personal_key']:
    if expected not in idx:
        print(f'    MISSING partial index: {expected}')
        sys.exit(1)
print('    all partial unique indexes present.')

shutil.rmtree(tmp, ignore_errors=True)
print('ALL MIGRATION VERIFICATION CHECKS PASSED')
