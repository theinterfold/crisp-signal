// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {CrispPilotBoard} from "./CrispPilotBoard.sol";
import {IInterfold} from "./interfaces/IInterfold.sol";

/// @notice Creates CRISP polls that only the addresses of a fixed voter list can vote in. Testnet pilot.
/// @dev Each poll is one Interfold E3 running `CRISPAztecListProgram`: the Merkle root of the voters goes with the request,
///      the program sends it to Aztec, and the Aztec contract checks every ballot against it. No server posts or chooses it.
///      The board also holds the IPFS CID of the addresses, from which voters rebuild the tree their proof needs.
///
///      Nothing here checks that the document exists or rebuilds the root: if it does not, nobody can vote. A creator
///      chooses who is on the list, so an app must work out for itself who that is.
///
///      Ballots are secret, but the address each one belongs to is public.
contract CrispSignalMembers is CrispPilotBoard {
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

    Poll[] internal _polls;

    event PollCreated(
        uint256 indexed pollId,
        uint256 indexed e3Id,
        address indexed creator,
        uint256 censusRoot,
        string censusCid,
        string metadataCid
    );

    error MissingCensus();

    constructor(IInterfold interfold, address crispProgram) CrispPilotBoard(interfold, crispProgram) {}

    /// @notice Requests the poll's E3. The caller must have approved this contract for the fee (`getE3Quote`) in
    ///         Interfold's fee token. The program validates `numOptions` and the timing of `inputWindow`.
    function createPoll(PollRequest calldata r) external returns (uint256 pollId, uint256 e3Id) {
        if (bytes(r.metadataCid).length == 0) revert MissingMetadata();
        if (r.censusRoot == 0 || bytes(r.censusCid).length == 0) revert MissingCensus();

        IERC20 feeToken;
        uint256 fee;
        (e3Id, feeToken, fee) = _requestRound(
            IInterfold.E3RequestParams({
                committeeSize: r.committeeSize,
                inputWindow: r.inputWindow,
                e3Program: CRISP_PROGRAM,
                paramSet: r.paramSet,
                computeProviderParams: r.computeProviderParams,
                customParams: abi.encode(r.numOptions, r.censusRoot),
                expectedFeeToken: IERC20(address(0)),
                expectedCryptoConfigId: r.expectedCryptoConfigId,
                maxFee: r.maxFee
            })
        );
        pollId = _polls.length;
        _polls.push(
            Poll(
                e3Id, msg.sender, feeToken, uint64(block.timestamp), r.censusRoot, r.censusCid, r.metadataCid
            )
        );
        _trackMoney(pollId, fee);
        emit PollCreated(pollId, e3Id, msg.sender, r.censusRoot, r.censusCid, r.metadataCid);
    }

    function pollCount() external view returns (uint256) {
        return _polls.length;
    }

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
