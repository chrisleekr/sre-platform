#!/usr/bin/env bash
set -euo pipefail

# Keeps the demo out of the product. Runs after `bun run build` in the build lane. The CI image has BusyBox grep and no git.
dist=apps/dashboard/dist
if [ ! -d "$dist" ]; then echo "$dist is missing; run bun run build first." >&2; exit 1; fi
# The demo entry is swapped in only by `vite build --mode demo`; production must never contain it.
if grep -rqF 'disabled in the demo' "$dist"; then echo 'Demo code reached the production dashboard build.' >&2; exit 1; fi
# The production dashboard must not depend on the demo; demo behaviour lives only in src/demo and the Vite plugin.
if grep -rnE "from ['\"][./]*demo/|import\(['\"][./]*demo/|MODE[[:space:]]*===[[:space:]]*['\"]demo" apps/dashboard/src | grep -v '^apps/dashboard/src/demo/'; then echo 'Product code references the demo.' >&2; exit 1; fi
# The demo is browser-only. The API serves no demo behaviour, so it can never run in production.
if grep -rniwE 'demo' apps/api/src apps/surface-worker/src apps/triage-worker/src apps/dev-tunnels/src packages/*/src; then echo 'Server code mentions the demo; keep demo behaviour in apps/dashboard/src/demo.' >&2; exit 1; fi
# Demo data comes from the seed on every deploy; a committed recording goes stale. A CI checkout holds only committed files.
if find . \( -name node_modules -o -name .git -o -name .claude -o -path ./demo-site \) -prune -o -name recording.json -print | grep .; then echo 'Do not commit demo recordings; change the seed in scripts/docs/screenshots.' >&2; exit 1; fi
# The demo is served under a sub-path, and a root-relative link bypasses the router basename and leaves the demo.
if grep -rnE "href=[{]?[\"'\`]/|location\.assign\([\"'\`]/" apps/dashboard/src | grep -vE '^apps/dashboard/src/demo/|__tests__'; then echo 'Root-relative link in dashboard code; prefix it with import.meta.env.BASE_URL or use the router.' >&2; exit 1; fi
