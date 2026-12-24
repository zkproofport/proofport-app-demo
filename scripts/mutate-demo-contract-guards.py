#!/usr/bin/env python3
"""
Break each guard of the demo contracts on purpose and check that a Foundry
test notices.

WHY THIS EXISTS. GiwaDemoVault and SsiatDrop pick one of three verifiers by
the caller's `signerVariant` (a proof verifies only on the verifier of the
package that made it) and refuse a statement time `attested_at` outside
900 s behind / 300 s ahead of the block. A routing slip or an off-by-one in
the window passes every happy-path test, so each guard is broken here once.
MoaSale's guards are its proof binding (buyer, contract, round, issuer list,
OPRF key), the encrypted limit, what is credited, and who may decrypt.

At every step it checks that (1) the substitution matched exactly once,
(2) `forge test --match-contract <suite>` exits non-zero with at least one
[FAIL], and (3) the file is restored byte-identical (sha256).

Prerequisites: forge 1.4.3 on PATH ($HOME/.foundry/bin), `npm ci` in contracts/.

Usage (from anywhere in the workspace):
    python3 proofport-app-demo/scripts/mutate-demo-contract-guards.py [src/MoaSale.sol ...]
With no path, every contract is mutated.

Exit code is 0 only when every mutation was applied, caught, and reverted.
"""

from __future__ import annotations

import hashlib
import subprocess
import sys
from pathlib import Path


def project_home() -> Path:
    def ask(*args: str) -> str:
        return subprocess.run(["git", *args], capture_output=True, text=True, check=True).stdout.strip()

    home = ask("rev-parse", "--show-superproject-working-tree") or ask("rev-parse", "--show-toplevel")
    return Path(home)


HOME = project_home()
CONTRACTS = HOME / "proofport-app-demo" / "contracts"
if not CONTRACTS.is_dir():
    CONTRACTS = HOME / "contracts"
if not (CONTRACTS / "foundry.toml").is_file():
    sys.exit(f"No Foundry project at {CONTRACTS}.")

# (name, original, replacement)
SIGNER_PACKAGE_MUTATIONS = [
    ("android routed to the standard verifier",
     "if (signerVariant == SIGNER_ANDROID) return VERIFIER_ANDROID;",
     "if (signerVariant == SIGNER_ANDROID) return VERIFIER_STANDARD;"),
    ("android_factory routed to the android verifier",
     "if (signerVariant == SIGNER_ANDROID_FACTORY) return VERIFIER_ANDROID_FACTORY;",
     "if (signerVariant == SIGNER_ANDROID_FACTORY) return VERIFIER_ANDROID;"),
    ("unknown variant falls back to standard",
     "revert UnknownSignerVariant(signerVariant);",
     "return VERIFIER_STANDARD;"),
    ("max age one second longer",
     "attestedAt + ATTESTED_AT_MAX_AGE < block.timestamp",
     "attestedAt + ATTESTED_AT_MAX_AGE <= block.timestamp"),
    ("max future one second shorter",
     "attestedAt > block.timestamp + ATTESTED_AT_MAX_FUTURE",
     "attestedAt >= block.timestamp + ATTESTED_AT_MAX_FUTURE"),
    ("u64 range check removed",
     "if (attestedAt > type(uint64).max) revert AttestedAtNotUint64(attestedAt);",
     ""),
    ("freshness check never called",
     "_checkAttestedAt(publicInputs[ATTESTED_AT_INDEX]);",
     ""),
    ("android verifier bytecode check removed",
     "if (VERIFIER_ANDROID.code.length == 0) revert ContractNotDeployed(VERIFIER_ANDROID);",
     ""),
]

