#!/usr/bin/env bash
set -euo pipefail

bun run build
bun run check:demo-isolation
