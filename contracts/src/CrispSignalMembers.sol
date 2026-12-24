// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IE3RefundManager, IInterfold} from "./interfaces/IInterfold.sol";

/// @notice The part of `CRISPProgram` the board reads.
interface ICrispProgram {
    function interfold() external view returns (address);
}

/// @notice Creates CRISP polls that only the addresses of a fixed voter list can vote in. Testnet pilot.
/// @dev Each poll is one Interfold E3 running `CRISPProgram` with `CensusMode.BY_REQUESTER`. The board holds the Merkle
///      root of the poll's voters and the IPFS CID of their addresses. The CRISP server reads both from this contract,
///      the requester (`getCensusCommitment`), rebuilds the root from the addresses and posts it to the program, which
///      proves ballots against it. It could post another root, so clients compare the two.
///
///      Nothing here checks that the document exists or rebuilds the root: if it does not, no root is posted and nobody
///      can vote. A creator chooses who is on the list, so an app must work out for itself who that is.
///
///      Ballots are secret, but the address each one belongs to is public.
contract CrispSignalMembers {
    using SafeERC20 for IERC20;

    /// @dev `CRISPProgram.CreditMode.CONSTANT`, the only one a requester census may use: one vote per address.
    uint256 internal constant CREDIT_MODE_CONSTANT = 0;
    uint256 internal constant CREDITS = 1;
    /// @dev `CRISPProgram.CensusMode.BY_REQUESTER`.
    uint256 internal constant CENSUS_MODE_BY_REQUESTER = 1;

    struct Poll {
        uint256 e3Id;
        address creator;
        IERC20 feeToken;
        uint64 createdAt;
        uint256 censusRoot;
        string censusCid;
        string metadataCid;
    }

    /// @param censusRoot Root of the lean incremental Merkle tree (Poseidon, BN254) over `hash(address, 1)` of every
    ///        voter, in ascending order of address.
    /// @param censusCid IPFS CID of `{"addresses": ["0x…", …]}`, the voters.
    /// @param metadataCid IPFS CID of the poll's title, description and option labels.
    /// @param numOptions Number of options, 2 to 10 (CRISP's limit).
    /// @param inputWindow Unix seconds `[start, end]`. The program takes ballots until its availability window
    ///        before `end` (`inputCommitmentDeadline`).
    /// @param maxFee The most the creator pays, in fee-token units.
    struct PollRequest {
        uint256 censusRoot;
        string censusCid;
        string metadataCid;
        uint256 numOptions;
        uint256[2] inputWindow;
        IInterfold.CommitteeSize committeeSize;
        uint8 paramSet;
        bytes computeProviderParams;
        bytes32 expectedCryptoConfigId;
        uint256 maxFee;
    }

    IInterfold public immutable INTERFOLD;
    address public immutable CRISP_PROGRAM;

    Poll[] internal _polls;
    /// @dev Poll id + 1, so an E3 this board did not request reads as zero.
    mapping(uint256 e3Id => uint256) internal _pollOf;
    /// @notice The refund manager Interfold snapshotted for a poll's E3; its owner may replace the global one later.
    mapping(uint256 pollId => address) public refundManagerOf;

    event PollCreated(
        uint256 indexed pollId,
        uint256 indexed e3Id,
        address indexed creator,
        uint256 censusRoot,
        string censusCid,
        string metadataCid
    );
    event RefundForwarded(uint256 indexed pollId, address indexed creator, uint256 amount);

    error TestnetOnly();
    error InvalidConfiguration();
    error MissingCensus();
    error MissingMetadata();
    error FeeAboveMax(uint256 fee, uint256 maxFee);
    error UnknownPoll(uint256 pollId);
    error UnknownE3(uint256 e3Id);
    error NotCreator(address caller);

    constructor(IInterfold interfold, address crispProgram) {
        if (block.chainid == 1) revert TestnetOnly();
        if (
            address(interfold).code.length == 0 || crispProgram.code.length == 0
                || ICrispProgram(crispProgram).interfold() != address(interfold)
        ) revert InvalidConfiguration();
        INTERFOLD = interfold;
        CRISP_PROGRAM = crispProgram;
    }

    /// @notice Requests the poll's E3. The caller must have approved this contract for the fee (`getE3Quote`) in
    ///         Interfold's fee token. The program validates `numOptions` and the timing of `inputWindow`.
    function createPoll(PollRequest calldata r) external returns (uint256 pollId, uint256 e3Id) {
        if (bytes(r.metadataCid).length == 0) revert MissingMetadata();
        if (r.censusRoot == 0 || bytes(r.censusCid).length == 0) revert MissingCensus();

        IERC20 feeToken = INTERFOLD.feeToken();
        IInterfold.E3RequestParams memory request = IInterfold.E3RequestParams({
            committeeSize: r.committeeSize,
            inputWindow: r.inputWindow,
            e3Program: CRISP_PROGRAM,
            paramSet: r.paramSet,
            computeProviderParams: r.computeProviderParams,
            // token, minimum voting power, options, credit mode, credits, census mode, divisor. No token is read.
            customParams: abi.encode(
                address(0),
                uint256(0),
                r.numOptions,
                CREDIT_MODE_CONSTANT,
                CREDITS,
                CENSUS_MODE_BY_REQUESTER,
                uint256(0)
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
        _polls.push(
            Poll(
                e3Id, msg.sender, feeToken, uint64(block.timestamp), r.censusRoot, r.censusCid, r.metadataCid
            )
        );
        _pollOf[e3Id] = pollId + 1;
        refundManagerOf[pollId] = INTERFOLD.e3RefundManager();
        emit PollCreated(pollId, e3Id, msg.sender, r.censusRoot, r.censusCid, r.metadataCid);
    }

    /// @notice The voters of a round, for the CRISP server: their root and where their addresses are. Never changes for an E3.
    function getCensusCommitment(uint256 e3Id) external view returns (uint256 root, string memory cid) {
        uint256 plusOne = _pollOf[e3Id];
        if (plusOne == 0) revert UnknownE3(e3Id);
        Poll storage poll = _polls[plusOne - 1];
        return (poll.censusRoot, poll.censusCid);
    }

    /// @notice Claims the requester refund of a failed poll and forwards it to the poll's creator.
    function claimRefund(uint256 pollId) external returns (uint256 amount) {
        Poll storage poll = _poll(pollId);
        if (msg.sender != poll.creator) revert NotCreator(msg.sender);
        uint256 before = poll.feeToken.balanceOf(address(this));
        IE3RefundManager(refundManagerOf[pollId]).claimRequesterRefund(poll.e3Id);
        amount = poll.feeToken.balanceOf(address(this)) - before;
        poll.feeToken.safeTransfer(poll.creator, amount);
        emit RefundForwarded(pollId, poll.creator, amount);
    }

    function pollCount() external view returns (uint256) {
        return _polls.length;
    }

    function getPoll(uint256 pollId) external view returns (Poll memory) {
        return _poll(pollId);
    }

    function _poll(uint256 pollId) internal view returns (Poll storage) {
        if (pollId >= _polls.length) revert UnknownPoll(pollId);
        return _polls[pollId];
    }
}
