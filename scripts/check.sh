#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
case "${1:-}" in
    '') [ "$#" -eq 0 ] || { echo 'Usage: scripts/check.sh [--no-e2e]' >&2; exit 2; } ;;
    --no-e2e) [ "$#" -eq 1 ] || { echo 'Usage: scripts/check.sh [--no-e2e]' >&2; exit 2; } ;;
    *) echo 'Usage: scripts/check.sh [--no-e2e]' >&2; exit 2 ;;
esac

command -v python >/dev/null 2>&1 || {
    echo 'Python missing. Create and activate a venv: python3 -m venv .venv && . .venv/bin/activate' >&2
    exit 1
}
echo '==> Ruff'
python -c 'import ruff' 2>/dev/null || {
    echo 'Install Python dev dependencies: python -m pip install -e ".[dev]"' >&2
    exit 1
}
python -m ruff check src tests tools

echo '==> Pytest'
python -c 'import pytest' 2>/dev/null || {
    echo 'Install Python dev dependencies: python -m pip install -e ".[dev]"' >&2
    exit 1
}
python -m pytest -q

echo '==> Build package'
command -v npm >/dev/null 2>&1 || {
    echo 'npm missing. Install Node.js and npm: nvm install 22' >&2
    exit 1
}
npm run build --prefix packages/face-capture

echo '==> JS app tests'
command -v node >/dev/null 2>&1 || {
    echo 'Node.js missing. Install Node.js and npm: nvm install 22' >&2
    exit 1
}
node --test tests/js/*.test.mjs

echo '==> Package tests'
npm test --prefix packages/face-capture

if [ "${1:-}" = '--no-e2e' ]; then
    echo '==> Browser e2e: SKIPPED (--no-e2e)'
else
    echo '==> Browser e2e'
    if [ ! -d node_modules/@playwright/test ]; then
        echo 'Install the browser test dependencies from the repository root: npm ci' >&2
        exit 1
    fi
    npm run test:e2e --prefix packages/face-capture
fi
