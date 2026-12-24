// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";

/// @title MOA: the token of the Moa demo sale (testnet only, no value)
/// @notice Balances and transfer amounts are encrypted; only their owner can decrypt them.
/// @dev OpenZeppelin's ERC-7984 with one addition: the sale that deployed it is the only minter.
///      There is no owner, no pause and no premint. 6 decimals (the ERC7984 default).
contract MoaToken is ZamaBscConfig, ERC7984 {
    address public immutable sale;

    error OnlySale(address caller);

    constructor() ERC7984("Moa", "MOA", "") {
        sale = msg.sender;
    }

    /// @notice Mint an encrypted amount. The sale must have given this contract access to `amount`.
    function mint(address to, euint64 amount) external returns (euint64) {
        if (msg.sender != sale) revert OnlySale(msg.sender);
        return _mint(to, amount);
    }
}
