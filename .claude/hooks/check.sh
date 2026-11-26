#!/usr/bin/env bash
# Stop: if there are uncommitted changes, run typecheck + tests before Claude finishes.
# Exit 2 sends the failure back to Claude so it keeps working.
set -uo pipefail

input=$(cat)
# Don't loop: if this stop was already triggered by this hook, let it go.
[[ "$(jq -r '.stop_hook_active // false' <<<"$input")" == "true" ]] && exit 0

cd "$CLAUDE_PROJECT_DIR" || exit 0
[[ -f package.json ]] || exit 0
[[ -z "$(git status --porcelain -- . ':!docs' ':!PRD.md' ':!GLOSSARY.md' 2>/dev/null)" ]] && exit 0

for script in typecheck test; do
  jq -e --arg s "$script" '.scripts[$s]' package.json >/dev/null 2>&1 || continue
  if ! out=$(bun run "$script" 2>&1); then
    echo "bun run $script failed — fix it before finishing:" >&2
    tail -n 60 <<<"$out" >&2
    exit 2
  fi
done
exit 0
