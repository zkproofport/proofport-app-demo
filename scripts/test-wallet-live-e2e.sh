#!/usr/bin/env bash
# The page's own test wallet on the real testnets, against a running demo.
#
#   scripts/test-wallet-live-e2e.sh https://stg-demo.zkproofport.app
#   scripts/test-wallet-live-e2e.sh local     serve the current .next build, with the real fee key
#
# Each run spends one fee grant on BSC testnet and one on GIWA Sepolia from the
# fee wallet (scripts/setup-fee-wallet.sh). `local` needs `npm run build` and gcloud.
set -euo pipefail
target=${1:?Give the demo URL, or local}
cd "$(git rev-parse --show-toplevel)"
if [[ "$target" == local ]]; then
  port=${CHECK_PORT:-3300}; target=http://localhost:$port
  if curl -s -o /dev/null "$target"; then echo "Port $port is in use. Set CHECK_PORT to a free one." >&2; exit 1; fi
  DEMO_TESTNET_FEE_KEY=$(gcloud secrets versions access latest --secret demo-testnet-fee-key --project masselabs-zkproofport) node_modules/.bin/next start -p "$port" & server=$!
  trap 'kill $server 2>/dev/null || true' EXIT
  for _ in $(seq 60); do curl -s -o /dev/null "$target" && break; sleep 1; done
fi
DEMO_URL=$target npx vitest run --config vitest.config.test-wallet.mts
