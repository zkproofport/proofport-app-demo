#!/usr/bin/env bash
# Publish the Moa sources on the BSC testnet explorer and check they are there.
#
#   scripts/verify-moa-source.sh
#
# Reads the sale and token addresses and the constructor arguments from
# contracts/broadcast (written by deploy-demo-contract.sh moa-sale --broadcast),
# so it verifies the last deployment made from this checkout. ETHERSCAN_API_KEY
# comes from the circuits checkout's .env.development and is only exported.
# MOA_SOURCE_VERIFIER=sourcify publishes to Sourcify instead, which needs no key.
#
# Needs: forge and cast 1.4.3 on PATH, jq, `npm ci` in contracts/.
set -euo pipefail

REPO=$(git rev-parse --show-superproject-working-tree)
REPO=${REPO:-$(git rev-parse --show-toplevel)}
DEMO="$REPO/proofport-app-demo"
[[ -d "$DEMO/contracts" ]] || DEMO="$REPO"
RPC=https://bsc-testnet-rpc.publicnode.com
RUN="$DEMO/contracts/broadcast/DeployMoaSale.s.sol/97/run-latest.json"
[[ -f "$RUN" ]] || { echo "No broadcast record at $RUN." >&2; exit 1; }

verifier=${MOA_SOURCE_VERIFIER:-etherscan}
case "$verifier" in
  etherscan)
    ETHERSCAN_API_KEY=$(set -a; . "$REPO/circuits/.env.development"; printf %s "${ETHERSCAN_API_KEY:-}")
    [[ -n "$ETHERSCAN_API_KEY" ]] || { echo "ETHERSCAN_API_KEY is not set in circuits/.env.development." >&2; exit 1; }
    export ETHERSCAN_API_KEY
    flags=(--verifier etherscan --verifier-url "https://api.etherscan.io/v2/api?chainid=97")
    ;;
  sourcify) flags=(--verifier sourcify) ;;
  *) echo "Unknown MOA_SOURCE_VERIFIER '$verifier'. Known: etherscan, sourcify." >&2; exit 2 ;;
esac

sale=$(jq -r '[.transactions[] | select(.transactionType=="CREATE" and .contractName=="MoaSale")][0].contractAddress' "$RUN")
[[ "$sale" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "No MoaSale in $RUN." >&2; exit 1; }
token=$(cast call "$sale" 'token()(address)' --rpc-url "$RPC")
args=()
while IFS= read -r value; do args+=("$value"); done < <(jq -r '[.transactions[] | select(.contractName=="MoaSale")][0].arguments[]' "$RUN")
encoded=$(cast abi-encode 'constructor(address,address,address,address,address,bytes32,bytes32)' "${args[@]}")

cd "$DEMO/contracts"
forge verify-contract "$sale" src/MoaSale.sol:MoaSale --chain 97 --constructor-args "$encoded" --watch "${flags[@]}"
forge verify-contract "$token" src/MoaToken.sol:MoaToken --chain 97 --watch "${flags[@]}"
