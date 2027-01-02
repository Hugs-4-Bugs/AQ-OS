#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════
# AcquisitionOS — NEW-12 Repository Security Scan Runner
#
# Runs the two out-of-band security scans and prints an honest summary:
#   1. Dependency audit  — `npm audit --json` (BEST-EFFORT: failure is
#      tolerated and reported, never treated as "clean")
#   2. Secret scan       — imports src/lib/security/vulnerability-scan.ts
#      and scans a bounded allowlist (src/, scripts/, prisma/) with
#      mandatory redaction. Requires Node >= 22.6 with
#      --experimental-strip-types (Node >= 23.6 enables it by default).
#
# Deep/administrative scan (MFA-gated, includes redacted findings via
# the API) is a documented manual path:
#   POST /api/admin/security/vulnerability-scan   (RBAC: security.events.read)
#   GET  /api/admin/security/evidence             (RBAC: audit.read)
#
# This runner is intentionally simple: no npm/network calls other than
# `npm audit` itself, no gold-plating.
# ═══════════════════════════════════════════════════════════════════
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AUDIT_OUT="${AQOS_AUDIT_OUT:-/tmp/aqos-npm-audit.json}"

echo "== AcquisitionOS repository security scan =="

# ── 1. Dependency audit (best-effort) ────────────────────────────────
echo ""
echo "[1/2] Dependency audit (npm audit --json, best-effort) → ${AUDIT_OUT}"
rm -f "$AUDIT_OUT"
(cd "$ROOT" && npm audit --json > "$AUDIT_OUT" 2>/dev/null)
# NOTE: `npm audit` exits 1 when vulnerabilities are found — that is a
# SUCCESSFUL scan with findings, not a failure. Failure = no usable JSON.
if [ -s "$AUDIT_OUT" ] && head -c 1 "$AUDIT_OUT" | grep -q '{'; then
  echo "  npm audit completed; raw JSON at ${AUDIT_OUT}"
else
  echo "  WARNING: npm audit produced no usable JSON (offline, lockfile or registry error)."
  echo "  This is NOT a clean result — re-run manually when a registry is reachable:"
  echo "    cd \"${ROOT}\" && npm audit --json"
fi

# ── 2. Secret scan (bounded allowlist, redacted output) ─────────────
echo ""
echo "[2/2] Secret scan (src/, scripts/, prisma/ — redacted output)"
NODE_VERSION="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_VERSION" -lt 22 ] 2>/dev/null; then
  echo "  SKIPPED: Node >= 22 is required for --experimental-strip-types (found v${NODE_VERSION})."
  echo "  Fallback: run the scan via the MFA-gated admin route (POST /api/admin/security/vulnerability-scan)"
  echo "  or execute the equivalent checks in your CI environment."
  exit 0
fi

node --experimental-strip-types -e '
const fs = require("fs");
const path = require("path");
(async () => {
  const { scanRepositorySecrets, summarizeDependencyAudit } = await import(
    require("url").pathToFileURL(path.join(process.cwd(), "src/lib/security/vulnerability-scan.ts")).href
  );
  const ROOT = process.cwd();
  const SCAN_DIRS = ["src", "scripts", "prisma"];
  const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
  const MAX_FILES = 5000;
  const MAX_FILE_BYTES = 2 * 1024 * 1024;
  const files = [];
  let bytes = 0;
  let truncated = false;
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files.length >= MAX_FILES || bytes >= MAX_TOTAL_BYTES) { truncated = true; return; }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (["node_modules", ".git", ".next"].includes(entry.name)) continue;
        walk(full);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(full);
          if (stat.size > MAX_FILE_BYTES) continue;
          if (bytes + stat.size > MAX_TOTAL_BYTES) { truncated = true; return; }
          const content = fs.readFileSync(full, "utf-8");
          bytes += Buffer.byteLength(content, "utf-8");
          files.push({ path: path.relative(ROOT, full), content });
        } catch { /* unreadable — skipped */ }
      }
    }
  };
  for (const dir of SCAN_DIRS) walk(path.join(ROOT, dir));

  const scan = scanRepositorySecrets(files);
  console.log(`  Files scanned: ${scan.filesScanned} (skipped: ${scan.skipped}, bytes: ${bytes}${truncated ? ", TRUNCATED at budget" : ""})`);
  if (scan.findings.length === 0) {
    console.log("  Secret scan: no findings on the scanned allowlist.");
  } else {
    console.log(`  Secret scan: ${scan.findings.length} finding(s) — ALL SNIPPETS REDACTED:`);
    for (const finding of scan.findings) {
      console.log(`    [${finding.severity.toUpperCase()}] ${finding.file} :: ${finding.pattern} :: ${finding.redactedSnippet}`);
    }
  }

  // Summarize the dependency audit JSON when present.
  try {
    const raw = fs.readFileSync(process.env.AQOS_AUDIT_OUT || "/tmp/aqos-npm-audit.json", "utf-8");
    const summary = summarizeDependencyAudit(raw);
    if (summary.ok) {
      console.log(`  Dependency audit summary: ${summary.summaryText}`);
    } else {
      console.log(`  Dependency audit summary UNAVAILABLE: ${summary.error}`);
    }
  } catch {
    console.log("  Dependency audit summary UNAVAILABLE: audit JSON not found or unreadable.");
  }

  process.exit(scan.findings.some((f) => f.severity === "critical" || f.severity === "high") ? 2 : 0);
})().catch((err) => { console.error("  Secret scan failed:", err.message); process.exit(1); });
' 2>&1 | sed 's/^(node:[0-9]*) \[ExperimentalWarning\].*//'
SCAN_EXIT=$?

echo ""
if [ $SCAN_EXIT -eq 2 ]; then
  echo "RESULT: findings detected — review the redacted output above and rotate the affected credentials."
elif [ $SCAN_EXIT -eq 0 ]; then
  echo "RESULT: no high/critical secret findings on the scanned allowlist (this is NOT a certification or a clean-bill-of-health)."
else
  echo "RESULT: scan could not complete — treat as UNKNOWN, not clean."
fi
echo "Manual/deep path (MFA-gated admin routes):"
echo "  POST /api/admin/security/vulnerability-scan   (bounded scan + dependency audit summary)"
echo "  GET  /api/admin/security/evidence             (full enterprise evidence pack)"
