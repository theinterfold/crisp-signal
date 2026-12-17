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
    /// @notice What the creator paid for a poll (the Interfold quote), the bound of everything the board returns for it.
    mapping(uint256 pollId => uint256) public feePaid;
    /// @notice What the board has already returned to a poll's creator (refunds and direct payments together).
    mapping(uint256 pollId => uint256) public returned;

    event PollCreated(
        uint256 indexed pollId, uint256 indexed e3Id, address indexed creator, string metadataCid
    );
    event RefundForwarded(uint256 indexed pollId, address indexed creator, uint256 amount);
    event DirectPaymentRecovered(uint256 indexed pollId, address indexed creator, uint256 amount);

    error InvalidConfiguration();
    error MissingMetadata();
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
        feePaid[pollId] = fee;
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
    /// @dev What the board can check, and what it cannot:
    ///      - It can check the case itself: the poll's E3 is `Complete` and the ciphernode registry shows no active committee node for it.
    ///        A round with any active node at settlement pays the nodes, never the requester, so a poll with active nodes is refused.
    ///      - It cannot see how much Interfold sent (`e3Payments` is zeroed when it settles), nor whose tokens a balance is. The recovery is
    ///        therefore bounded: only the poll's creator, at most what they paid for the poll minus what the board already returned for it
    ///        (`feePaid - returned`), and never more than the board holds.
    ///      Residual risk, accepted: (1) if two polls qualify, their creators share the board's balance first come, first served, each up
    ///      to their own fee; (2) the registry's active list is read now, so a node expelled from a committee after a normal settlement
    ///      would make a normally paid poll qualify, and its creator could then take up to their fee from a stray that belongs to another
    ///      creator, if one exists. Neither can touch anything but money already stranded in this contract.
    function recoverDirectPayment(uint256 pollId) external returns (uint256 amount) {
        Poll storage poll = _poll(pollId);
        if (msg.sender != poll.creator) revert NotCreator(msg.sender);
        if (INTERFOLD.getE3Stage(poll.e3Id) != E3_STAGE_COMPLETE) revert PollNotComplete(pollId);
        (address[] memory active,) = ICiphernodeRegistry(INTERFOLD.ciphernodeRegistry()).getActiveCommitteeNodes(poll.e3Id);
        if (active.length != 0) revert CommitteeNotEmpty(pollId);
        uint256 paid = feePaid[pollId];
        uint256 done = returned[pollId];
        uint256 remaining = paid > done ? paid - done : 0;
        uint256 held = poll.feeToken.balanceOf(address(this));
        amount = remaining < held ? remaining : held;
        if (amount == 0) revert NothingToRecover(pollId);
        returned[pollId] = done + amount;
        poll.feeToken.safeTransfer(poll.creator, amount);
        emit DirectPaymentRecovered(pollId, poll.creator, amount);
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
