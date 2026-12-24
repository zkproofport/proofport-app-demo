// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {
    ERC7984ERC20Wrapper
} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// Stands in for BSC testnet's USDCMock: 6 decimals, anyone may mint.
contract LocalUsd is ERC20("USD Coin (Local)", "USDCLocal") {
    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// Stands in for BSC testnet's cUSDCMock: OpenZeppelin's own ERC-7984 wrapper of an ERC-20.
contract LocalConfidentialUsd is ZamaBscConfig, ERC7984ERC20Wrapper {
    constructor(ERC20 underlying_)
        ERC7984("Confidential USDC (Local)", "cUSDCLocal", "")
        ERC7984ERC20Wrapper(underlying_)
    {}
}

/// NOT a cryptographic verifier: the sale's own checks are what the tests using it exercise.
/// It accepts exactly the proof bytes 0xcafe. `mode` 1 answers false, 2 reverts.
contract BinanceVerifierDouble {
    uint256 public mode;

    function setMode(uint256 value) external {
        mode = value;
    }

    function verify(bytes calldata proof, bytes32[] calldata inputs) external view returns (bool) {
        require(mode != 2, "Verifier reverted");
        return mode != 1 && keccak256(proof) == keccak256(hex"cafe") && inputs.length == 133;
    }
}
