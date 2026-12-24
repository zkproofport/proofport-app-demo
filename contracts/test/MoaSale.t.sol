// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {FhevmHCUMeter} from "@fhevm/forge/IFhevm.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {MoaSale} from "../src/MoaSale.sol";
import {MoaToken} from "../src/MoaToken.sol";
import {BinanceVerifierDouble, LocalConfidentialUsd, LocalUsd} from "./doubles/MoaDoubles.sol";
import {MoaFixture as F} from "./MoaFixture.sol";

interface IAcl {
    function isAllowedForDecryption(bytes32 handle) external view returns (bool);
}

/// Edge-case matrix, and where each row is covered.
///
/// | Row                    | Cases                                                              | Tests |
/// |------------------------|--------------------------------------------------------------------|-------|
/// | Boundary amounts       | 0, 1 unit, limit, limit + 1, uint64 max, any (fuzz)                | test_amount_*, testFuzz_limitHolds |
/// | Cumulative limit       | second buy up to it, past it, wrap-around, two buying wallets       | test_limit_* |
/// | Payment                | balance short, no operator, expired operator, amount moved          | test_payment_* |
/// | Copied / replayed proof| other wallet, reuse by the buyer, earlier round, other sale         | test_binding_*, test_round_* |
/// | Public inputs          | count, byte > 255, field >= p, signal, domain, action, root, OPRF   | test_inputs_* |
/// | Freshness              | both boundaries, one second past each, above u64                    | test_freshness_* |
/// | Verifier               | false, revert, empty proof                                          | test_verifier_* |
/// | Signer package         | 0, 1, 2 each to its own verifier; 3, 4, 255 and any other (fuzz);    | test_signer_*, testFuzz_unknownSigner |
/// |                        | one limit across packages, in every order; proof of another package  | |
/// | Encrypted input        | made for another contract, another wallet, another proof            | test_encryptedInput_* |
/// | Who can decrypt        | buyer yes; stranger and treasury-only values no                     | test_privacy_* |
/// | Reentrancy             | a payment token that calls back                                     | test_reentrancy |
/// | Deployment             | wrong chain, missing code, zero pins                                | test_deploy_* |
/// | Minting                | only the sale                                                       | test_token_onlySaleMints |
/// | Text input, UTF-8      | N/A here: the contract takes no text. Covered in the demo's vitest. | |
contract MoaSaleTest is TestFhevm {
    // A realistic block time, so `NOW - 900` does not underflow.
    uint256 constant NOW = 1_798_000_000;
    uint64 constant LIMIT = 1_000e6;
    bytes constant PROOF = hex"cafe";
    bytes32 constant NULLIFIER_1 = bytes32(uint256(keccak256("babt wallet 1")) % F.P);
    bytes32 constant NULLIFIER_2 = bytes32(uint256(keccak256("babt wallet 2")) % F.P);

    address treasury = makeAddr("treasury");
    address alice;
    uint256 aliceKey;
    address bob;
    uint256 bobKey;
    LocalUsd cash;
    LocalConfidentialUsd usd;
    BinanceVerifierDouble verifier;
    BinanceVerifierDouble androidVerifier;
    BinanceVerifierDouble factoryVerifier;
    MoaSale sale;
    MoaToken moa;

    event Purchased(uint256 indexed round, bytes32 indexed nullifier, address indexed buyer, euint64 amount);

    function setUp() public override {
        super.setUp();
        vm.warp(NOW);
        (alice, aliceKey) = makeAddrAndKey("alice");
        (bob, bobKey) = makeAddrAndKey("bob");
        cash = new LocalUsd();
        usd = new LocalConfidentialUsd(cash);
        verifier = new BinanceVerifierDouble();
        androidVerifier = new BinanceVerifierDouble();
        factoryVerifier = new BinanceVerifierDouble();
        sale = _deploy(IERC7984(address(usd)));
        moa = sale.token();
        _fund(alice, 5_000e6);
        _fund(bob, 5_000e6);
    }

    // ---------- helpers ----------

    function _deploy(IERC7984 paidIn) internal returns (MoaSale) {
        return _deployWith(paidIn, address(verifier), address(androidVerifier), address(factoryVerifier));
    }

    function _deployWith(IERC7984 paidIn, address standard, address android, address factory)
        internal
        returns (MoaSale)
    {
        return new MoaSale(paidIn, standard, android, factory, treasury, F.SIGNER_ROOT, F.OPRF_KEY_HASH);
    }

    function _fund(address who, uint256 amount) internal {
        cash.mint(who, amount);
        vm.startPrank(who);
        cash.approve(address(usd), amount);
        usd.wrap(who, amount);
        usd.setOperator(address(sale), uint48(NOW + 365 days));
        vm.stopPrank();
    }

    function _buy(address buyer, uint64 amount, bytes32[] memory p) internal {
        _buyFrom(0, buyer, amount, p);
    }

    function _buyFrom(uint8 signerVariant, address buyer, uint64 amount, bytes32[] memory p) internal {
        (externalEuint64 value, bytes memory inputProof) = encryptUint64(amount, address(sale), buyer);
        vm.prank(buyer);
        sale.buy(value, inputProof, signerVariant, PROOF, p);
    }

    function _buyExpecting(bytes memory revertData, address buyer, uint64 amount, bytes32[] memory p) internal {
        (externalEuint64 value, bytes memory inputProof) = encryptUint64(amount, address(sale), buyer);
        vm.prank(buyer);
        vm.expectRevert(revertData);
        sale.buy(value, inputProof, 0, PROOF, p);
    }

    /// Every bad proof must be refused by the purchase and by the preflight, with the same reason.
    function _refused(bytes memory revertData, bytes32[] memory p) internal {
        _buyExpecting(revertData, alice, 1e6, p);
        vm.expectRevert(revertData);
        sale.verifyBuyer(alice, 0, PROOF, p);
        assertFalse(euint64.unwrap(sale.purchasedBy(NULLIFIER_1)) != 0, "a refused proof was counted");
    }

    function _inputs(address buyer, bytes32 nullifier) internal view returns (bytes32[] memory) {
        return F.inputs(sale, buyer, nullifier);
    }

    function _moa(address who) internal returns (uint64) {
        euint64 balance = moa.confidentialBalanceOf(who);
        return euint64.unwrap(balance) == 0 ? 0 : plaintextOf(balance);
    }

    function _usd(address who) internal returns (uint64) {
        euint64 balance = usd.confidentialBalanceOf(who);
        return euint64.unwrap(balance) == 0 ? 0 : plaintextOf(balance);
    }

    function _purchased(bytes32 nullifier) internal returns (uint64) {
        return plaintextOf(sale.purchasedBy(nullifier));
    }

    // ---------- amounts ----------

    function _assertBought(uint64 requested, uint64 expected) internal {
        _buy(alice, requested, _inputs(alice, NULLIFIER_1));
        assertEq(_moa(alice), expected, "MOA credited");
        assertEq(_usd(alice), 5_000e6 - expected, "test USD taken");
        assertEq(_usd(treasury), expected, "treasury paid");
        assertEq(_purchased(NULLIFIER_1), expected, "counted against the limit");
    }

    function test_amount_zero() public {
        _assertBought(0, 0);
    }

    function test_amount_oneUnit() public {
        _assertBought(1, 1);
    }

    function test_amount_exactLimit() public {
        _assertBought(LIMIT, LIMIT);
    }

    function test_amount_oneUnitOverLimitMovesNothing() public {
        _assertBought(LIMIT + 1, 0);
    }

    function test_amount_uint64MaxMovesNothing() public {
        _assertBought(type(uint64).max, 0);
    }

    // ---------- the cumulative limit ----------

    function test_limit_secondPurchaseFillsItExactly() public {
        _buy(alice, 400e6, _inputs(alice, NULLIFIER_1));
        _buy(alice, 600e6, _inputs(alice, NULLIFIER_1));
        assertEq(_moa(alice), LIMIT);
        assertEq(_purchased(NULLIFIER_1), LIMIT);
        _buy(alice, 1, _inputs(alice, NULLIFIER_1));
        assertEq(_moa(alice), LIMIT, "bought past a full limit");
        assertEq(_usd(alice), 4_000e6, "charged past a full limit");
    }

    function test_limit_secondPurchaseOverItMovesNothingAndKeepsTheRest() public {
        _buy(alice, 400e6, _inputs(alice, NULLIFIER_1));
        _buy(alice, 600e6 + 1, _inputs(alice, NULLIFIER_1));
        assertEq(_moa(alice), 400e6);
        assertEq(_usd(alice), 4_600e6);
        _buy(alice, 600e6, _inputs(alice, NULLIFIER_1));
        assertEq(_moa(alice), LIMIT, "a refused amount used up the limit");
    }

    /// 1 + uint64 max wraps to 0, which is under the limit: only a comparison with the remainder holds.
    function test_limit_doesNotWrapAround() public {
        _buy(alice, 1, _inputs(alice, NULLIFIER_1));
        _buy(alice, type(uint64).max, _inputs(alice, NULLIFIER_1));
        assertEq(_purchased(NULLIFIER_1), 1);
        assertEq(_moa(alice), 1);
    }

    /// The same with a wallet that could pay it, so no other guard stands in for the comparison.
    function test_limit_doesNotWrapAroundForAWalletThatCanPay() public {
        usd = new LocalConfidentialUsd(cash);
        sale = _deploy(IERC7984(address(usd)));
        moa = sale.token();
        _fund(alice, type(uint64).max);
        _buy(alice, 1, _inputs(alice, NULLIFIER_1));
        (externalEuint64 value, bytes memory inputProof) = encryptUint64(1, address(usd), treasury);
        vm.prank(treasury);
        usd.confidentialTransfer(alice, value, inputProof);
        assertEq(_usd(alice), type(uint64).max);
        _buy(alice, type(uint64).max, _inputs(alice, NULLIFIER_1));
        assertEq(_usd(alice), type(uint64).max, "charged for a wrapped amount");
        assertEq(_moa(alice), 1);
        assertEq(_purchased(NULLIFIER_1), 1);
    }

    function test_limit_isSharedByEveryBuyingWalletOfOneBabt() public {
        _buy(alice, 700e6, _inputs(alice, NULLIFIER_1));
        _buy(bob, 700e6, _inputs(bob, NULLIFIER_1));
        assertEq(_moa(bob), 0, "a second wallet got a second limit");
        _buy(bob, 300e6, _inputs(bob, NULLIFIER_1));
        assertEq(_moa(bob), 300e6);
        assertEq(_purchased(NULLIFIER_1), LIMIT);
    }

    function test_limit_isSeparateForAnotherBabt() public {
        _buy(alice, LIMIT, _inputs(alice, NULLIFIER_1));
        _buy(bob, LIMIT, _inputs(bob, NULLIFIER_2));
        assertEq(_moa(alice), LIMIT);
        assertEq(_moa(bob), LIMIT);
    }

    /// forge-config: default.fuzz.runs = 64
    function testFuzz_limitHolds(uint64 first, uint64 second, uint64 third) public {
        uint64[3] memory requests = [first, second % (2 * LIMIT), third % (2 * LIMIT)];
        uint64 expected;
        for (uint256 i; i < 3; ++i) {
            if (requests[i] <= LIMIT - expected) expected += requests[i];
            _buy(alice, requests[i], _inputs(alice, NULLIFIER_1));
            assertEq(_purchased(NULLIFIER_1), expected);
            assertEq(_moa(alice), expected);
            assertEq(_usd(treasury), expected, "MOA without payment, or payment without MOA");
        }
    }

    // ---------- payment ----------

    function test_payment_shortBalanceCreditsNothing() public {
        address poor = makeAddr("poor");
        _fund(poor, 99e6);
        _buy(poor, 100e6, _inputs(poor, NULLIFIER_1));
        assertEq(_moa(poor), 0, "MOA without payment");
        assertEq(_usd(poor), 99e6);
        assertEq(_purchased(NULLIFIER_1), 0, "a failed payment used up the limit");
        _buy(poor, 99e6, _inputs(poor, NULLIFIER_1));
        assertEq(_moa(poor), 99e6);
    }

    function test_payment_neverHeldTestUsd() public {
        address empty = makeAddr("empty");
        vm.prank(empty);
        usd.setOperator(address(sale), uint48(NOW + 1 days));
        _buy(empty, 1e6, _inputs(empty, NULLIFIER_1));
        assertEq(_moa(empty), 0);
    }

    function test_payment_withoutOperatorIsRefusedInTheOpen() public {
        vm.prank(alice);
        usd.setOperator(address(sale), 0);
        _buyExpecting(
            abi.encodeWithSelector(MoaSale.PaymentNotAuthorized.selector), alice, 1e6, _inputs(alice, NULLIFIER_1)
        );
    }

    function test_payment_expiredOperator() public {
        vm.prank(alice);
        usd.setOperator(address(sale), uint48(NOW));
        _buy(alice, 1e6, _inputs(alice, NULLIFIER_1));
        vm.warp(NOW + 1);
        _buyExpecting(
            abi.encodeWithSelector(MoaSale.PaymentNotAuthorized.selector), alice, 1e6, _inputs(alice, NULLIFIER_1)
        );
    }

    // ---------- binding and replay ----------

    function test_binding_copiedProofIsUselessToAnotherWallet() public {
        bytes32[] memory copied = _inputs(alice, NULLIFIER_1);
        _buyExpecting(abi.encodeWithSelector(MoaSale.WrongBuyAction.selector), bob, 1e6, copied);
        assertEq(_moa(bob), 0);
        vm.expectRevert(MoaSale.WrongBuyAction.selector);
        sale.verifyBuyer(bob, 0, PROOF, copied);
    }

    function test_binding_theBuyerMayReuseAFreshProofWithinTheLimit() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        _buy(alice, 600e6, p);
        _buy(alice, 600e6, p);
        assertEq(_moa(alice), 600e6, "reusing a proof passed the limit");
        _buy(alice, 400e6, p);
        assertEq(_moa(alice), LIMIT);
    }

    function test_binding_proofForAnotherSaleIsRefused() public {
        MoaSale other = _deploy(IERC7984(address(usd)));
        _refused(abi.encodeWithSelector(MoaSale.WrongBuyDomain.selector), F.inputs(other, alice, NULLIFIER_1));
        assertTrue(
            keccak256(bytes(other.roundScope(0))) != keccak256(bytes(sale.roundScope(0))), "two sales share a scope"
        );
    }

    // ---------- rounds ----------

    function test_round_boundaries() public {
        assertEq(sale.currentRound(), 0);
        assertEq(sale.roundEndsAt(0), NOW + 48 hours);
        vm.warp(NOW + 48 hours - 1);
        assertEq(sale.currentRound(), 0);
        vm.warp(NOW + 48 hours);
        assertEq(sale.currentRound(), 1);
        assertEq(sale.roundEndsAt(1), NOW + 96 hours);
    }

    /// A BABT can move to another wallet, and so to another nullifier, after 72 hours.
    function test_round_plusTheOldestProofStaysUnder72Hours() public view {
        assertLt(sale.ROUND_LENGTH() + sale.ATTESTED_AT_MAX_AGE() + sale.ATTESTED_AT_MAX_FUTURE(), 72 hours);
    }

    function test_round_proofFromTheEndedRoundIsRefused() public {
        vm.warp(NOW + 48 hours - 1);
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        _buy(alice, 1e6, p);
        vm.warp(NOW + 48 hours);
        _buyExpecting(abi.encodeWithSelector(MoaSale.WrongRoundScope.selector, uint256(1)), alice, 1e6, p);
    }

    function test_round_proofForALaterRoundIsRefused() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        p[130] = F.reduce(sale.roundScope(1));
        _refused(abi.encodeWithSelector(MoaSale.WrongRoundScope.selector, uint256(0)), p);
    }

    function test_round_scopeFormat() public view {
        bytes memory scope = bytes(sale.roundScope(7));
        bytes memory prefix = bytes("moa-sale:v1:");
        assertEq(scope.length, prefix.length + 64);
        string memory expected = vm.toString(keccak256(abi.encode(block.chainid, address(sale), uint256(7))));
        for (uint256 i; i < 64; ++i) {
            assertEq(scope[prefix.length + i], bytes(expected)[2 + i]);
        }
    }

    // ---------- public inputs ----------

    function test_inputs_wrongCount() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        bytes32[] memory shorter = new bytes32[](132);
        bytes32[] memory longer = new bytes32[](134);
        for (uint256 i; i < 132; ++i) {
            shorter[i] = p[i];
        }
        for (uint256 i; i < 133; ++i) {
            longer[i] = p[i];
        }
        _refused(abi.encodeWithSelector(MoaSale.InvalidPublicInputCount.selector, uint256(132)), shorter);
        _refused(abi.encodeWithSelector(MoaSale.InvalidPublicInputCount.selector, uint256(134)), longer);
        _refused(abi.encodeWithSelector(MoaSale.InvalidPublicInputCount.selector, uint256(0)), new bytes32[](0));
    }

    function test_inputs_byteAbove255() public {
        uint256[4] memory at = [uint256(0), 32, 95, 127];
        for (uint256 i; i < at.length; ++i) {
            bytes32[] memory p = _inputs(alice, NULLIFIER_1);
            p[at[i]] = bytes32(uint256(p[at[i]]) + 256);
            _refused(abi.encodeWithSelector(MoaSale.InvalidPublicInputByte.selector, at[i]), p);
        }
    }

    /// nullifier + p verifies like the nullifier, so accepting it would give a second limit.
    function test_inputs_fieldAtOrAboveTheModulus() public {
        for (uint256 i = 128; i < 133; ++i) {
            bytes32[] memory p = _inputs(alice, NULLIFIER_1);
            p[i] = bytes32(uint256(p[i]) + F.P);
            _refused(abi.encodeWithSelector(MoaSale.InvalidPublicInputField.selector, i), p);
            p[i] = bytes32(F.P);
            _refused(abi.encodeWithSelector(MoaSale.InvalidPublicInputField.selector, i), p);
        }
    }

    function test_inputs_plainSignalProofIsRefused() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        p[31] = bytes32(uint256(1));
        _refused(abi.encodeWithSelector(MoaSale.IdentityProofNotAllowed.selector), p);
    }

    function test_inputs_wrongDomain() public {
        bytes32[4] memory wrong = [
            F.domain(address(sale), "Ssiat", "1", block.chainid),
            F.domain(address(sale), "Moa", "2", block.chainid),
            F.domain(address(sale), "Moa", "1", 56),
            F.domain(address(this), "Moa", "1", block.chainid)
        ];
        for (uint256 i; i < wrong.length; ++i) {
            bytes32[] memory p = _inputs(alice, NULLIFIER_1);
            F.put(p, 32, wrong[i]);
            _refused(abi.encodeWithSelector(MoaSale.WrongBuyDomain.selector), p);
        }
    }

    function test_inputs_wrongAction() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        F.put(p, 64, keccak256(abi.encode(keccak256("Claim(address recipient)"), alice)));
        _refused(abi.encodeWithSelector(MoaSale.WrongBuyAction.selector), p);
    }

    function test_inputs_unlistedIssuer() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        p[127] = bytes32(uint256(p[127]) ^ 1);
        _refused(abi.encodeWithSelector(MoaSale.UntrustedIssuer.selector), p);
    }

    function test_inputs_anotherOprfKey() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        p[128] = bytes32(uint256(p[128]) ^ 1);
        _refused(abi.encodeWithSelector(MoaSale.WrongOprfKey.selector), p);
    }

    function test_inputs_anotherOprfDomain() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        p[129] = F.reduce("stg-demo.zkproofport.app");
        _refused(abi.encodeWithSelector(MoaSale.WrongOprfDomain.selector), p);
    }

    function test_inputs_zeroBuyerPreflight() public {
        bytes32[] memory p = _inputs(address(0), NULLIFIER_1);
        vm.expectRevert(MoaSale.ZeroAddress.selector);
        sale.verifyBuyer(address(0), 0, PROOF, p);
    }

    // ---------- freshness ----------

    function test_freshness_bothBoundariesPass() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        p[132] = bytes32(block.timestamp - 900);
        _buy(alice, 1e6, p);
        p[132] = bytes32(block.timestamp + 300);
        _buy(alice, 1e6, p);
        assertEq(_moa(alice), 2e6);
    }

    function test_freshness_oneSecondTooOld() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        p[132] = bytes32(block.timestamp - 901);
        _refused(abi.encodeWithSelector(MoaSale.AttestedAtTooOld.selector, NOW - 901, NOW), p);
    }

    function test_freshness_oneSecondTooFarAhead() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        p[132] = bytes32(block.timestamp + 301);
        _refused(abi.encodeWithSelector(MoaSale.AttestedAtInFuture.selector, NOW + 301, NOW), p);
    }

    function test_freshness_zeroAndAboveUint64() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        p[132] = bytes32(0);
        _refused(abi.encodeWithSelector(MoaSale.AttestedAtTooOld.selector, uint256(0), NOW), p);
        p[132] = bytes32(uint256(type(uint64).max) + 1);
        _refused(abi.encodeWithSelector(MoaSale.AttestedAtNotUint64.selector, uint256(type(uint64).max) + 1), p);
    }

    function test_freshness_aReusedProofExpires() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        _buy(alice, 1e6, p);
        vm.warp(NOW + 901);
        _buyExpecting(abi.encodeWithSelector(MoaSale.AttestedAtTooOld.selector, NOW, NOW + 901), alice, 1e6, p);
    }

    // ---------- the verifier ----------

    function test_verifier_falseAndRevertAreBothInvalidProof() public {
        for (uint256 mode = 1; mode < 3; ++mode) {
            verifier.setMode(mode);
            _refused(abi.encodeWithSelector(MoaSale.InvalidProof.selector), _inputs(alice, NULLIFIER_1));
        }
    }

    function test_verifier_emptyProof() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        (externalEuint64 value, bytes memory inputProof) = encryptUint64(1e6, address(sale), alice);
        vm.prank(alice);
        vm.expectRevert(MoaSale.ProofRequired.selector);
        sale.buy(value, inputProof, 0, "", p);
    }

    function test_verifier_receivesTheExactProofAndInputs() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        (externalEuint64 value, bytes memory inputProof) = encryptUint64(1e6, address(sale), alice);
        vm.expectCall(address(verifier), abi.encodeCall(BinanceVerifierDouble.verify, (PROOF, p)));
        vm.prank(alice);
        sale.buy(value, inputProof, 0, PROOF, p);
    }

    // ---------- the signer package ----------

    function test_signer_eachPackageHasItsOwnVerifier() public {
        assertEq(sale.verifierFor(0), address(verifier));
        assertEq(sale.verifierFor(1), address(androidVerifier));
        assertEq(sale.verifierFor(2), address(factoryVerifier));
        BinanceVerifierDouble[3] memory all = [verifier, androidVerifier, factoryVerifier];
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        for (uint8 named; named < 3; ++named) {
            // Only the named package's verifier says yes, so any other route is refused.
            for (uint256 i; i < 3; ++i) {
                all[i].setMode(i == named ? 0 : 1);
            }
            for (uint8 used; used < 3; ++used) {
                if (used == named) {
                    vm.expectCall(address(all[named]), abi.encodeCall(BinanceVerifierDouble.verify, (PROOF, p)));
                    assertEq(sale.verifyBuyer(alice, used, PROOF, p), NULLIFIER_1);
                    _buyFrom(used, alice, 1e6, p);
                } else {
                    vm.expectRevert(MoaSale.InvalidProof.selector);
                    sale.verifyBuyer(alice, used, PROOF, p);
                    (externalEuint64 value, bytes memory inputProof) = encryptUint64(1e6, address(sale), alice);
                    vm.prank(alice);
                    vm.expectRevert(MoaSale.InvalidProof.selector);
                    sale.buy(value, inputProof, used, PROOF, p);
                }
            }
        }
        assertEq(_moa(alice), 3e6);
    }

    function _refusedAsUnknown(uint8 signerVariant) internal {
        bytes memory reason = abi.encodeWithSelector(MoaSale.UnknownSignerVariant.selector, signerVariant);
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        vm.expectRevert(reason);
        sale.verifierFor(signerVariant);
        vm.expectRevert(reason);
        sale.verifyBuyer(alice, signerVariant, PROOF, p);
        (externalEuint64 value, bytes memory inputProof) = encryptUint64(1e6, address(sale), alice);
        vm.prank(alice);
        vm.expectRevert(reason);
        sale.buy(value, inputProof, signerVariant, PROOF, p);
    }

    function test_signer_unknownPackageIsRefusedByName() public {
        _refusedAsUnknown(3);
        _refusedAsUnknown(4);
        _refusedAsUnknown(255);
    }

    function testFuzz_unknownSigner(uint8 signerVariant) public {
        vm.assume(signerVariant > 2);
        _refusedAsUnknown(signerVariant);
    }

    /// One BABT, one limit: changing the kind of phone, in any order, never opens a second one.
    function _oneLimitStartingWith(uint8 first) internal {
        _buyFrom(first, alice, LIMIT, _inputs(alice, NULLIFIER_1));
        for (uint8 other; other < 3; ++other) {
            if (other == first) continue;
            _buyFrom(other, alice, 1, _inputs(alice, NULLIFIER_1));
            _buyFrom(other, bob, 1, _inputs(bob, NULLIFIER_1));
        }
        assertEq(_moa(alice), LIMIT, "a second limit on another phone");
        assertEq(_moa(bob), 0, "a second limit on another phone and wallet");
        assertEq(_purchased(NULLIFIER_1), LIMIT);
    }

    function test_signer_oneLimitAfterAnIphone() public {
        _oneLimitStartingWith(0);
    }

    function test_signer_oneLimitAfterAnAndroid() public {
        _oneLimitStartingWith(1);
    }

    function test_signer_oneLimitAfterAnAndroidFactoryKey() public {
        _oneLimitStartingWith(2);
    }

    function test_signer_purchasesFromEveryPackageAddUp() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        _buyFrom(0, alice, 400e6, p);
        _buyFrom(1, alice, 350e6, p);
        _buyFrom(2, alice, 251e6, p);
        assertEq(_moa(alice), 750e6, "over the limit");
        _buyFrom(2, alice, 250e6, p);
        assertEq(_moa(alice), LIMIT);
        assertEq(_purchased(NULLIFIER_1), LIMIT);
    }

    // ---------- the encrypted amount ----------

    function test_encryptedInput_madeForAnotherWalletIsRefused() public {
        bytes32[] memory p = _inputs(bob, NULLIFIER_2);
        (externalEuint64 value, bytes memory inputProof) = encryptUint64(1e6, address(sale), alice);
        vm.prank(bob);
        vm.expectRevert();
        sale.buy(value, inputProof, 0, PROOF, p);
        // The control: the same call by the wallet the input was made for goes through.
        bytes32[] memory own = _inputs(alice, NULLIFIER_1);
        vm.prank(alice);
        sale.buy(value, inputProof, 0, PROOF, own);
        assertEq(_moa(alice), 1e6);
    }

    function test_encryptedInput_madeForAnotherContractIsRefused() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        (externalEuint64 value, bytes memory inputProof) = encryptUint64(1e6, address(usd), alice);
        vm.prank(alice);
        vm.expectRevert();
        sale.buy(value, inputProof, 0, PROOF, p);
    }

    function test_encryptedInput_withoutItsProofIsRefused() public {
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        (externalEuint64 value,) = encryptUint64(1e6, address(sale), alice);
        vm.prank(alice);
        vm.expectRevert();
        sale.buy(value, hex"00", 0, PROOF, p);
    }

    // ---------- who can decrypt ----------

    function test_privacy_theBuyerDecryptsTheirOwnFigures() public {
        _buy(alice, 250e6, _inputs(alice, NULLIFIER_1));
        assertEq(decrypt(moa.confidentialBalanceOf(alice), address(moa), aliceKey), 250e6);
        assertEq(decrypt(sale.purchasedBy(NULLIFIER_1), address(sale), aliceKey), 250e6);
        assertTrue(sale.canReadPurchased(NULLIFIER_1, alice));
    }

    function test_privacy_noOneElseMayDecrypt() public {
        assertFalse(sale.canReadPurchased(NULLIFIER_1, alice), "nothing bought, nothing to read");
        _buy(alice, 250e6, _inputs(alice, NULLIFIER_1));
        assertFalse(sale.canReadPurchased(NULLIFIER_1, bob));
        euint64 balance = moa.confidentialBalanceOf(alice);
        vm.expectRevert();
        this.decryptAs(balance, address(moa), bobKey);
    }

    /// The treasury reads what it is paid. A first payment is also the first running total (one
    /// ciphertext, one handle), so showing that it reads no more takes a second purchase.
    function test_privacy_theTreasuryReadsPaymentsButNotTheRunningTotal() public {
        _buy(alice, 250e6, _inputs(alice, NULLIFIER_1));
        _buy(bob, 100e6, _inputs(bob, NULLIFIER_2));
        _buy(alice, 50e6, _inputs(alice, NULLIFIER_1));
        assertFalse(sale.canReadPurchased(NULLIFIER_1, treasury));
        assertTrue(sale.canReadPurchased(NULLIFIER_1, alice));
    }

    function _isPublic(euint64 value) internal view returns (bool) {
        return IAcl(ZamaConfig.getBscCoprocessorConfig().ACLAddress).isAllowedForDecryption(euint64.unwrap(value));
    }

    function test_privacy_nothingIsPublic() public {
        _buy(alice, 250e6, _inputs(alice, NULLIFIER_1));
        assertFalse(_isPublic(sale.purchasedBy(NULLIFIER_1)), "running total");
        assertFalse(_isPublic(moa.confidentialBalanceOf(alice)), "MOA balance");
        assertFalse(_isPublic(moa.confidentialTotalSupply()), "MOA sold");
        assertFalse(_isPublic(usd.confidentialBalanceOf(treasury)), "money raised");
    }

    /// A second buying wallet of the same BABT takes over the running total; the first keeps its balance.
    function test_privacy_theLatestBuyerReadsTheRunningTotal() public {
        _buy(alice, 250e6, _inputs(alice, NULLIFIER_1));
        _buy(bob, 50e6, _inputs(bob, NULLIFIER_1));
        assertTrue(sale.canReadPurchased(NULLIFIER_1, bob));
        assertFalse(sale.canReadPurchased(NULLIFIER_1, alice));
        assertEq(decrypt(moa.confidentialBalanceOf(alice), address(moa), aliceKey), 250e6);
    }

    function decryptAs(euint64 handle, address target, uint256 key) external returns (uint64) {
        return decrypt(handle, target, key);
    }

    function test_event_carriesTheFilledAmountTheBuyerCanRead() public {
        vm.recordLogs();
        _buy(alice, LIMIT + 1, _inputs(alice, NULLIFIER_1));
        _buy(alice, 5e6, _inputs(alice, NULLIFIER_1));
        uint64[2] memory expected = [uint64(0), 5e6];
        uint256 seen;
        Log[] memory logs = _purchasedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertEq(uint256(logs[i].topics[1]), 0, "round");
            assertEq(logs[i].topics[2], NULLIFIER_1, "nullifier");
            assertEq(address(uint160(uint256(logs[i].topics[3]))), alice, "buyer");
            euint64 amount = euint64.wrap(abi.decode(logs[i].data, (bytes32)));
            assertEq(decrypt(amount, address(sale), aliceKey), expected[seen++]);
        }
        assertEq(seen, 2);
    }

    struct Log {
        bytes32[] topics;
        bytes data;
    }

    function _purchasedLogs() internal returns (Log[] memory found) {
        VmLog[] memory all = _recorded();
        uint256 count;
        for (uint256 i; i < all.length; ++i) {
            if (all[i].emitter == address(sale) && all[i].topics[0] == Purchased.selector) ++count;
        }
        found = new Log[](count);
        uint256 at;
        for (uint256 i; i < all.length; ++i) {
            if (all[i].emitter == address(sale) && all[i].topics[0] == Purchased.selector) {
                found[at++] = Log(all[i].topics, all[i].data);
            }
        }
    }

    struct VmLog {
        bytes32[] topics;
        bytes data;
        address emitter;
    }

    function _recorded() internal returns (VmLog[] memory out) {
        (bool ok, bytes memory raw) = address(vm).call(abi.encodeWithSignature("getRecordedLogs()"));
        require(ok, "no recorded logs");
        out = abi.decode(raw, (VmLog[]));
    }

    // ---------- reentrancy ----------

    function test_reentrancy() public {
        CallbackUsd hostile = new CallbackUsd();
        MoaSale target = _deploy(IERC7984(address(hostile)));
        bytes32[] memory p = F.inputs(target, alice, NULLIFIER_1);
        (externalEuint64 value, bytes memory inputProof) = encryptUint64(1e6, address(target), alice);
        vm.prank(alice);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        target.buy(value, inputProof, 0, PROOF, p);
    }

    // ---------- deployment ----------

    function test_deploy_refusesOtherChains() public {
        uint256[4] memory chains = [uint256(56), 1, 11155111, 91342];
        for (uint256 i; i < chains.length; ++i) {
            uint256 local = block.chainid;
            vm.chainId(chains[i]);
            vm.expectRevert();
            new MoaSale(
                IERC7984(address(usd)),
                address(verifier),
                address(androidVerifier),
                address(factoryVerifier),
                treasury,
                F.SIGNER_ROOT,
                F.OPRF_KEY_HASH
            );
            vm.chainId(local);
        }
        vm.chainId(56);
        vm.expectRevert(abi.encodeWithSelector(MoaSale.WrongChain.selector, uint256(56)));
        new MoaSale(
            IERC7984(address(usd)),
            address(verifier),
            address(androidVerifier),
            address(factoryVerifier),
            treasury,
            F.SIGNER_ROOT,
            F.OPRF_KEY_HASH
        );
    }

    function test_deploy_refusesMissingPieces() public {
        IERC7984 paidIn = IERC7984(address(usd));
        address none = makeAddr("no code");
        vm.expectRevert(abi.encodeWithSelector(MoaSale.ContractNotDeployed.selector, none));
        new MoaSale(
            IERC7984(none),
            address(verifier),
            address(androidVerifier),
            address(factoryVerifier),
            treasury,
            F.SIGNER_ROOT,
            F.OPRF_KEY_HASH
        );
        vm.expectRevert(abi.encodeWithSelector(MoaSale.ContractNotDeployed.selector, none));
        _deployWith(paidIn, none, address(androidVerifier), address(factoryVerifier));
        vm.expectRevert(abi.encodeWithSelector(MoaSale.ContractNotDeployed.selector, none));
        _deployWith(paidIn, address(verifier), none, address(factoryVerifier));
        vm.expectRevert(abi.encodeWithSelector(MoaSale.ContractNotDeployed.selector, none));
        _deployWith(paidIn, address(verifier), address(androidVerifier), none);
        vm.expectRevert(MoaSale.ZeroAddress.selector);
        new MoaSale(
            paidIn,
            address(verifier),
            address(androidVerifier),
            address(factoryVerifier),
            address(0),
            F.SIGNER_ROOT,
            F.OPRF_KEY_HASH
        );
        vm.expectRevert(MoaSale.InvalidPin.selector);
        new MoaSale(
            paidIn,
            address(verifier),
            address(androidVerifier),
            address(factoryVerifier),
            treasury,
            bytes32(0),
            F.OPRF_KEY_HASH
        );
        vm.expectRevert(MoaSale.InvalidPin.selector);
        new MoaSale(
            paidIn,
            address(verifier),
            address(androidVerifier),
            address(factoryVerifier),
            treasury,
            F.SIGNER_ROOT,
            bytes32(0)
        );
        vm.expectRevert(MoaSale.InvalidPin.selector);
        new MoaSale(
            paidIn,
            address(verifier),
            address(androidVerifier),
            address(factoryVerifier),
            treasury,
            F.SIGNER_ROOT,
            bytes32(F.P)
        );
    }

    // ---------- the token ----------

    function test_token_metadataAndMinter() public view {
        assertEq(moa.name(), "Moa");
        assertEq(moa.symbol(), "MOA");
        assertEq(moa.decimals(), 6);
        assertEq(moa.sale(), address(sale));
        assertEq(usd.decimals(), moa.decimals(), "one test USD would not equal one MOA");
    }

    function test_token_onlySaleMints() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MoaToken.OnlySale.selector, alice));
        moa.mint(alice, euint64.wrap(bytes32(uint256(1))));
    }

    function test_token_buyerCanSendMoaOn() public {
        _buy(alice, 10e6, _inputs(alice, NULLIFIER_1));
        (externalEuint64 value, bytes memory inputProof) = encryptUint64(4e6, address(moa), alice);
        vm.prank(alice);
        moa.confidentialTransfer(bob, value, inputProof);
        assertEq(_moa(alice), 6e6);
        assertEq(_moa(bob), 4e6);
    }

    // ---------- cost ----------

    /// The protocol caps a transaction at 20,000,000 HCU and a chain of dependent operations at 5,000,000.
    function test_cost_staysUnderTheProtocolCaps() public {
        _buy(alice, 1e6, _inputs(alice, NULLIFIER_1));
        bytes32[] memory p = _inputs(alice, NULLIFIER_1);
        (externalEuint64 value, bytes memory inputProof) = encryptUint64(1e6, address(sale), alice);
        resetHCU();
        vm.prank(alice);
        sale.buy(value, inputProof, 0, PROOF, p);
        FhevmHCUMeter memory hcu = lastHCU();
        assertLt(hcu.transaction, 10_000_000);
        assertLt(hcu.maxHandle, 4_000_000);
        emit log_named_uint("HCU, whole purchase", hcu.transaction);
        emit log_named_uint("HCU, deepest chain", hcu.maxHandle);
    }
}

/// A payment token that calls back into the sale during the transfer.
contract CallbackUsd {
    function isOperator(address, address) external pure returns (bool) {
        return true;
    }

    function confidentialTransferFrom(address, address, euint64) external returns (euint64) {
        MoaSale(msg.sender).buy(externalEuint64.wrap(bytes32(0)), "", 0, hex"cafe", new bytes32[](0));
        return euint64.wrap(bytes32(0));
    }
}
