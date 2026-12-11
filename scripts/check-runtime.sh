#!/usr/bin/env bash
# Builds the flake's runtime package, which every run executes on, and starts its ctrl and its
# workerd, so a package that cannot start a run fails here instead of in every run. When the pnpm
# dependency hash in flake.nix no longer matches pnpm-lock.yaml, it fails with the hash to put
# there.
set -uo pipefail
# The store path comes on stdout; nix's progress and errors on stderr.
errors=$(mktemp)
trap 'rm -f "$errors"' EXIT
runtime=$(nix build .#runtime --no-link --print-out-paths 2>"$errors" | tail -n 1)
status=$?
output=$(cat "$errors")
if [ "$status" -eq 0 ]; then
  # ctrl without arguments prints its usage and exits 2; anything else means it did not load.
  started=$("$runtime/bin/ctrl" 2>&1)
  if ! { [ $? -eq 2 ] && printf '%s\n' "$started" | grep -q '^Usage:'; }; then
    echo "The runtime's ctrl does not start:" >&2
    printf '%s\n' "$started" | head -n 20 >&2
    exit 1
  fi
  # workerd as ctrl run serve starts it, from the package's own binary.
  started=$("$runtime/lib/orchestrator/apps/runner/node_modules/workerd/bin/workerd" --version 2>&1)
  if [ $? -eq 0 ] && printf '%s\n' "$started" | grep -q '^workerd '; then exit 0; fi
  echo "The runtime's workerd does not start:" >&2
  printf '%s\n' "$started" | head -n 20 >&2
  exit 1
fi
got=$(printf '%s\n' "$output" | sed -n 's/^ *got: *\(sha256-[A-Za-z0-9+/=]*\).*/\1/p' | head -n 1)
if [ -n "$got" ]; then
  echo "The runtime's pnpm dependency hash in flake.nix is stale: set the hash of pnpmDeps to $got" >&2
else
  printf '%s\n' "$output" >&2
fi
exit 1