MOA_SALE_MUTATIONS = [
    ("proof not bound to the buyer",
     "if (hashes[2] != buyActionHash(buyer)) revert WrongBuyAction();", ""),
    ("buy checks a proof for someone other than the caller",
     "_check(msg.sender, signerVariant, proof, publicInputs);", "_check(tx.origin, signerVariant, proof, publicInputs);"),
    ("proof not bound to this contract",
     "if (hashes[1] != domainSeparator()) revert WrongBuyDomain();", ""),
    ("a plain signal accepted",
     "if (hashes[0] != bytes32(0)) revert IdentityProofNotAllowed();", ""),
    ("any issuer list accepted",
     "if (hashes[3] != signerRoot) revert UntrustedIssuer();", ""),
    ("any OPRF key accepted",
     "if (publicInputs[OPRF_KEY_HASH_INDEX] != oprfKeyHash) revert WrongOprfKey();", ""),
    ("any OPRF domain accepted",
     "if (publicInputs[OPRF_DOMAIN_INDEX] != oprfName(OPRF_DOMAIN)) revert WrongOprfDomain();", ""),
    ("any scope accepted",
     "if (publicInputs[SCOPE_INDEX] != oprfName(roundScope(round))) revert WrongRoundScope(round);", ""),
    ("one scope for every round",
     "abi.encode(block.chainid, address(this), round)", "abi.encode(block.chainid, address(this), uint256(0))"),
    ("aliased field elements accepted",
     "if (uint256(publicInputs[i]) >= FIELD_MODULUS) revert InvalidPublicInputField(i);", ""),
    ("the modulus itself accepted",
     "uint256(publicInputs[i]) >= FIELD_MODULUS", "uint256(publicInputs[i]) > FIELD_MODULUS"),
    ("wide byte inputs accepted",
     "if (value > 255) revert InvalidPublicInputByte(i);", ""),
    ("max age one second longer",
     "attestedAt + ATTESTED_AT_MAX_AGE < block.timestamp", "attestedAt + ATTESTED_AT_MAX_AGE + 1 < block.timestamp"),
    ("max age one second shorter",
     "attestedAt + ATTESTED_AT_MAX_AGE < block.timestamp", "attestedAt + ATTESTED_AT_MAX_AGE <= block.timestamp"),
    ("max future one second shorter",
     "attestedAt > block.timestamp + ATTESTED_AT_MAX_FUTURE", "attestedAt >= block.timestamp + ATTESTED_AT_MAX_FUTURE"),
    ("max future one second longer",
     "attestedAt > block.timestamp + ATTESTED_AT_MAX_FUTURE", "attestedAt > block.timestamp + ATTESTED_AT_MAX_FUTURE + 1"),
    ("u64 range check removed",
     "if (attestedAt > type(uint64).max) revert AttestedAtNotUint64(attestedAt);", ""),
    ("freshness never checked",
     "_checkAttestedAt(uint256(publicInputs[ATTESTED_AT_INDEX]));", ""),
    ("a verifier answering false accepted",
     "if (!valid) revert InvalidProof();", ""),
    ("limit ignores earlier purchases",
     "FHE.sub(LIMIT_PER_ROUND, before)", "FHE.asEuint64(LIMIT_PER_ROUND)"),
    ("limit excludes its own last unit",
     "FHE.le(requested,", "FHE.lt(requested,"),
    ("limit not applied to the payment",
     "FHE.select(withinLimit, requested, FHE.asEuint64(0))", "requested"),
    ("limit checked with a sum that can wrap",
     "FHE.le(requested, FHE.sub(LIMIT_PER_ROUND, before))", "FHE.le(FHE.add(before, requested), LIMIT_PER_ROUND)"),
    ("tokens credited for what was asked, not paid",
     "token.mint(msg.sender, paid);", "FHE.allowTransient(toPay, address(token)); token.mint(msg.sender, toPay);"),
    ("total counts what was asked, not paid",
     "euint64 total = FHE.add(before, paid);", "euint64 total = FHE.add(before, toPay);"),
    ("total never stored",
     "_purchased[nullifier] = total;", ""),
    ("limit kept per wallet instead of per nullifier",
     "bytes32 nullifier = _check(msg.sender, signerVariant, proof, publicInputs);",
     "bytes32 nullifier = bytes32(uint256(uint160(msg.sender))); _check(msg.sender, signerVariant, proof, publicInputs);"),
    ("another phone type gets its own limit",
     "bytes32 nullifier = _check(msg.sender, signerVariant, proof, publicInputs);",
     "bytes32 nullifier = bytes32(uint256(_check(msg.sender, signerVariant, proof, publicInputs)) + signerVariant);"),
    ("android proofs sent to the iPhone verifier",
     "if (signerVariant == SIGNER_ANDROID) return verifierAndroid;", "if (signerVariant == SIGNER_ANDROID) return verifierStandard;"),
    ("android factory proofs sent to the android verifier",
     "return verifierAndroidFactory;", "return verifierAndroid;"),
    ("iPhone proofs sent to the android verifier",
     "return verifierStandard;", "return verifierAndroid;"),
    ("unknown signer package falls back to the iPhone verifier",
     "revert UnknownSignerVariant(signerVariant);", "return verifierStandard;"),
    ("unknown signer package treated as android factory",
     "if (signerVariant == SIGNER_ANDROID_FACTORY) return", "if (signerVariant >= SIGNER_ANDROID_FACTORY) return"),
    ("operator check removed",
     "if (!usd.isOperator(msg.sender, address(this))) revert PaymentNotAuthorized();", ""),
    ("payment sent to the sale instead of the treasury",
     "usd.confidentialTransferFrom(msg.sender, treasury, toPay)", "usd.confidentialTransferFrom(msg.sender, address(this), toPay)"),
    ("buyer cannot read the running total",
     "FHE.allow(total, msg.sender);", ""),
    ("sale loses access to the running total",
     "FHE.allowThis(total);", ""),
    ("running total made public",
     "FHE.allow(total, msg.sender);", "FHE.allow(total, msg.sender); FHE.makePubliclyDecryptable(total);"),
    ("buyer cannot read the purchased amount",
     "FHE.allowThis(paid);", ""),
    ("zero OPRF key accepted at deployment",
     " || oprfKeyHash_ == bytes32(0)", ""),
    ("iPhone verifier bytecode check removed",
     "if (verifierStandard_.code.length == 0) revert ContractNotDeployed(verifierStandard_);", ""),
    ("android verifier bytecode check removed",
     "if (verifierAndroid_.code.length == 0) revert ContractNotDeployed(verifierAndroid_);", ""),
    ("android factory verifier bytecode check removed",
     "if (verifierAndroidFactory_.code.length == 0) revert ContractNotDeployed(verifierAndroidFactory_);", ""),
]

