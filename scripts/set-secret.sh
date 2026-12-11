#!/usr/bin/env bash
# Stores one runner secret in <runner dir>/secrets.enc.env (~/.orchestrator by default), or with
# a project, one of that project's development keys in <runner dir>/project-secrets/<project>.enc.env,
# encrypted with SOPS and age, without echoing the value or exposing it in process listings. Both
# files use the runner folder's .sops.yaml rule for secrets.enc.env. ctrl runs it with sops, age,
# and node on its PATH.
# Usage: scripts/set-secret.sh NAME [PROJECT]   (value from a hidden prompt, or piped to stdin)
set -euo pipefail
name="${1:-}" project="${2:-}"
[[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "usage: scripts/set-secret.sh NAME [PROJECT] (NAME like API_TOKEN)" >&2; exit 2; }
dir="${OR_RUNNER_DIR:-$HOME/.orchestrator}"
file="$dir/secrets.enc.env"
if [ -n "$project" ]; then
  [[ "$project" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] || { echo "Not a project name: $project" >&2; exit 2; }
  file="$dir/project-secrets/$project.enc.env"
fi
for tool in sops node; do
  command -v "$tool" >/dev/null || { echo "$tool is not on PATH. Store the secret with: ctrl secrets set $name" >&2; exit 1; }
done

if [ -t 0 ]; then read -rsp "Value for $name: " value; echo; else value="$(cat)"; fi
[ -n "$value" ] || { echo "The value is empty." >&2; exit 1; }

umask 077
mkdir -p "$(dirname "$file")"
if [ ! -f "$file" ]; then
  printf '%s=\n' "$name" |
    sops --config "$dir/.sops.yaml" encrypt --filename-override "$dir/secrets.enc.env" --input-type dotenv --output-type dotenv /dev/stdin > "$file"
fi
printf '%s' "$value" |
  node -e 'process.stdout.write(JSON.stringify(require("fs").readFileSync(0, "utf8")))' |
  sops set --value-stdin "$file" "[\"$name\"]"
chmod 600 "$file"
echo "Stored $name in $(basename "$file")."
