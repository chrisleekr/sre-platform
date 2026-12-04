#!/usr/bin/env bash
set -euo pipefail

# Usage: demo.sh <out-dir>. Records from the real API at this commit, so the demo cannot drift from the product.
mkdir -p "${1:?usage: demo.sh <out-dir>}"
out="$(cd "$1" && pwd)"
# Must match the path of site_url in mkdocs.yml.
base=/sre-platform/demo/
# The build empties the output directory, so it runs before the recording is written into it.
(cd apps/dashboard && bunx vite build --mode demo --base "$base" --outDir "$out" --emptyOutDir)
bun scripts/docs/demo/record.ts "$out/recording.json"
bun scripts/docs/demo/smoke.ts "$out" "$base"
