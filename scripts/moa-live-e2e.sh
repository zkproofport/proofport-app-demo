#!/usr/bin/env bash
# The deployed Moa tab against BSC testnet, with a throwaway wallet.
#
#   scripts/moa-live-e2e.sh https://stg-demo.zkproofport.app
#
# Sends real testnet transactions: the deployer (PRIVATE_KEY in the circuits
# checkout's .env.development, exported and never printed) lends 0.002 tBNB and
# gets the rest back. It must have no other transaction in flight, so do not run
# this beside a deployment. Makes one request on the relay the page uses.
#
# Needs: `npm ci` here and `npx playwright-core install chromium-headless-shell`.
set -euo pipefail

export MOA_LIVE_URL=${1:?Give the demo URL, for example https://stg-demo.zkproofport.app}
REPO=$(git rev-parse --show-superproject-working-tree)
REPO=${REPO:-$(git rev-parse --show-toplevel)}
ENV_FILE="$REPO/circuits/.env.development"
[[ -f "$ENV_FILE" ]] || { echo "Missing $ENV_FILE (funding key)." >&2; exit 1; }
MOA_LIVE_FUNDER_KEY=$(set -a; . "$ENV_FILE"; printf %s "${PRIVATE_KEY:-}")
[[ -n "$MOA_LIVE_FUNDER_KEY" ]] || { echo "PRIVATE_KEY is not set in $ENV_FILE." >&2; exit 1; }
export MOA_LIVE_FUNDER_KEY
cd "$(git rev-parse --show-toplevel)"
npx vitest run --config vitest.config.moa.mts e2e/moa-live.test.ts
