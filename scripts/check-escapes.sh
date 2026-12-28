#!/usr/bin/env bash
# A file-wide `oxlint-disable` silences Oxlint before its rules run, so it is caught here.
# Allowed form in production code: `oxlint-disable-next-line <rule> -- <reason of 10+ chars>`.
set -euo pipefail
cd "$(dirname "$0")/.."

matches=$(grep -rnE '(oxlint|eslint)-disable' packages/*/src 2>/dev/null \
  | grep -vE '(oxlint|eslint)-disable-(next-)?line[[:space:]]+[a-z0-9_/-]+([[:space:]]*,[[:space:]]*[a-z0-9_/-]+)*[[:space:]]+--[[:space:]]+.{10,}' \
  || true)

if [ -n "$matches" ]; then
  echo "Error: blanket or unjustified oxlint/eslint disable directive found:" >&2
  echo "$matches" >&2
  echo "Use a specific rule with '-- <reason>' (>=10 chars) on a single line, or fix the root issue." >&2
  exit 1
fi
