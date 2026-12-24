// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {MoaSale} from "../src/MoaSale.sol";
import {MoaToken} from "../src/MoaToken.sol";
import {DeployMoaSale} from "../script/DeployMoaSale.s.sol";
import {MoaFixture as F} from "./MoaFixture.sol";

interface IMintable {
    function mint(address to, uint256 amount) external;
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IWrapper {
    function underlying() external view returns (address);
    function rate() external view returns (uint256);
    function wrap(address to, uint256 amount) external;
}

/// The sale against BSC testnet's own confidential test USD, FHEVM contracts and deployed verifiers,
/// on a local fork: nothing is sent to the chain. Runs when BNB_SMART_CHAIN_TESTNET_RPC_URL is set.
///
/// The verifier's yes is a mocked call, because an accepted proof needs a phone; its no is real.
contract MoaSaleForkTest is TestFhevm, DeployMoaSale {
    bytes32 constant NULLIFIER = bytes32(uint256(keccak256("babt wallet 1")) % F.P);
    bool forked;
    MoaSale sale;
    address alice;
    uint256 aliceKey;
    address treasury = makeAddr("treasury");

    function setUp() public override {
        super.setUp();
        if (bytes(vm.envOr("BNB_SMART_CHAIN_TESTNET_RPC_URL", string(""))).length == 0) return;
        fhevm.createSelectFork(getFhevmChain("testnet", "bnb_smart_chain_testnet"));
        forked = true;
        (alice, aliceKey) = makeAddrAndKey("moa fork buyer");
        sale = _deploySale(treasury);
        _checkSale(sale, treasury);
    }

    function _fund(uint256 amount) internal {
        address cash = IWrapper(CONFIDENTIAL_USD).underlying();
        assertEq(IWrapper(CONFIDENTIAL_USD).rate(), 1, "one test USD is one confidential test USD");
        // The supply was encrypted before the fork, so its value is unknown here. Minting only checks
        // it for overflow; the backing held by the wrapper is the public upper bound.
        forkUnknown(
            IERC7984(CONFIDENTIAL_USD).confidentialTotalSupply(), uint64(IMintable(cash).balanceOf(CONFIDENTIAL_USD))
        );
        vm.startPrank(alice);
        IMintable(cash).mint(alice, amount);
        IMintable(cash).approve(CONFIDENTIAL_USD, amount);
        IWrapper(CONFIDENTIAL_USD).wrap(alice, amount);
        IERC7984(CONFIDENTIAL_USD).setOperator(address(sale), uint48(block.timestamp + 1 hours));
        vm.stopPrank();
    }

    function _buy(uint8 signerVariant, uint64 amount) internal {
        bytes32[] memory p = F.inputs(sale, alice, NULLIFIER);
        (externalEuint64 value, bytes memory inputProof) = encryptUint64(amount, address(sale), alice);
        vm.prank(alice);
        uint256 gasBefore = gasleft();
        sale.buy(value, inputProof, signerVariant, hex"cafe", p);
        emit log_named_uint("gas, purchase without the proof check", gasBefore - gasleft());
    }

    function test_fork_buyWithTheRealTestUsd() public {
        vm.skip(!forked);
        for (uint8 variant; variant < 3; ++variant) {
            vm.mockCall(sale.verifierFor(variant), abi.encodeWithSignature("verify(bytes,bytes32[])"), abi.encode(true));
        }
        _fund(1_500e6);
        MoaToken moa = sale.token();
        _buy(0, 700e6);
        assertEq(decrypt(moa.confidentialBalanceOf(alice), address(moa), aliceKey), 700e6);
        _buy(1, 301e6);
        assertEq(decrypt(moa.confidentialBalanceOf(alice), address(moa), aliceKey), 700e6, "over the limit");
        _buy(2, 300e6);
        assertEq(decrypt(moa.confidentialBalanceOf(alice), address(moa), aliceKey), 1_000e6);
        assertEq(decrypt(sale.purchasedBy(NULLIFIER), address(sale), aliceKey), 1_000e6);
        assertEq(decrypt(IERC7984(CONFIDENTIAL_USD).confidentialBalanceOf(alice), CONFIDENTIAL_USD, aliceKey), 500e6);
    }

    function test_fork_everyDeployedVerifierRefusesAMadeUpProof() public {
        vm.skip(!forked);
        bytes32[] memory p = F.inputs(sale, alice, NULLIFIER);
        for (uint8 variant; variant < 3; ++variant) {
            vm.expectRevert(MoaSale.InvalidProof.selector);
            sale.verifyBuyer(alice, variant, hex"cafe", p);
        }
    }
}
