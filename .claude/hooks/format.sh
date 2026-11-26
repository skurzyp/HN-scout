#!/usr/bin/env bash
# PostToolUse: format the file Claude just edited with Biome.
set -euo pipefail

file=$(jq -r '.tool_input.file_path // empty')
[[ -z "$file" || ! -f "$file" ]] && exit 0

case "$file" in
  *.ts | *.tsx | *.js | *.jsx | *.mjs | *.cjs | *.json | *.jsonc | *.css) ;;
  *) exit 0 ;;
esac
[[ "$file" == */node_modules/* ]] && exit 0

biome="$CLAUDE_PROJECT_DIR/node_modules/.bin/biome"
[[ -x "$biome" ]] || exit 0

"$biome" format --write "$file" >/dev/null 2>&1 || true
