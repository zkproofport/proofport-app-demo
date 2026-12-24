#!/usr/bin/env bash
# The testnet wallet that pays network fees for the page's own test wallets
# (app/api/test-fee). Run by hand; safe to run again.
#
#   scripts/setup-fee-wallet.sh create            make the key in Secret Manager and let the demo read it
#   scripts/setup-fee-wallet.sh address           print the wallet's address and balances
#   scripts/setup-fee-wallet.sh fund 97 0.06      send testnet coins to it from PRIVATE_KEY (testnets only)
#
# The key is never printed. `fund` takes PRIVATE_KEY from the environment, or
# from circuits/.env.development. Needs gcloud and foundry's cast on PATH.
set -euo pipefail
PROJECT=masselabs-zkproofport SECRET=demo-testnet-fee-key
READER=serviceAccount:491923400813-compute@developer.gserviceaccount.com
REPO=$(git rev-parse --show-superproject-working-tree); REPO=${REPO:-$(git rev-parse --show-toplevel)}
rpc() { case "$1" in 97) echo https://bsc-testnet-rpc.publicnode.com ;; 91342) echo https://sepolia-rpc.giwa.io ;; *) echo "Unknown testnet '$1'. Known: 97, 91342." >&2; return 1 ;; esac; }
address() { ETH_KEY=$(gcloud secrets versions access latest --secret "$SECRET" --project "$PROJECT") python3 -c 'import os,subprocess;print(subprocess.run(["cast","wallet","address","--private-key",os.environ["ETH_KEY"]],capture_output=True,text=True,check=True).stdout.strip())'; }

case "${1:-}" in
  create)
    if gcloud secrets describe "$SECRET" --project "$PROJECT" >/dev/null 2>&1; then echo "$SECRET already exists; kept."
    else printf '0x%s' "$(openssl rand -hex 32)" | gcloud secrets create "$SECRET" --project "$PROJECT" --replication-policy automatic --data-file=- --quiet; fi
    gcloud secrets add-iam-policy-binding "$SECRET" --project "$PROJECT" --member "$READER" --role roles/secretmanager.secretAccessor --quiet >/dev/null
    address ;;
  address)
    to=$(address); echo "$to"
    for chain in 97 91342; do echo "$chain: $(cast balance "$to" --rpc-url "$(rpc $chain)" --ether)"; done ;;
  fund)
    url=$(rpc "${2:?chain id}"); amount=${3:?amount in coins}
    [[ $(cast chain-id --rpc-url "$url") == "$2" ]] || { echo "The RPC is not chain $2." >&2; exit 1; }
    if [[ -z "${PRIVATE_KEY:-}" ]]; then PRIVATE_KEY=$(sed -n 's/^PRIVATE_KEY=//p' "$REPO/circuits/.env.development" | tr -d "\"'"); fi
    to=$(address)
    cast send "$to" --value "${amount}ether" --private-key "$PRIVATE_KEY" --rpc-url "$url" --json | python3 -c 'import json,sys;r=json.load(sys.stdin);print(r["transactionHash"],"status",r["status"])' ;;
  *) echo "Usage: $0 create | address | fund <97|91342> <amount>" >&2; exit 2 ;;
esac
