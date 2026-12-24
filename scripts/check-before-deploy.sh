#!/usr/bin/env bash
# What a demo deploy must pass: types, unit tests, a production build, and every
# demo that only asks for a proof opened in a phone browser, up to the link that
# opens the app. deploy.yml runs it before building the image.
#
#   scripts/check-before-deploy.sh https://stg-relay.zkproofport.app
#
# Makes one pending request per demo on that relay. Needs `npm ci` and
# `npx playwright-core install chromium-headless-shell`; CHECK_PORT (3300) must be free.
set -euo pipefail
RELAY=${1:?Give the relay URL, for example https://stg-relay.zkproofport.app}
cd "$(git rev-parse --show-toplevel)"
PORT=${CHECK_PORT:-3300}
URL=http://localhost:$PORT
if curl -s -o /dev/null "$URL"; then echo "Port $PORT is in use; the check would test another build. Set CHECK_PORT to a free one." >&2; exit 1; fi

npm run typecheck
npm test
# Only from here: the unit tests check the page's own default relay.
export NEXT_PUBLIC_RELAY_URL=$RELAY RELAY_URL=$RELAY
npm run build
node_modules/.bin/next start -p "$PORT" & SERVER=$!
trap 'kill $SERVER 2>/dev/null || true' EXIT
for _ in $(seq 60); do
  kill -0 $SERVER 2>/dev/null || { echo "The demo did not start." >&2; exit 1; }
  curl -s -o /dev/null "$URL" && break
  sleep 1
done
DEMO_URL=$URL npx vitest run --config vitest.config.e2e.mts e2e/phone-app-link-browser.test.ts
