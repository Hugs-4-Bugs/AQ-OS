#!/usr/bin/env bash
set -euo pipefail

report="${1:-graphify-out/GRAPH_REPORT.md}"
if [[ ! -f "$report" ]]; then
  echo "Graphify report not found: $report" >&2
  exit 2
fi

# A commit match alone cannot prove freshness when the checkout contains
# uncommitted tracked or untracked files that Graphify may index.
if [[ -n "$(git status --porcelain --untracked-files=all)" ]]; then
  echo "Cannot verify Graphify freshness: the worktree has uncommitted changes." >&2
  echo "Commit or otherwise account for the changes, regenerate Graphify, then rerun this check." >&2
  exit 1
fi

head_sha="$(git rev-parse HEAD)"
report_line="$(grep -m 1 'Built from commit:' "$report" || true)"
report_sha="$(printf '%s' "$report_line" | sed 's/.*Built from commit: //' | tr -d ' `')"

if [[ ! "$report_sha" =~ ^[0-9a-f]{7,40}$ ]]; then
  echo "Could not read a valid source commit from $report" >&2
  exit 2
fi

if [[ "$head_sha" == "$report_sha"* ]]; then
  echo "Graphify report is fresh: report=$report_sha HEAD=$head_sha"
  exit 0
fi

echo "Graphify report is STALE: report=$report_sha HEAD=$head_sha" >&2
echo "Rebuild only in the verified current checkout after reviewing .graphifyignore and the pinned CLI." >&2
exit 1
