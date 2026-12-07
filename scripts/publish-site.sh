#!/usr/bin/env bash
set -euo pipefail

# Helper for agent skills: publish a directory and print the live URL.
# Requires the minisite CLI on PATH (or set MINISITE_BIN).
#
# Usage: publish-site.sh <path> [minisite publish options...]

if [[ $# -lt 1 ]]; then
  echo "usage: $0 <path> [publish options...]" >&2
  exit 2
fi

BIN="${MINISITE_BIN:-minisite}"
exec "$BIN" publish "$@"
