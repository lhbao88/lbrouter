#!/usr/bin/env bash
#
# One-command update for a brouter install already running under PM2 on the VPS.
#
# It does the safe, boring sequence you'd otherwise run by hand: pull the latest
# code (if this is a git checkout), install any new dependencies, rebuild the
# TypeScript, run the test suite as a gate, and only then reload the process so a
# broken build never replaces a working one.
#
#   First-time setup is in DEPLOY.md — this script is for updates after that.
#
# Usage, from the project root on the server:
#   ./deploy.sh              # pull, install, build, test, reload
#   ./deploy.sh --no-pull    # skip git pull (deploying code copied up manually)
#   ./deploy.sh --skip-tests # reload even if you can't run the suite here
#
set -euo pipefail

# Always operate from the project root, no matter where this is called from.
cd "$(dirname "$0")"

APP_NAME="brouter"
DO_PULL=1
RUN_TESTS=1

for arg in "$@"; do
  case "$arg" in
    --no-pull)    DO_PULL=0 ;;
    --skip-tests) RUN_TESTS=0 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }

# A missing .env is the most common first-run mistake — fail early and clearly
# rather than letting the server exit with "ADMIN_PASSWORD required" mid-reload.
if [[ ! -f .env ]]; then
  echo "ERROR: no .env in $(pwd). Copy .env.example to .env and fill it in first." >&2
  exit 1
fi

if [[ "$DO_PULL" -eq 1 ]]; then
  if [[ -d .git ]]; then
    say "Pulling latest code"
    git pull --ff-only
  else
    echo "Not a git checkout — skipping pull (use --no-pull to silence this)."
  fi
fi

say "Installing dependencies"
# `npm ci` is reproducible and fast, but needs a lockfile; fall back to install.
if [[ -f package-lock.json ]]; then
  npm ci
else
  npm install
fi

say "Building"
npm run build

if [[ "$RUN_TESTS" -eq 1 ]]; then
  say "Running tests (gate before reload)"
  npm test
else
  echo "Skipping tests (--skip-tests)."
fi

say "Reloading under PM2"
# reload = zero-downtime restart if PM2 already knows the app; otherwise start it
# fresh from the ecosystem file so a first deploy also works.
if pm2 describe "$APP_NAME" >/dev/null 2>&1; then
  pm2 reload "$APP_NAME" --update-env
else
  pm2 start ecosystem.config.cjs
  pm2 save
fi

say "Done"
pm2 status "$APP_NAME"
