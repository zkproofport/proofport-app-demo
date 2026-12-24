// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {MoaToken} from "./MoaToken.sol";

interface IBinanceAttestationVerifier {
    function verify(bytes calldata proof, bytes32[] calldata publicInputs) external view returns (bool);
}

/// @title Moa: a confidential token sale for verified buyers (testnet demo)
/// @notice Pay in confidential test USD, receive MOA one for one. The amount of every purchase is
///         encrypted; a buyer proves, without naming the wallet that holds it, that they hold a
///         Binance Account Bound Token (BABT). MOA has no value. Moa is a fictional brand, not
///         affiliated with Binance.
/// @dev What a `binance_attestation` proof establishes here: a wallet the buyer controls holds a
///      BABT minted by a listed Binance operator, that wallet signed this sale's `Buy(buyer)`
///      action, and the token was still held at the public `attested_at`.
///
///      LIMIT. LIMIT_PER_ROUND is per nullifier, and a nullifier is per (BABT wallet, scope). The
///      scope names this contract and the round, so every wallet gets one limit per round. A BABT
///      can be revoked and minted to another wallet after 72 hours, so a round plus the oldest
///      proof it accepts stays under 72 hours: one account cannot buy twice in one round.
///
///      SIGNER PACKAGES. The proof is made by the circuit for the phone's own app package (iPhone,
///      Android, or Android with a factory-provisioned key), and each has its own verifier. The caller
///      names the package, and it only chooses the verifier. All three circuits publish the same
///      inputs and the same nullifier for one BABT wallet and scope, so they share one limit.
///
///      ENCRYPTED OUTCOMES. A purchase over the limit or over the buyer's balance cannot revert,
///      because a revert would disclose the comparison. It moves nothing: the buyer decrypts the
///      `Purchased` amount to learn whether it was filled. A purchase is filled whole or not at all.
///
///      WHO CAN DECRYPT. The buyer: their balances, their purchases and their running total. The
///      treasury: the payments it receives. Wallet addresses, rounds, nullifiers and the signer
///      package are public.
///
///      NO ADMIN. Nothing here can be changed after deployment. The OPRF key hash decides every
///      nullifier, so replacing it in place would give each buyer a fresh limit without a trace.
///      Changing the key therefore means deploying a new sale: a new address, a new scope and a new
///      token, with its own limits, while this one keeps its records.
contract MoaSale is ZamaBscConfig, ReentrancyGuard {
    uint256 public constant PUBLIC_INPUT_COUNT = 133;
    /// @notice MOA (6 decimals) one nullifier may buy in one round.
    uint64 public constant LIMIT_PER_ROUND = 1_000e6;
    /// @notice Length of one sale round.
    uint256 public constant ROUND_LENGTH = 48 hours;
    /// @notice `attested_at` may be at most this many seconds behind `block.timestamp`.
    uint256 public constant ATTESTED_AT_MAX_AGE = 900;
    /// @notice `attested_at` may be at most this many seconds ahead of `block.timestamp`.
    uint256 public constant ATTESTED_AT_MAX_FUTURE = 300;
    /// @notice Pass this exact string as the request's `oprfDomain`; the nullifier is keyed by it.
    string public constant OPRF_DOMAIN = "demo.zkproofport.app";
    /// @dev BN254 scalar field: a scope or domain string is published as keccak256(UTF-8) modulo it.
    uint256 public constant FIELD_MODULUS =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    /// @dev The values of `signerVariant`, as in the demo's other contracts.
    uint8 public constant SIGNER_STANDARD = 0;
    uint8 public constant SIGNER_ANDROID = 1;
    uint8 public constant SIGNER_ANDROID_FACTORY = 2;

    uint256 private constant BSC_TESTNET = 97;
    uint256 private constant LOCAL_TEST_CHAIN = 31337;
    uint256 private constant BYTE_FIELDS = 128;
    uint256 private constant OPRF_KEY_HASH_INDEX = 128;
    uint256 private constant OPRF_DOMAIN_INDEX = 129;
    uint256 private constant SCOPE_INDEX = 130;
    uint256 private constant NULLIFIER_INDEX = 131;
    uint256 private constant ATTESTED_AT_INDEX = 132;
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant BUY_TYPEHASH = keccak256("Buy(address buyer)");

    MoaToken public immutable token;
    /// @notice The confidential test USD this sale is paid in (ERC-7984, 6 decimals).
    IERC7984 public immutable usd;
    /// @notice The deployed `binance_attestation` verifiers, one per signer package.
    address public immutable verifierStandard;
    address public immutable verifierAndroid;
    address public immutable verifierAndroidFactory;
    /// @notice Receives every payment.
    address public immutable treasury;
    /// @notice Merkle root of the BABT operators a proof may name.
    bytes32 public immutable signerRoot;
    /// @notice The OPRF key a proof's nullifier must come from.
    /// @dev Under a key someone else holds, a nullifier is whatever they choose, and so is the limit.
    bytes32 public immutable oprfKeyHash;
    /// @notice When round 0 opened.
    uint256 public immutable startedAt;

    /// @dev Nullifiers are per round already (the scope names the round).
    mapping(bytes32 nullifier => euint64) private _purchased;

    error WrongChain(uint256 chainId);
    error ContractNotDeployed(address target);
    error ZeroAddress();
    error InvalidPin();
    error UnknownSignerVariant(uint8 signerVariant);
    error ProofRequired();
    error InvalidPublicInputCount(uint256 count);
    error InvalidPublicInputByte(uint256 index);
    error InvalidPublicInputField(uint256 index);
    error IdentityProofNotAllowed();
    error WrongBuyDomain();
    error WrongBuyAction();
    error UntrustedIssuer();
    error WrongOprfKey();
    error WrongOprfDomain();
    error WrongRoundScope(uint256 currentRound);
    error AttestedAtNotUint64(uint256 value);
    error AttestedAtTooOld(uint256 attestedAt, uint256 blockTimestamp);
    error AttestedAtInFuture(uint256 attestedAt, uint256 blockTimestamp);
    error InvalidProof();
    error PaymentNotAuthorized();

    /// @param amount Encrypted MOA bought, equal to the test USD paid; zero when nothing moved.
    event Purchased(uint256 indexed round, bytes32 indexed nullifier, address indexed buyer, euint64 amount);

    constructor(
        IERC7984 usd_,
        address verifierStandard_,
        address verifierAndroid_,
        address verifierAndroidFactory_,
        address treasury_,
        bytes32 signerRoot_,
        bytes32 oprfKeyHash_
    ) {
        if (block.chainid != BSC_TESTNET && block.chainid != LOCAL_TEST_CHAIN) {
            revert WrongChain(block.chainid);
        }
        if (address(usd_).code.length == 0) revert ContractNotDeployed(address(usd_));
        if (verifierStandard_.code.length == 0) revert ContractNotDeployed(verifierStandard_);
        if (verifierAndroid_.code.length == 0) revert ContractNotDeployed(verifierAndroid_);
        if (verifierAndroidFactory_.code.length == 0) revert ContractNotDeployed(verifierAndroidFactory_);
        if (treasury_ == address(0)) revert ZeroAddress();
        if (signerRoot_ == bytes32(0) || oprfKeyHash_ == bytes32(0) || uint256(oprfKeyHash_) >= FIELD_MODULUS) {
            revert InvalidPin();
        }
        usd = usd_;
        verifierStandard = verifierStandard_;
        verifierAndroid = verifierAndroid_;
        verifierAndroidFactory = verifierAndroidFactory_;
        treasury = treasury_;
        signerRoot = signerRoot_;
        oprfKeyHash = oprfKeyHash_;
        startedAt = block.timestamp;
        token = new MoaToken();
    }

    /// @notice The round open now. Rounds follow each other without a gap.
    function currentRound() public view returns (uint256) {
        return (block.timestamp - startedAt) / ROUND_LENGTH;
    }

    /// @notice First second after `round`.
    function roundEndsAt(uint256 round) public view returns (uint256) {
        return startedAt + (round + 1) * ROUND_LENGTH;
    }

    /// @notice EIP-712 domain: name "Moa", version "1", this chain, this contract.
    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("Moa"), keccak256("1"), block.chainid, address(this)));
    }

    /// @notice EIP-712 hashStruct of `Buy(buyer)`; the action hash, not the full signing digest.
    /// @dev Binds a proof to one buying wallet, so a copied proof is useless to anyone else.
    function buyActionHash(address buyer) public pure returns (bytes32) {
        return keccak256(abi.encode(BUY_TYPEHASH, buyer));
    }

    /// @notice A scope or domain string as the proof publishes it: keccak256(UTF-8) mod the field.
    function oprfName(string memory name) public pure returns (bytes32) {
        return bytes32(uint256(keccak256(bytes(name))) % FIELD_MODULUS);
    }

    /// @notice Pass this exact string as the request's `scope`; the app hashes it once.
    /// @dev Independent of the buying wallet: a buyer-dependent scope would give one limit per wallet.
    function roundScope(uint256 round) public view returns (string memory) {
        bytes32 seed = keccak256(abi.encode(block.chainid, address(this), round));
        bytes memory encoded = new bytes(64);
        bytes16 alphabet = "0123456789abcdef";
        for (uint256 i; i < 32; ++i) {
            encoded[2 * i] = alphabet[uint8(seed[i]) >> 4];
            encoded[2 * i + 1] = alphabet[uint8(seed[i]) & 15];
        }
        return string.concat("moa-sale:v1:", string(encoded));
    }

    /// @notice The verifier for a signer package: 0 standard (iPhone), 1 android, 2 android_factory.
    /// @dev Any other value reverts; it never resolves to another package's verifier.
    function verifierFor(uint8 signerVariant) public view returns (address) {
        if (signerVariant == SIGNER_STANDARD) return verifierStandard;
        if (signerVariant == SIGNER_ANDROID) return verifierAndroid;
        if (signerVariant == SIGNER_ANDROID_FACTORY) return verifierAndroidFactory;
        revert UnknownSignerVariant(signerVariant);
    }

    /// @notice Encrypted MOA a nullifier has bought. The zero handle means it has never bought.
    function purchasedBy(bytes32 nullifier) external view returns (euint64) {
        return _purchased[nullifier];
    }

    /// @notice Whether `account` may decrypt what `nullifier` has bought: only the wallet that sent
    ///         its latest purchase may.
    function canReadPurchased(bytes32 nullifier, address account) external view returns (bool) {
        euint64 total = _purchased[nullifier];
        return FHE.isInitialized(total) && FHE.isAllowed(total, account);
    }

    /// @notice Read-only preflight: reverts with the reason `buy` would refuse this proof.
    /// @param signerVariant The signer package that made the proof; see `verifierFor`.
    /// @return nullifier The nullifier the purchase would count against.
    function verifyBuyer(address buyer, uint8 signerVariant, bytes calldata proof, bytes32[] calldata publicInputs)
        external
        view
        returns (bytes32 nullifier)
    {
        return _check(buyer, signerVariant, proof, publicInputs);
    }

    /// @notice Buy MOA for the calling wallet.
    /// @param encryptedAmount MOA to buy (6 decimals), encrypted for this contract and the caller.
    /// @param inputProof The encryption proof that comes with `encryptedAmount`.
    /// @param signerVariant The signer package that made `proof`; see `verifierFor`.
    /// @param proof A `binance_attestation` proof whose action names the caller.
    /// @dev The caller must first make this contract an operator on `usd`. The same proof may be used
    ///      again by the same buyer while it is fresh; the limit counts every purchase.
    function buy(
        externalEuint64 encryptedAmount,
        bytes calldata inputProof,
        uint8 signerVariant,
        bytes calldata proof,
        bytes32[] calldata publicInputs
    ) external nonReentrant {
        bytes32 nullifier = _check(msg.sender, signerVariant, proof, publicInputs);
        if (!usd.isOperator(msg.sender, address(this))) revert PaymentNotAuthorized();

        euint64 requested = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 before = _purchased[nullifier];
        if (!FHE.isInitialized(before)) before = FHE.asEuint64(0);

        // Compared with what is left, never as `before + requested`, which could wrap around.
        ebool withinLimit = FHE.le(requested, FHE.sub(LIMIT_PER_ROUND, before));
        euint64 toPay = FHE.select(withinLimit, requested, FHE.asEuint64(0));

        // Only what actually moved is credited: the transfer returns zero when the balance is short.
        FHE.allowTransient(toPay, address(usd));
        euint64 paid = usd.confidentialTransferFrom(msg.sender, treasury, toPay);

        euint64 total = FHE.add(before, paid);
        _purchased[nullifier] = total;
        FHE.allowThis(total);
        FHE.allow(total, msg.sender);

        FHE.allowTransient(paid, address(token));
        token.mint(msg.sender, paid);

        // A reader and the contract it reads through both need access to decrypt the event's amount.
        FHE.allowThis(paid);
        FHE.allow(paid, msg.sender);
        emit Purchased(currentRound(), nullifier, msg.sender, paid);
    }

    /// @dev `publicInputs` holds ONE BYTE EACH of four hashes: signal[0..31], EIP-712 domain[32..63],
    ///      action[64..95], signer root[96..127]. Then whole field elements: OPRF key hash[128],
    ///      OPRF domain[129], scope[130], nullifier[131], attested_at[132] (unix seconds, u64).
    function _check(address buyer, uint8 signerVariant, bytes calldata proof, bytes32[] calldata publicInputs)
        private
        view
        returns (bytes32 nullifier)
    {
        address verifier = verifierFor(signerVariant);
        if (buyer == address(0)) revert ZeroAddress();
        if (proof.length == 0) revert ProofRequired();
        if (publicInputs.length != PUBLIC_INPUT_COUNT) revert InvalidPublicInputCount(publicInputs.length);

        bytes32[4] memory hashes;
        for (uint256 i; i < BYTE_FIELDS; ++i) {
            uint256 value = uint256(publicInputs[i]);
            if (value > 255) revert InvalidPublicInputByte(i);
            hashes[i / 32] = bytes32((uint256(hashes[i / 32]) << 8) | value);
        }
        // A value at or above the modulus aliases a smaller one inside the verifier, which would give
        // one nullifier a second spelling and so a second limit.
        for (uint256 i = BYTE_FIELDS; i < PUBLIC_INPUT_COUNT; ++i) {
            if (uint256(publicInputs[i]) >= FIELD_MODULUS) revert InvalidPublicInputField(i);
        }
        if (hashes[0] != bytes32(0)) revert IdentityProofNotAllowed();
        if (hashes[1] != domainSeparator()) revert WrongBuyDomain();
        if (hashes[2] != buyActionHash(buyer)) revert WrongBuyAction();
        if (hashes[3] != signerRoot) revert UntrustedIssuer();
        if (publicInputs[OPRF_KEY_HASH_INDEX] != oprfKeyHash) revert WrongOprfKey();
        if (publicInputs[OPRF_DOMAIN_INDEX] != oprfName(OPRF_DOMAIN)) revert WrongOprfDomain();
        uint256 round = currentRound();
        if (publicInputs[SCOPE_INDEX] != oprfName(roundScope(round))) revert WrongRoundScope(round);
        nullifier = publicInputs[NULLIFIER_INDEX];
        _checkAttestedAt(uint256(publicInputs[ATTESTED_AT_INDEX]));

        // The verifier can REVERT on an invalid proof, not only return false.
        try IBinanceAttestationVerifier(verifier).verify(proof, publicInputs) returns (bool valid) {
            if (!valid) revert InvalidProof();
        } catch {
            revert InvalidProof();
        }
    }

    function _checkAttestedAt(uint256 attestedAt) private view {
        if (attestedAt > type(uint64).max) revert AttestedAtNotUint64(attestedAt);
        if (attestedAt + ATTESTED_AT_MAX_AGE < block.timestamp) revert AttestedAtTooOld(attestedAt, block.timestamp);
        if (attestedAt > block.timestamp + ATTESTED_AT_MAX_FUTURE) {
            revert AttestedAtInFuture(attestedAt, block.timestamp);
        }
    }
}
