// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ICiphernodeRegistry, IE3RefundManager, IInterfold} from "./interfaces/IInterfold.sol";

/// @notice The part of a CRISP program on Aztec a board reads.
interface ICrispProgram {
    function interfold() external view returns (address);
}

/// @notice What the testnet boards share: they request a round from Interfold with the creator's money, and give back to the
///         creator what Interfold returns of it.
abstract contract CrispPilotBoard {
    using SafeERC20 for IERC20;

    /// @dev `IInterfold.E3Stage.Complete`.
    uint8 internal constant E3_STAGE_COMPLETE = 5;

    IInterfold public immutable INTERFOLD;
    address public immutable CRISP_PROGRAM;

    /// @notice The refund manager Interfold snapshotted for a poll's E3; its owner may replace the global one later.
    mapping(uint256 pollId => address) public refundManagerOf;
    /// @notice The registry that holds the committee of a poll's E3; Interfold's owner may replace the global one later.
    mapping(uint256 pollId => address) public registryOf;
    /// @notice The most Interfold can pay the board directly for a poll: the fee less the flat randomness fee it keeps.
    mapping(uint256 pollId => uint256) public directPaymentCap;
    /// @notice What the board has already returned to a poll's creator.
    mapping(uint256 pollId => uint256) public returned;

    event RefundForwarded(uint256 indexed pollId, address indexed creator, uint256 amount);
    event DirectPaymentRecovered(uint256 indexed pollId, address indexed creator, uint256 amount);

    error TestnetOnly();
    error InvalidConfiguration();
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
                || ICrispProgram(crispProgram).interfold() != address(interfold)
        ) revert InvalidConfiguration();
        INTERFOLD = interfold;
        CRISP_PROGRAM = crispProgram;
    }

    /// @dev What a poll's money belongs to; reverts with {UnknownPoll}.
    function _accountOf(uint256 pollId)
        internal
        view
        virtual
        returns (uint256 e3Id, address creator, IERC20 feeToken);

    /// @dev Requests a poll's round, paid by the caller, who must have approved this contract for the fee
    ///      (`getE3Quote`) in Interfold's fee token. Sets the request's fee token and lowers `maxFee` to the quote.
    function _requestRound(IInterfold.E3RequestParams memory request)
        internal
        returns (uint256 e3Id, IERC20 feeToken, uint256 fee)
    {
        feeToken = INTERFOLD.feeToken();
        request.expectedFeeToken = feeToken;
        fee = INTERFOLD.getE3Quote(request);
        if (fee > request.maxFee) revert FeeAboveMax(fee, request.maxFee);
        request.maxFee = fee;

        feeToken.safeTransferFrom(msg.sender, address(this), fee);
        feeToken.forceApprove(address(INTERFOLD), fee);
        (e3Id,) = INTERFOLD.request(request);
        feeToken.forceApprove(address(INTERFOLD), 0);
    }

    /// @dev Notes what the refunds of poll `pollId`, whose round was just requested for `fee`, depend on.
    function _trackMoney(uint256 pollId, uint256 fee) internal {
        refundManagerOf[pollId] = INTERFOLD.e3RefundManager();
        registryOf[pollId] = INTERFOLD.ciphernodeRegistry();
        directPaymentCap[pollId] = _directPaymentCap(fee);
    }

    /// @notice Claims the requester refund of a failed poll and forwards it to the poll's creator.
    function claimRefund(uint256 pollId) external returns (uint256 amount) {
        (uint256 e3Id, address creator, IERC20 feeToken) = _accountOf(pollId);
        if (msg.sender != creator) revert NotCreator(msg.sender);
        uint256 before = feeToken.balanceOf(address(this));
        IE3RefundManager(refundManagerOf[pollId]).claimRequesterRefund(e3Id);
        amount = feeToken.balanceOf(address(this)) - before;
        returned[pollId] += amount;
        feeToken.safeTransfer(creator, amount);
        emit RefundForwarded(pollId, creator, amount);
    }

    /// @notice Forwards what Interfold paid straight to this contract for a completed poll. It does so only when no active
    ///         committee node is left to pay, and without a callback, so the money would otherwise stay here.
    /// @dev The rule and its limit are those of `CrispSignalAztec.recoverDirectPayment`: the poll must be complete with an
    ///      empty committee, and the creator gets at most what Interfold pays in that case, once.
    function recoverDirectPayment(uint256 pollId) external returns (uint256 amount) {
        (uint256 e3Id, address creator, IERC20 feeToken) = _accountOf(pollId);
        if (msg.sender != creator) revert NotCreator(msg.sender);
        if (INTERFOLD.getE3Stage(e3Id) != E3_STAGE_COMPLETE) revert PollNotComplete(pollId);
        (address[] memory active,) = ICiphernodeRegistry(registryOf[pollId]).getActiveCommitteeNodes(e3Id);
        if (active.length != 0) revert CommitteeNotEmpty(pollId);
        uint256 cap = directPaymentCap[pollId];
        uint256 done = returned[pollId];
        uint256 remaining = cap > done ? cap - done : 0;
        uint256 held = feeToken.balanceOf(address(this));
        amount = remaining < held ? remaining : held;
        if (amount == 0) revert NothingToRecover(pollId);
        returned[pollId] = done + amount;
        feeToken.safeTransfer(creator, amount);
        emit DirectPaymentRecovered(pollId, creator, amount);
    }

    /// @dev `getPricingConfig()` is 16 static words, the last being `randomnessFlatFee`. Any other shape is not read, and the
    ///      cap is then the whole fee.
    function _directPaymentCap(uint256 fee) internal view returns (uint256) {
        (bool ok, bytes memory data) =
            address(INTERFOLD).staticcall(abi.encodeWithSignature("getPricingConfig()"));
        if (!ok || data.length != 16 * 32) return fee;
        uint256 flat;
        assembly {
            flat := mload(add(data, 0x200)) // the 16th word, after the length word
        }
        return fee > flat ? fee - flat : 0;
    }
}
