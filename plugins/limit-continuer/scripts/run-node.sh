#!/bin/sh
set -eu

find_node() {
  if [ -n "${LIMIT_CONTINUER_NODE_BIN:-}" ] && [ -x "${LIMIT_CONTINUER_NODE_BIN}" ]; then
    printf '%s\n' "${LIMIT_CONTINUER_NODE_BIN}"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  NVM_ROOT="${NVM_DIR:-$HOME/.nvm}"
  if [ -d "$NVM_ROOT/versions/node" ]; then
    BEST_NODE=""
    for candidate in "$NVM_ROOT"/versions/node/*/bin/node; do
      if [ -x "$candidate" ]; then
        BEST_NODE="$candidate"
      fi
    done
    if [ -n "$BEST_NODE" ]; then
      printf '%s\n' "$BEST_NODE"
      return 0
    fi
  fi
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.local/bin/node" /usr/bin/node; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

find_codex() {
  NODE_PATH="$1"
  if [ -n "${LIMIT_CONTINUER_CODEX_BIN:-}" ] && [ -x "${LIMIT_CONTINUER_CODEX_BIN}" ]; then
    printf '%s\n' "${LIMIT_CONTINUER_CODEX_BIN}"
    return 0
  fi
  if [ -n "${CODEX_BIN:-}" ] && [ -x "${CODEX_BIN}" ]; then
    printf '%s\n' "${CODEX_BIN}"
    return 0
  fi
  if command -v codex >/dev/null 2>&1; then
    command -v codex
    return 0
  fi
  NODE_DIR="$(dirname "$NODE_PATH")"
  if [ -x "$NODE_DIR/codex" ]; then
    printf '%s\n' "$NODE_DIR/codex"
    return 0
  fi
  NVM_ROOT="${NVM_DIR:-$HOME/.nvm}"
  if [ -d "$NVM_ROOT/versions/node" ]; then
    BEST_CODEX=""
    for candidate in "$NVM_ROOT"/versions/node/*/bin/codex; do
      if [ -x "$candidate" ]; then
        BEST_CODEX="$candidate"
      fi
    done
    if [ -n "$BEST_CODEX" ]; then
      printf '%s\n' "$BEST_CODEX"
      return 0
    fi
  fi
  for candidate in /opt/homebrew/bin/codex /usr/local/bin/codex "$HOME/.local/bin/codex" "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 0
}

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "limit-continuer: unable to locate node executable" >&2
  exit 127
fi

RESOLVED_CODEX="$(find_codex "$NODE_BIN" || true)"
NODE_DIR="$(dirname "$NODE_BIN")"
PATH="$NODE_DIR:${PATH:-/usr/bin:/bin}"
if [ -n "$RESOLVED_CODEX" ]; then
  CODEX_DIR="$(dirname "$RESOLVED_CODEX")"
  PATH="$CODEX_DIR:$PATH"
  export CODEX_BIN="$RESOLVED_CODEX"
fi
export NODE_BIN
export PATH

exec "$NODE_BIN" "$@"
