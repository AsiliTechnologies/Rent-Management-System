#!/usr/bin/env bash
# Build the upload archive for Hostinger Cloud Startup hosting.
# Usage: npm run package
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v zip >/dev/null 2>&1; then
  echo "The 'zip' command is required to build the archive." >&2
  exit 1
fi

mkdir -p dist
OUT="dist/rent-system-hostinger.zip"
rm -f "$OUT"

zip -rq "$OUT" . \
  -x "node_modules/*" \
  -x ".git/*" \
  -x ".freebuff/*" \
  -x "dist/*" \
  -x "tests/*" \
  -x "tmp/*" \
  -x "inspiration/*" \
  -x ".cloud-attachments/*" \
  -x ".agents/*" \
  -x "skills-lock.json" \
  -x "scripts/data/*" \
  -x "scripts/data" \
  -x ".env" \
  -x "*.log" \
  -x "*/.DS_Store" \
  -x ".DS_Store"

echo "Created $OUT"
ls -lh "$OUT" | awk '{print "Archive size: " $5}'
echo "It contains no node_modules, .env, tests or local logs. Hostinger runs npm install on deploy."
