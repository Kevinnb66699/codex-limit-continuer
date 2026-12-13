#!/bin/sh
set -eu

REPO_ROOT="$(cd "$(dirname "$0")" && pwd)"
CODEX_BIN="${CODEX_BIN:-}"

if [ -z "$CODEX_BIN" ]; then
  if command -v codex >/dev/null 2>&1; then
    CODEX_BIN="$(command -v codex)"
  else
    NVM_ROOT="${NVM_DIR:-$HOME/.nvm}"
    for candidate in "$NVM_ROOT"/versions/node/*/bin/codex /opt/homebrew/bin/codex /usr/local/bin/codex "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"; do
      if [ -x "$candidate" ]; then
        CODEX_BIN="$candidate"
      fi
    done
  fi
fi

if [ -z "$CODEX_BIN" ]; then
  echo "Error: codex CLI not found in PATH or nvm." >&2
  exit 1
fi

echo "1/3 Registering local Codex marketplace..."
"$CODEX_BIN" plugin remove limit-continuer@limit-continuer-local >/dev/null 2>&1 || true
"$CODEX_BIN" plugin marketplace remove limit-continuer-local >/dev/null 2>&1 || true
"$CODEX_BIN" plugin marketplace add "$REPO_ROOT" --json

echo "2/3 Installing plugin limit-continuer@limit-continuer..."
"$CODEX_BIN" plugin remove limit-continuer@limit-continuer >/dev/null 2>&1 || true
"$CODEX_BIN" plugin add limit-continuer@limit-continuer --json

echo "3/3 Starting background watcher daemon..."
"$REPO_ROOT/plugins/limit-continuer/scripts/run-node.sh" \
  "$REPO_ROOT/plugins/limit-continuer/src/cli.mjs" restart

echo ""
echo "Done! Tip: Open Codex CLI and run /hooks once to trust the plugin hooks for instant event wakeups."