MOA_TOKEN_MUTATIONS = [
    ("anyone may mint",
     "if (msg.sender != sale) revert OnlySale(msg.sender);", ""),
]

# source file -> (test contract, mutations)
TARGETS = {
    "src/GiwaDemoVault.sol": ("GiwaDemoVaultTest", SIGNER_PACKAGE_MUTATIONS),
    "src/SsiatDrop.sol": ("SsiatDropTest", SIGNER_PACKAGE_MUTATIONS),
    "src/MoaSale.sol": ("MoaSaleTest", MOA_SALE_MUTATIONS),
    "src/MoaToken.sol": ("MoaSaleTest", MOA_TOKEN_MUTATIONS),
}


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    failures = 0
    chosen = sys.argv[1:] or list(TARGETS)
    for rel in chosen:
        if rel not in TARGETS:
            sys.exit(f"Unknown contract {rel}. Known: {', '.join(TARGETS)}.")
    for rel in chosen:
        suite, mutations = TARGETS[rel]
        path = CONTRACTS / rel
        original = path.read_text()
        digest = sha(path)
        try:
            for name, old, new in mutations:
                count = original.count(old)
                if count != 1:
                    print(f"NOT APPLIED  {rel}: {name} (pattern matched {count} times)")
                    failures += 1
                    continue
                path.write_text(original.replace(old, new))
                if path.read_text() == original:
                    print(f"NOT APPLIED  {rel}: {name} (file unchanged)")
                    failures += 1
                    continue
                run = subprocess.run(["forge", "test", "--match-contract", suite],
                                     cwd=CONTRACTS, capture_output=True, text=True)
                failed = sum(1 for line in run.stdout.splitlines() if line.startswith("[FAIL"))
                ran = [line for line in run.stdout.splitlines() if line.startswith("Suite result")]
                if run.returncode != 0 and failed > 0:
                    print(f"CAUGHT       {rel}: {name} ({failed} failing; {' '.join(ran)})")
                else:
                    print(f"NOT CAUGHT   {rel}: {name} (exit {run.returncode}, {failed} failing; {' '.join(ran)})")
                    if run.returncode != 0:
                        print(run.stdout[-2000:], run.stderr[-2000:])
                    failures += 1
        finally:
            path.write_text(original)
        if sha(path) != digest:
            print(f"NOT RESTORED {rel}")
            failures += 1
    total = sum(len(TARGETS[rel][1]) for rel in chosen)
    print(f"{total - failures} of {total} mutations applied, caught and reverted.")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
