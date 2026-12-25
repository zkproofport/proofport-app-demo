#!/usr/bin/env bash
# The Moa sale end to end on this machine; nothing is sent to a public chain.
#
#   scripts/moa-local-e2e.sh            both parts
#   scripts/moa-local-e2e.sh contract   e2e/moa-sale.test.ts: the page's own library
#                                       against a local anvil node that can decrypt
#   scripts/moa-local-e2e.sh browser    e2e/moa-sale-browser.test.ts: the built page in
#                                       headless Chromium against a local fork of BSC testnet
#   scripts/moa-local-e2e.sh browser -t 'iPhone'   more arguments go to vitest
#
# The browser part encrypts with the real testnet encryption service, for a
# throwaway wallet made in the test, and reads the fork's state from
# BNB_SMART_CHAIN_TESTNET_RPC_URL (default: the page's own public RPC). It
# rebuilds .next with the fork's sale address, so run `npm run build` again
# before using that directory for anything else; this script removes it.
#
# Needs: forge/anvil 1.4.3 on PATH ($HOME/.foundry/bin), `npm ci` here and in
# contracts/, and for the browser `npx playwright-core install chromium-headless-shell webkit`.
set -euo pipefail

part=${1:-both}
case "$part" in both|contract|browser) ;; *) echo "Unknown part '$part'. Known: both, contract, browser." >&2; exit 2 ;; esac

REPO=$(git rev-parse --show-superproject-working-tree)
REPO=${REPO:-$(git rev-parse --show-toplevel)}
DEMO="$REPO/proofport-app-demo"
[[ -d "$DEMO/contracts" ]] || DEMO="$REPO"
cd "$DEMO"
shift || true
[[ -d contracts/node_modules/@openzeppelin ]] || { echo "Run 'npm ci' in contracts/ first." >&2; exit 1; }
LOGS=$(mktemp -d)
echo "logs: $LOGS"
pids=()
cleanup() { for pid in "${pids[@]:-}"; do [[ -n "$pid" ]] && kill "$pid" 2>/dev/null || true; done; }
trap cleanup EXIT

free_port() { node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"; }
wait_http() { # url, pid, log
  for _ in $(seq 1 60); do
    curl -s -o /dev/null -X POST -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$1" && return 0
    kill -0 "$2" 2>/dev/null || { echo "The server for $1 stopped:" >&2; cat "$3" >&2; exit 1; }
    sleep 1
  done
  echo "No answer from $1 after 60 seconds." >&2; cat "$3" >&2; exit 1
}

(cd contracts && forge build)

if [[ "$part" != browser ]]; then
  port=$(free_port)
  anvil --port "$port" --silent > "$LOGS/anvil.log" 2>&1 & pids+=($!)
  export MOA_E2E_RPC="http://127.0.0.1:$port"
  wait_http "$MOA_E2E_RPC" "${pids[${#pids[@]}-1]}" "$LOGS/anvil.log"
  (cd contracts && ANVIL_RPC_URL="$MOA_E2E_RPC" forge test --match-contract MoaLocalStackTest)
  npx vitest run --config vitest.config.moa.mts e2e/moa-sale.test.ts
fi

if [[ "$part" != contract ]]; then
  # The first contract of a key used only here, so its address is known before the page is built.
  sale=$(node -e "const {Wallet,getCreateAddress,id}=require('ethers');console.log(getCreateAddress({from:new Wallet(id('moa local e2e deployer')).address,nonce:0}))")
  NEXT_PUBLIC_MOA_FORK_SALE_ADDRESS="$sale" npm run build
  trap 'cleanup; rm -rf "$DEMO/.next"' EXIT
  fork_url=${BNB_SMART_CHAIN_TESTNET_RPC_URL:-$(sed -n "s/^export const BSC_TESTNET_RPC = '\(.*\)';$/\1/p" lib/moa-sale.ts)}
  port=$(free_port)
  anvil --port "$port" --fork-url "$fork_url" --chain-id 97 --silent > "$LOGS/fork.log" 2>&1 & pids+=($!)
  export MOA_E2E_FORK_RPC="http://127.0.0.1:$port"
  wait_http "$MOA_E2E_FORK_RPC" "${pids[${#pids[@]}-1]}" "$LOGS/fork.log"
  web=$(free_port)
  npx next start -p "$web" > "$LOGS/web.log" 2>&1 & pids+=($!)
  export MOA_E2E_SALE="$sale" MOA_E2E_URL="http://localhost:$web"
  wait_http "$MOA_E2E_URL" "${pids[${#pids[@]}-1]}" "$LOGS/web.log"
  npx vitest run --config vitest.config.moa.mts e2e/moa-sale-browser.test.ts "$@"
fi
