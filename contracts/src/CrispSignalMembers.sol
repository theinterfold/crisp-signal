// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ICiphernodeRegistry, IE3RefundManager, IInterfold} from "./interfaces/IInterfold.sol";

/// @notice The part of `CRISPAztecListProgram` the board reads.
interface ICrispListProgram {
    function interfold() external view returns (address);
}

/// @notice Creates CRISP polls that only the addresses of a fixed voter list can vote in. Testnet pilot.
/// @dev Each poll is one Interfold E3 running `CRISPAztecListProgram`: the Merkle root of the voters goes with the request,
///      the program sends it to Aztec, and the Aztec contract checks every ballot against it. No server posts or chooses it.
///      The board also holds the IPFS CID of the addresses, from which voters rebuild the tree their proof needs.
///
///      Nothing here checks that the document exists or rebuilds the root: if it does not, nobody can vote. A creator
///      chooses who is on the list, so an app must work out for itself who that is.
///
///      Ballots are secret, but the address each one belongs to is public.
contract CrispSignalMembers {
    using SafeERC20 for IERC20;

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
    ///        voter, in the order of the published list. The program refuses zero and anything that is not a field element.
    /// @param censusCid IPFS CID of `{"addresses": ["0x…", …]}`, the voters.
    /// @param metadataCid IPFS CID of the poll's title, description and option labels.
    /// @param numOptions Number of options, 2 to 10 (CRISP's limit).
    /// @param inputWindow Unix seconds `[start, end]`: when Aztec takes ballots.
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

    /// @dev `IInterfold.E3Stage.Complete`.
    uint8 internal constant E3_STAGE_COMPLETE = 5;

    IInterfold public immutable INTERFOLD;
    address public immutable CRISP_PROGRAM;

    Poll[] internal _polls;
    /// @notice The refund manager Interfold snapshotted for a poll's E3; its owner may replace the global one later.
    mapping(uint256 pollId => address) public refundManagerOf;
    /// @notice The registry that holds the committee of a poll's E3; Interfold's owner may replace the global one later.
    mapping(uint256 pollId => address) public registryOf;
    /// @notice The most Interfold can pay the board directly for a poll: the fee less the flat randomness fee it keeps.
    mapping(uint256 pollId => uint256) public directPaymentCap;
    /// @notice What the board has already returned to a poll's creator.
    mapping(uint256 pollId => uint256) public returned;

    event PollCreated(
        uint256 indexed pollId,
        uint256 indexed e3Id,
        address indexed creator,
        uint256 censusRoot,
        string censusCid,
        string metadataCid
    );
    event RefundForwarded(uint256 indexed pollId, address indexed creator, uint256 amount);
    event DirectPaymentRecovered(uint256 indexed pollId, address indexed creator, uint256 amount);

    error TestnetOnly();
    error InvalidConfiguration();
    error MissingCensus();
    error MissingMetadata();
    error FeeAboveMax(uint256 fee, uint256 maxFee);
    error UnknownPoll(uint256 pollId);
    error NotCreator(address caller);
    error PollNotComplete(uint256 pollId);
    error CommitteeNotEmpty(uint256 pollId);
    error NothingToRecover(uint256 pollId);

    constructor(IInterfold interfold, address crispProgram) {
        if (block.chainid == 1) revert TestnetOnly();
        if (
            address(interfold).code.length == 0 || crispProgram.code.length == 0
                || ICrispListProgram(crispProgram).interfold() != address(interfold)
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
            customParams: abi.encode(r.numOptions, r.censusRoot),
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
        refundManagerOf[pollId] = INTERFOLD.e3RefundManager();
        registryOf[pollId] = INTERFOLD.ciphernodeRegistry();
        directPaymentCap[pollId] = _directPaymentCap(fee);
        emit PollCreated(pollId, e3Id, msg.sender, r.censusRoot, r.censusCid, r.metadataCid);
    }

    /// @notice Claims the requester refund of a failed poll and forwards it to the poll's creator.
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

    /// @notice Forwards what Interfold paid straight to this contract for a completed poll. It does so only when no active
    ///         committee node is left to pay, and without a callback, so the money would otherwise stay here.
    /// @dev The rule and its limit are those of `CrispSignalAztec.recoverDirectPayment`: the poll must be complete with an
    ///      empty committee, and the creator gets at most what Interfold pays in that case, once.
    function recoverDirectPayment(uint256 pollId) external returns (uint256 amount) {
        Poll storage poll = _poll(pollId);
        if (msg.sender != poll.creator) revert NotCreator(msg.sender);
        if (INTERFOLD.getE3Stage(poll.e3Id) != E3_STAGE_COMPLETE) revert PollNotComplete(pollId);
        (address[] memory active,) = ICiphernodeRegistry(registryOf[pollId]).getActiveCommitteeNodes(poll.e3Id);
        if (active.length != 0) revert CommitteeNotEmpty(pollId);
        uint256 cap = directPaymentCap[pollId];
        uint256 done = returned[pollId];
        uint256 remaining = cap > done ? cap - done : 0;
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

    /// @dev `getPricingConfig()` is 16 static words, the last being `randomnessFlatFee`. Any other shape is not read, and the
    ///      cap is then the whole fee.
    function _directPaymentCap(uint256 fee) internal view returns (uint256) {
        (bool ok, bytes memory data) = address(INTERFOLD).staticcall(abi.encodeWithSignature("getPricingConfig()"));
        if (!ok || data.length != 16 * 32) return fee;
        uint256 flat;
        assembly {
            flat := mload(add(data, 0x200)) // the 16th word, after the length word
        }
        return fee > flat ? fee - flat : 0;
    }

    function _poll(uint256 pollId) internal view returns (Poll storage) {
        if (pollId >= _polls.length) revert UnknownPoll(pollId);
        return _polls[pollId];
    }
}
