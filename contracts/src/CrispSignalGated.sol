// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {CrispPilotBoard} from "./CrispPilotBoard.sol";
import {IInterfold} from "./interfaces/IInterfold.sol";

/// @notice Creates CRISP polls whose voters pass one or more gates: Aztec contracts that decide who may join, such as an ID check or
///         a voter list. Testnet pilot.
/// @dev Each poll is one Interfold E3 running `CRISPAztecGatedProgram`: the gates go with the request, the program sends them to
///      Aztec, and the Aztec contract calls every one of them when a voter registers. To add a kind of gate, deploy its contract on
///      Aztec: this board takes any.
///
///      Nothing here knows what a gate does. One that lets anybody in lets anybody vote, and one that refuses everybody closes the
///      poll, so an app must know the gates of a poll before it shows who can vote.
contract CrispSignalGated is CrispPilotBoard {
    struct Poll {
        uint256 e3Id;
        address creator;
        IERC20 feeToken;
        uint64 createdAt;
        string metadataCid;
    }

    /// @dev `CRISPAztecGatedProgram.Gate`.
    /// @param contractAddress The gate's Aztec address.
    /// @param selector The selector of its check function.
    /// @param config The setting that function gets, for example the root of a voter list.
    /// @param data What `config` stands for, for apps, for example the IPFS CID of the list. Nobody checks that the two agree.
    struct Gate {
        bytes32 contractAddress;
        uint32 selector;
        bytes32 config;
        bytes data;
    }

    /// @param gates 1 to 4 gates; a voter must pass all of them.
    /// @param metadataCid IPFS CID of the poll's title, description and option labels.
    /// @param numOptions Number of options, 2 to 10 (CRISP's limit).
    /// @param inputWindow Unix seconds `[start, end]`: when Aztec takes ballots.
    /// @param maxFee The most the creator pays, in fee-token units.
    struct PollRequest {
        Gate[] gates;
        string metadataCid;
        uint256 numOptions;
        uint256[2] inputWindow;
        IInterfold.CommitteeSize committeeSize;
        uint8 paramSet;
        bytes computeProviderParams;
        bytes32 expectedCryptoConfigId;
        uint256 maxFee;
    }

    /// @dev One vote each.
    uint256 internal constant CREDITS = 1;

    Poll[] internal _polls;

    event PollCreated(
        uint256 indexed pollId, uint256 indexed e3Id, address indexed creator, string metadataCid
    );

    constructor(IInterfold interfold, address crispProgram) CrispPilotBoard(interfold, crispProgram) {}

    /// @notice Requests the poll's E3. The caller must have approved this contract for the fee (`getE3Quote`) in
    ///         Interfold's fee token. The program validates the gates, `numOptions` and the timing of `inputWindow`.
    function createPoll(PollRequest calldata r) external returns (uint256 pollId, uint256 e3Id) {
        if (bytes(r.metadataCid).length == 0) revert MissingMetadata();

        IERC20 feeToken;
        uint256 fee;
        (e3Id, feeToken, fee) = _requestRound(
            IInterfold.E3RequestParams({
                committeeSize: r.committeeSize,
                inputWindow: r.inputWindow,
                e3Program: CRISP_PROGRAM,
                paramSet: r.paramSet,
                computeProviderParams: r.computeProviderParams,
                customParams: abi.encode(r.numOptions, CREDITS, r.gates),
                expectedFeeToken: IERC20(address(0)),
                expectedCryptoConfigId: r.expectedCryptoConfigId,
                maxFee: r.maxFee
            })
        );
        pollId = _polls.length;
        _polls.push(Poll(e3Id, msg.sender, feeToken, uint64(block.timestamp), r.metadataCid));
        _trackMoney(pollId, fee);
        emit PollCreated(pollId, e3Id, msg.sender, r.metadataCid);
    }

    function pollCount() external view returns (uint256) {
        return _polls.length;
    }

    /// @notice The poll. Its gates are in the custom parameters of its E3 (`Interfold.getE3`).
    function getPoll(uint256 pollId) external view returns (Poll memory) {
        return _poll(pollId);
    }

    function _accountOf(uint256 pollId) internal view override returns (uint256, address, IERC20) {
        Poll storage poll = _poll(pollId);
        return (poll.e3Id, poll.creator, poll.feeToken);
    }

    function _poll(uint256 pollId) internal view returns (Poll storage) {
        if (pollId >= _polls.length) revert UnknownPoll(pollId);
        return _polls[pollId];
    }
}
