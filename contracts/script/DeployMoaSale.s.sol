// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {Vm} from "forge-std/Vm.sol";
import {MoaSale} from "../src/MoaSale.sol";
import {MoaToken} from "../src/MoaToken.sol";

/// @notice Deploy the Moa sale on BSC testnet. The sale deploys its own MOA token.
/// @dev Run it with scripts/deploy-demo-contract.sh moa-sale, which only simulates unless told to
///      broadcast. Prerequisites: Foundry 1.4.3, `npm ci` in contracts/, and the deployer key exported
///      as PRIVATE_KEY by the shell; it is read with vm.envUint so it never appears on a command line.
///      Payments go to the deployer.
///
///      Changing OPRF_KEY_HASH (or any other pin) here and deploying again starts a SEPARATE sale
///      with its own token and its own limits. The deployed one cannot be changed.
contract DeployMoaSale {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// Confidential USDC (Mock): the ERC-7984 test USD on BSC testnet.
    address public constant CONFIDENTIAL_USD = 0xbD875FBC6048461f703691793049Da082CeF9e78;
    /// circuits/deployments/97: the `binance_attestation` verifiers, one per signer package.
    address public constant VERIFIER_STANDARD = 0x07fbD7Ec04a30e52bcF63d7BEB89af7248e21446;
    address public constant VERIFIER_ANDROID = 0xE67D6164CB401f0755C288d79eE8408955557542;
    address public constant VERIFIER_ANDROID_FACTORY = 0x4502104005440668Bb05221Dd0CD7cF05f1eC0C2;
    /// core's BINANCE_SIGNER_SET.root.
    bytes32 public constant SIGNER_ROOT = 0xb946b9871beba76f671c96ac51af6b36a884695bb4a4d43b4951601ce773d9ba;
    /// core's getPinnedOprfKeyHash('staging', 'binance_attestation').
    bytes32 public constant OPRF_KEY_HASH = 0x2017e23a0f09fa9fcf236e18814ae9d2456a566a93eb9b711a31a30880984662;

    event MoaSaleDeployed(address indexed sale, address indexed token, string firstScope, bytes32 domainSeparator);

    function run() external returns (MoaSale sale) {
        require(block.chainid == 97, "Moa is deployed on BSC testnet only");
        uint256 key = VM.envUint("PRIVATE_KEY");
        address treasury = VM.addr(key);
        VM.startBroadcast(key);
        sale = _deploySale(treasury);
        VM.stopBroadcast();
        _checkSale(sale, treasury);
        emit MoaSaleDeployed(address(sale), address(sale.token()), sale.roundScope(0), sale.domainSeparator());
    }

    function _deploySale(address treasury) internal returns (MoaSale) {
        return new MoaSale(
            IERC7984(CONFIDENTIAL_USD),
            VERIFIER_STANDARD,
            VERIFIER_ANDROID,
            VERIFIER_ANDROID_FACTORY,
            treasury,
            SIGNER_ROOT,
            OPRF_KEY_HASH
        );
    }

    function _checkSale(MoaSale sale, address treasury) internal view {
        MoaToken token = sale.token();
        require(address(sale).code.length != 0 && address(token).code.length != 0, "Missing bytecode");
        require(token.sale() == address(sale), "Token minter mismatch");
        require(address(sale.usd()) == CONFIDENTIAL_USD, "Payment token mismatch");
        require(IERC7984(CONFIDENTIAL_USD).decimals() == token.decimals(), "One test USD is not one MOA");
        require(sale.verifierFor(0) == VERIFIER_STANDARD, "iPhone verifier mismatch");
        require(sale.verifierFor(1) == VERIFIER_ANDROID, "Android verifier mismatch");
        require(sale.verifierFor(2) == VERIFIER_ANDROID_FACTORY, "Android factory verifier mismatch");
        require(sale.treasury() == treasury, "Treasury mismatch");
        require(sale.signerRoot() == SIGNER_ROOT, "Issuer root mismatch");
        require(sale.oprfKeyHash() == OPRF_KEY_HASH, "OPRF key hash mismatch");
        require(sale.PUBLIC_INPUT_COUNT() == 133, "Public input layout mismatch");
        require(sale.LIMIT_PER_ROUND() == 1_000e6, "Limit mismatch");
        require(sale.ROUND_LENGTH() == 48 hours && sale.currentRound() == 0, "Round mismatch");
    }
}
