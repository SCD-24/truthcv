#!/usr/bin/env bash
#
# Run TruthCV's checks (lint or test) from any checkout, including a forest
# worktree.
#
# A git worktree gets the tracked files and nothing else: no .venv, and no
# web/node_modules or agent/node_modules. Both live beside the MAIN checkout
# and are shared, so this script resolves the main checkout from git's common
# dir and links the node_modules directories in if they are missing (the
# symlink convention .gitignore already documents) rather than reinstalling
# hundreds of megabytes per worktree.
#
# Usage: scripts/check.sh lint          (import boundaries + TypeScript typecheck)
#        scripts/check.sh imports       (import-linter layer contract only)
#        scripts/check.sh test         (all three suites)
#        scripts/check.sh test-python
#        scripts/check.sh test-web
#        scripts/check.sh test-agent
#        scripts/check.sh run <cmd...>
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

# In a worktree, --git-common-dir points at the MAIN checkout's .git; in the
# main checkout it points at its own. Its parent is the main working tree,
# which owns the shared .venv and node_modules.
main_root="$(cd "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")" && pwd)"

link_node_modules() {
  local pkg="$1"
  if [ ! -e "$repo_root/$pkg/node_modules" ] && [ -d "$main_root/$pkg/node_modules" ]; then
    ln -s "$main_root/$pkg/node_modules" "$repo_root/$pkg/node_modules"
  fi
}

link_node_modules web
link_node_modules agent

pytest_bin="$main_root/.venv/bin/pytest"
[ -x "$pytest_bin" ] || pytest_bin="pytest"

lint_imports_bin="$main_root/.venv/bin/lint-imports"
[ -x "$lint_imports_bin" ] || lint_imports_bin="lint-imports"

case "${1:-}" in
  imports)
    "$lint_imports_bin"
    ;;
  lint)
    "$lint_imports_bin"
    npm --prefix web run lint
    npm --prefix web run typecheck
    npm --prefix agent run typecheck
    ;;
  test)
    "$pytest_bin" -q
    npm --prefix web run test
    npm --prefix agent run test
    node --test browser/session-server.test.js
    bash agent/test-prompt-render.sh
    ;;
  test-python)
    "$pytest_bin" -q
    ;;
  test-web)
    npm --prefix web run test
    ;;
  test-agent)
    npm --prefix agent run test
    ;;
  test-browser)
    node --test browser/session-server.test.js
    ;;
  run)
    shift
    if [ "$#" -eq 0 ]; then
      echo "usage: scripts/check.sh run <cmd...>" >&2
      exit 2
    fi
    exec "$@"
    ;;
  *)
    echo "usage: scripts/check.sh {lint|imports|test|test-python|test-web|test-agent|test-browser|run}" >&2
    exit 2
    ;;
esac
