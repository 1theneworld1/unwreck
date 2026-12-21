#!/bin/sh
# Reproduce the README demo without a real agent: we send the same JSON Claude Code sends to its
# PreToolUse hook, then run the command ourselves.
set -e
export UNWRECK_HOME="${UNWRECK_HOME:-$(mktemp -d)}"
UNWRECK="${UNWRECK:-npx unwreck}"
DIR="$(mktemp -d)/myapp"
mkdir -p "$DIR/src/components" && cd "$DIR" && git init -q
for f in App.tsx index.ts api.ts components/Button.tsx components/Header.tsx; do echo "// $f" > "src/$f"; done

echo "\$ ls src"; ls src
printf '{"hook_event_name":"PreToolUse","cwd":"%s","tool_name":"Bash","tool_input":{"command":"rm -rf src"}}' "$DIR" \
  | $UNWRECK hook --agent claude
echo "  agent ▸ Bash(rm -rf src)"; rm -rf src
echo "\$ ls src"; ls src || true
echo "\$ unwreck list"; $UNWRECK list
echo "\$ unwreck undo"; $UNWRECK undo
echo "\$ ls src"; ls src
