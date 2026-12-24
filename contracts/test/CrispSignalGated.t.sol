// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {CrispPilotBoard} from "../src/CrispPilotBoard.sol";
import {CrispSignalGated} from "../src/CrispSignalGated.sol";
import {IInterfold} from "../src/interfaces/IInterfold.sol";
import {MockFeeToken, MockInterfold} from "./mocks/MockInterfold.sol";

contract CrispSignalGatedTest is Test {
    MockInterfold internal interfold;
    MockFeeToken internal token;
    CrispSignalGated internal board;
    address internal creator = makeAddr("creator");

    function setUp() public {
        interfold = new MockInterfold();
        token = interfold.TOKEN();
        board = new CrispSignalGated(IInterfold(address(interfold)), address(interfold));
        token.mint(creator, 1_000e6);
        vm.prank(creator);
        token.approve(address(board), type(uint256).max);
    }

    function _request() internal view returns (CrispSignalGated.PollRequest memory r) {
        r.gates = new CrispSignalGated.Gate[](2);
        r.gates[0] = CrispSignalGated.Gate(bytes32(uint256(11)), 12, bytes32(uint256(13)), hex"14");
        r.gates[1] = CrispSignalGated.Gate(bytes32(uint256(21)), 22, bytes32(uint256(23)), "bafy");
        r.metadataCid = "bafkreibszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m4";
        r.numOptions = 3;
        r.inputWindow = [block.timestamp + 3600, block.timestamp + 90_000];
        r.paramSet = 4;
        r.maxFee = type(uint256).max;
    }

    function test_createPoll_requestsTheRoundWithItsGates() public {
        vm.prank(creator);
        (uint256 pollId, uint256 e3Id) = board.createPoll(_request());

        CrispSignalGated.Poll memory poll = board.getPoll(pollId);
        assertEq(poll.e3Id, e3Id);
        assertEq(poll.creator, creator);
        assertEq(token.balanceOf(creator), 900e6);
        assertEq(token.allowance(address(board), address(interfold)), 0);
        // `CRISPAztecGatedProgram._initRound` decodes these three.
        (uint256 options, uint256 credits, CrispSignalGated.Gate[] memory gates) =
            abi.decode(interfold.last().customParams, (uint256, uint256, CrispSignalGated.Gate[]));
        assertEq(options, 3);
        assertEq(credits, 1);
        assertEq(abi.encode(gates), abi.encode(_request().gates));
    }

    function test_createPoll_refusesNoMetadataAndAFeeAboveTheCap() public {
        vm.startPrank(creator);
        CrispSignalGated.PollRequest memory r = _request();
        r.metadataCid = "";
        vm.expectRevert(CrispPilotBoard.MissingMetadata.selector);
        board.createPoll(r);
        r = _request();
        r.maxFee = 99e6;
        vm.expectRevert(abi.encodeWithSelector(CrispPilotBoard.FeeAboveMax.selector, 100e6, 99e6));
        board.createPoll(r);
    }

    function test_claimRefund_goesToTheCreatorOfThePoll() public {
        vm.prank(creator);
        (uint256 pollId,) = board.createPoll(_request());
        interfold.setRefund(40e6);
        vm.expectRevert(abi.encodeWithSelector(CrispPilotBoard.NotCreator.selector, address(this)));
        board.claimRefund(pollId);
        vm.prank(creator);
        assertEq(board.claimRefund(pollId), 40e6);
        assertEq(token.balanceOf(creator), 940e6);
        vm.expectRevert(abi.encodeWithSelector(CrispPilotBoard.UnknownPoll.selector, 1));
        board.claimRefund(1);
    }
}
