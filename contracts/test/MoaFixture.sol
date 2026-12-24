// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MoaSale} from "../src/MoaSale.sol";

/// Public inputs an honest prover would produce. Written out independently of MoaSale's own
/// helpers, so a wrong constant there turns these tests red.
library MoaFixture {
    uint256 internal constant P = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    /// core's BINANCE_SIGNER_SET.root.
    bytes32 internal constant SIGNER_ROOT = 0xb946b9871beba76f671c96ac51af6b36a884695bb4a4d43b4951601ce773d9ba;
    /// core's getPinnedOprfKeyHash('staging', 'binance_attestation').
    bytes32 internal constant OPRF_KEY_HASH = 0x2017e23a0f09fa9fcf236e18814ae9d2456a566a93eb9b711a31a30880984662;
    /// core's reduceOprfName("demo.zkproofport.app").
    bytes32 internal constant DOMAIN_FIELD = 0x0fd195923d45a11d40ac6c6d66108ede0763262945cd8c62a90491a5e3c13a32;

    function domain(address target, string memory name, string memory version, uint256 chainId)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                target
            )
        );
    }

    function action(address buyer) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("Buy(address buyer)"), buyer));
    }

    function reduce(string memory name) internal pure returns (bytes32) {
        return bytes32(uint256(keccak256(bytes(name))) % P);
    }

    function put(bytes32[] memory p, uint256 offset, bytes32 value) internal pure {
        for (uint256 i; i < 32; ++i) {
            p[offset + i] = bytes32(uint256(uint8(value[i])));
        }
    }

    function inputs(MoaSale sale, address buyer, bytes32 nullifier) internal view returns (bytes32[] memory p) {
        p = new bytes32[](133);
        put(p, 32, domain(address(sale), "Moa", "1", block.chainid));
        put(p, 64, action(buyer));
        put(p, 96, SIGNER_ROOT);
        p[128] = OPRF_KEY_HASH;
        p[129] = DOMAIN_FIELD;
        p[130] = reduce(sale.roundScope(sale.currentRound()));
        p[131] = nullifier;
        p[132] = bytes32(block.timestamp);
    }
}
