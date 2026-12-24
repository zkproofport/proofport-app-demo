// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";

/// Puts the cleartext FHEVM stack onto the anvil node at ANVIL_RPC_URL, for
/// scripts/moa-local-e2e.sh. Skipped when that is not set.
contract MoaLocalStackTest is TestFhevm {
    function test_localNodeCarriesTheEncryptionStack() public {
        vm.skip(bytes(vm.envOr("ANVIL_RPC_URL", string(""))).length == 0);
        fhevm.createSelectFork(getFhevmChain("anvil"));
        assertEq(block.chainid, 31337);
    }
}
