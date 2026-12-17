// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ICiphernodeRegistry, IE3RefundManager, IInterfold} from "./interfaces/IInterfold.sol";

/// @notice The part of `CRISPAztecProgram` the board reads.
interface ICrispAztecProgram {
    function interfold() external view returns (address);
}

/// @notice Creates CRISP signalling polls whose ballots are cast on Aztec.
/// @dev Each poll is one Interfold E3 running `CRISPAztecProgram`: eligibility (ZKPassport), the census and
///      the ballots live on Aztec, the committee, the compute and the tally stay on Ethereum. This contract
///      is the E3 requester, so it pays the fee (pulled from the poll creator) and forwards any refund of a
///      failed E3 back to the creator. It is the only L1 transaction a poll needs.
///
///      Poll text and options live off-chain under `metadataCid` (IPFS); the number of options and the
///      eligibility rules (`minAge`, `allowMockDocuments` and the nationality rule) are fixed by the E3's
///      custom parameters, which the program checks and the Aztec contract enforces on every registration and
///      ballot. Voters register on Aztec: their ZKPassport proof is verified there, which needs a proof the
///      Aztec verifier accepts (circuits proved with bb 6).
contract CrispSignalAztec {
    using SafeERC20 for IERC20;

    /// @dev One credit per registered document: one vote each.
    uint256 internal constant CREDITS = 1;

    /// @dev `IInterfold.E3Stage.Complete`.
    uint8 internal constant E3_STAGE_COMPLETE = 5;

    struct Poll {
        uint256 e3Id;
        address creator;
        IERC20 feeToken;
        uint64 createdAt;
        string metadataCid;
    }

    /// @param metadataCid IPFS CID of the poll's title, description and option labels.
    /// @param numOptions Number of options, 2 to 10 (CRISP's limit).
    /// @param inputWindow Unix seconds `[start, end]` during which ballots are accepted.
    /// @param minAge Minimum age voters prove with ZKPassport; 0 for none, at most 99.
    /// @param allowMockDocuments Accept ZKPassport mock documents (testing only). Reverts with
    ///        `MockDocumentsNotAllowed` on a board deployed without `ALLOW_MOCK_DOCUMENTS`.
    /// @param nationalityMode 0 any nationality, 1 only `countries`, 2 all but `countries`.
    /// @param countries ICAO alpha-3 codes (`DEU`), 1 to 200 when `nationalityMode` is not 0, none otherwise.
    /// @param nationalityCommitment With a nationality rule: ZKPassport's commitment to `countries` (the Aztec
    ///        verifier checks the proof against it, and Ethereum cannot recompute it); 0 otherwise.
    /// @param maxFee The most the creator pays, in fee-token units.
    struct PollRequest {
        string metadataCid;
        uint256 numOptions;
        uint256[2] inputWindow;
        IInterfold.CommitteeSize committeeSize;
        uint8 paramSet;
        bytes computeProviderParams;
        bytes32 expectedCryptoConfigId;
        uint256 minAge;
        bool allowMockDocuments;
        uint8 nationalityMode;
        string[] countries;
        uint256 nationalityCommitment;
        uint256 maxFee;
    }

    IInterfold public immutable INTERFOLD;
    address public immutable CRISP_PROGRAM;
    /// @notice Whether polls may accept ZKPassport mock documents, which anyone can generate. True on testnet
    ///         boards only; a production board is deployed with false and can never create such a poll (the
    ///         constructor refuses true on Ethereum mainnet).
    bool public immutable ALLOW_MOCK_DOCUMENTS;

    Poll[] internal _polls;

    /// @notice The Interfold refund manager of a poll's E3 as it was when the poll was created. Interfold sends a failed E3's escrow to
    ///         the manager snapshotted for it, and the owner may later replace the global one, so a refund is claimed from this one.
    mapping(uint256 pollId => address) public refundManagerOf;
    /// @notice The ciphernode registry that held a poll's committee when the poll was created (the Interfold may replace its registry
    ///         later; the committee of this E3 stays in the one that formed it). `recoverDirectPayment` reads the committee from it.
    mapping(uint256 pollId => address) public registryOf;
    /// @notice What the creator paid for a poll (the Interfold quote), the bound of everything the board returns for it.
    mapping(uint256 pollId => uint256) public feePaid;
    /// @notice The most Interfold can pay the board directly for a poll: the fee less the flat randomness fee it keeps for its treasury
    ///         (`e3Payments[e3Id] = quotedFee - randomnessFlatFee`, read from the pricing config in the transaction of the request).
    mapping(uint256 pollId => uint256) public directPaymentCap;
    /// @notice What the board has already returned to a poll's creator (refunds and direct payments together).
    mapping(uint256 pollId => uint256) public returned;

    event PollCreated(
        uint256 indexed pollId, uint256 indexed e3Id, address indexed creator, string metadataCid
    );
    event RefundForwarded(uint256 indexed pollId, address indexed creator, uint256 amount);
    event DirectPaymentRecovered(uint256 indexed pollId, address indexed creator, uint256 amount);

    error InvalidConfiguration();
    error MissingMetadata();
    error InvalidMetadataCid();
    error MockDocumentsNotAllowed();
    error MockDocumentsOnMainnet();
    error FeeAboveMax(uint256 fee, uint256 maxFee);
    error UnknownPoll(uint256 pollId);
    error NotCreator(address caller);
    error PollNotComplete(uint256 pollId);
    error CommitteeNotEmpty(uint256 pollId);
    error NothingToRecover(uint256 pollId);

    constructor(IInterfold interfold, address crispProgram, bool allowMockDocuments) {
        if (
            address(interfold).code.length == 0 || crispProgram.code.length == 0
                || ICrispAztecProgram(crispProgram).interfold() != address(interfold)
        ) revert InvalidConfiguration();
        // No board on Ethereum mainnet can ever accept mock documents, whatever it is deployed with.
        if (allowMockDocuments && block.chainid == 1) revert MockDocumentsOnMainnet();
        INTERFOLD = interfold;
        CRISP_PROGRAM = crispProgram;
        ALLOW_MOCK_DOCUMENTS = allowMockDocuments;
    }

    /// @notice Requests the poll's E3. The caller must have approved this contract for the fee
    ///         (`getE3Quote`) in Interfold's fee token. The program validates `numOptions`, `minAge`, the
    ///         nationality rule and the timing of `inputWindow`, and opens the round on Aztec within this
    ///         transaction.
    function createPoll(PollRequest calldata r) external returns (uint256 pollId, uint256 e3Id) {
        if (bytes(r.metadataCid).length == 0) revert MissingMetadata();
        if (!_isRawSha256Cid(bytes(r.metadataCid))) revert InvalidMetadataCid();
        if (r.allowMockDocuments && !ALLOW_MOCK_DOCUMENTS) revert MockDocumentsNotAllowed();

        IERC20 feeToken = INTERFOLD.feeToken();
        IInterfold.E3RequestParams memory request = IInterfold.E3RequestParams({
            committeeSize: r.committeeSize,
            inputWindow: r.inputWindow,
            e3Program: CRISP_PROGRAM,
            paramSet: r.paramSet,
            computeProviderParams: r.computeProviderParams,
            customParams: abi.encode(
                r.numOptions,
                CREDITS,
                r.minAge,
                r.allowMockDocuments,
                r.nationalityMode,
                r.countries,
                r.nationalityCommitment
            ),
            expectedFeeToken: feeToken,
            expectedCryptoConfigId: r.expectedCryptoConfigId,
            maxFee: r.maxFee
        });

        uint256 fee = INTERFOLD.getE3Quote(request);
        if (fee > r.maxFee) revert FeeAboveMax(fee, r.maxFee);
        request.maxFee = fee;

        feeToken.safeTransferFrom(msg.sender, address(this), fee);
        feeToken.forceApprove(address(INTERFOLD), fee);
        (e3Id,) = INTERFOLD.request(request);
        feeToken.forceApprove(address(INTERFOLD), 0);

        pollId = _polls.length;
        _polls.push(Poll(e3Id, msg.sender, feeToken, uint64(block.timestamp), r.metadataCid));
        // The manager Interfold snapshotted for this E3 in `request` (the same transaction).
        refundManagerOf[pollId] = INTERFOLD.e3RefundManager();
        registryOf[pollId] = INTERFOLD.ciphernodeRegistry();
        feePaid[pollId] = fee;
        directPaymentCap[pollId] = _directPaymentCap(fee);
        emit PollCreated(pollId, e3Id, msg.sender, r.metadataCid);
    }

    /// @notice Claims the requester refund of a failed poll and forwards it to the poll's creator. The refund is claimed from the
    ///         manager that held the poll's E3 when it was created, even if Interfold has since replaced its refund manager.
    function claimRefund(uint256 pollId) external returns (uint256 amount) {
        Poll storage poll = _poll(pollId);
        if (msg.sender != poll.creator) revert NotCreator(msg.sender);
        uint256 before = poll.feeToken.balanceOf(address(this));
        IE3RefundManager(refundManagerOf[pollId]).claimRequesterRefund(poll.e3Id);
        amount = poll.feeToken.balanceOf(address(this)) - before;
        returned[pollId] += amount;
        poll.feeToken.safeTransfer(poll.creator, amount);
        emit RefundForwarded(pollId, poll.creator, amount);
    }

    /// @notice Recovers money Interfold paid straight to this contract as the requester of a completed poll. Interfold does so only when
    ///         a round completes with no active committee node left (`InterfoldPricing.distributeRewards`, `activeLength == 0`); it gives the
    ///         board no callback, so the money would stay here for ever.
    /// @dev The evidence is the poll's own: the board checks that its E3 is `Complete` and that the registry lists no active committee node
    ///      for it, the only case in which Interfold pays the requester instead of the nodes, and caps the recovery at what Interfold
    ///      then pays, `directPaymentCap` (the fee less the flat randomness fee Interfold keeps, snapshotted when the poll was
    ///      created), less what the board already returned for the poll. The committee is read from the registry stored for the poll when
    ///      it was created, so replacing the Interfold's registry cannot change the answer. A poll whose committee was paid is refused. The
    ///      board cannot see the transfer itself (`e3Payments` is zeroed when it settles) nor whose tokens a balance is, so the one case
    ///      it cannot rule out is a committee of which every remaining member was expelled after a normal settlement: its creator could
    ///      then take up to the cap from a stray that belongs to another creator's poll. Anything else needs a payment that exists for
    ///      that very poll.
    function recoverDirectPayment(uint256 pollId) external returns (uint256 amount) {
        Poll storage poll = _poll(pollId);
        if (msg.sender != poll.creator) revert NotCreator(msg.sender);
        if (INTERFOLD.getE3Stage(poll.e3Id) != E3_STAGE_COMPLETE) revert PollNotComplete(pollId);
        (address[] memory active,) = ICiphernodeRegistry(registryOf[pollId]).getActiveCommitteeNodes(poll.e3Id);
        if (active.length != 0) revert CommitteeNotEmpty(pollId);
        uint256 paid = directPaymentCap[pollId];
        uint256 done = returned[pollId];
        uint256 remaining = paid > done ? paid - done : 0;
        uint256 held = poll.feeToken.balanceOf(address(this));
        amount = remaining < held ? remaining : held;
        if (amount == 0) revert NothingToRecover(pollId);
        returned[pollId] = done + amount;
        poll.feeToken.safeTransfer(poll.creator, amount);
        emit DirectPaymentRecovered(pollId, poll.creator, amount);
    }

    /// @dev The one form of CID the web app can check against what an IPFS gateway returns: CIDv1, base32, `raw` codec, sha2-256, which
    ///      is what Pinata gives a small JSON document: `bafkrei` and 52 more base32 characters (59 in all). The app refuses any other form
    ///      (it cannot verify its content), so the board refuses to create a poll it could never be voted on.
    function _isRawSha256Cid(bytes memory cid) internal pure returns (bool) {
        if (cid.length != 59) return false;
        bytes memory prefix = "bafkrei";
        for (uint256 i = 0; i < cid.length; i++) {
            bytes1 c = cid[i];
            if (i < prefix.length) {
                if (c != prefix[i]) return false;
            } else if (!((c >= 0x61 && c <= 0x7a) || (c >= 0x32 && c <= 0x37))) {
                return false;
            }
        }
        // The 8th character holds the last 2 bits of the multihash length byte (0x20, so zeros) and the first 3 bits of the digest: 'a'..'h'.
        // Any other value there is another length (a different hash), not a sha2-256 CID.
        if (cid[7] < 0x61 || cid[7] > 0x68) return false;
        // 36 bytes are 288 bits, 57.6 base32 characters: the last of the 58 carries 3 bits and 2 spare ones, which must be zero (the encoding
        // the app accepts is the canonical one, `lib/cid.ts`).
        uint8 last = uint8(cid[58]);
        return (last < 0x61 ? last - 0x32 + 26 : last - 0x61) & 0x03 == 0;
    }

    /// @dev `getPricingConfig()` of the Interfold is a struct of 16 static words whose last is `randomnessFlatFee` (Interfold 0.20.0 and the
    ///      mainnet and Sepolia deployments). Any other shape is not read, and the cap is then the whole fee: looser, never wrong in the
    ///      creator's disfavour, and it can never make `createPoll` revert.
    function _directPaymentCap(uint256 fee) internal view returns (uint256) {
        (bool ok, bytes memory data) = address(INTERFOLD).staticcall(abi.encodeWithSignature("getPricingConfig()"));
        if (!ok || data.length != 16 * 32) return fee;
        uint256 flat;
        assembly {
            flat := mload(add(data, 0x200)) // the 16th word, after the length word
        }
        return fee > flat ? fee - flat : 0;
    }

    function pollCount() external view returns (uint256) {
        return _polls.length;
    }

    function getPoll(uint256 pollId) external view returns (Poll memory) {
        return _poll(pollId);
    }

    /// @notice A page of polls, newest first, clamped to the start of the list.
    /// @param before The page ends just below this poll id (pass `pollCount()` for the newest page).
    function getPolls(uint256 before, uint256 count)
        external
        view
        returns (uint256[] memory ids, Poll[] memory page)
    {
        uint256 end = before > _polls.length ? _polls.length : before;
        uint256 n = count > end ? end : count;
        ids = new uint256[](n);
        page = new Poll[](n);
        for (uint256 i = 0; i < n; i++) {
            ids[i] = end - 1 - i;
            page[i] = _polls[end - 1 - i];
        }
    }

    function _poll(uint256 pollId) internal view returns (Poll storage) {
        if (pollId >= _polls.length) revert UnknownPoll(pollId);
        return _polls[pollId];
    }
}
