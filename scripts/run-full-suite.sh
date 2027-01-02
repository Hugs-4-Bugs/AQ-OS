#!/usr/bin/env bash
# Run the full vitest suite in foreground chunks (sandbox reaps background
# processes between calls; single foreground run exceeds the 10-minute cap).
# Usage: bash run-full-suite.sh <chunk_index>   (chunk = index into ALL list)
set -u
cd /home/z/my-project/aq-os
export NODE_OPTIONS=--max-old-space-size=3072

# Collect all test files once, sorted for determinism
if [ ! -f /tmp/all-test-files.txt ]; then
  find src/__tests__ tests -name "*.test.ts" -o -name "*.test.tsx" | sort > /tmp/all-test-files.txt
fi
TOTAL=$(wc -l < /tmp/all-test-files.txt)
CHUNKS=${CHUNKS:-10}
PER=$(( (TOTAL + CHUNKS - 1) / CHUNKS ))
IDX=${1:?chunk index required}
FROM=$(( (IDX - 1) * PER + 1 ))
TO=$(( IDX * PER ))
if [ $FROM -gt $TOTAL ]; then echo "no files in chunk"; exit 0; fi
sed -n "${FROM},${TO}p" /tmp/all-test-files.txt > /tmp/chunk-files.txt
echo "=== CHUNK $IDX/$CHUNKS: files $FROM..$TO of $TOTAL ($(wc -l < /tmp/chunk-files.txt) files) ==="
./node_modules/.bin/vitest run $(cat /tmp/chunk-files.txt | tr '\n' ' ') 2>&1 | tail -6
