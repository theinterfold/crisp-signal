// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {CrispPilotBoard} from "../src/CrispPilotBoard.sol";
import {CrispSignalMembers} from "../src/CrispSignalMembers.sol";
import {IInterfold} from "../src/interfaces/IInterfold.sol";
import {Interfold, Usd} from "./CrispSignalAztecRecovery.t.sol";
import {MockFeeToken, MockInterfold} from "./mocks/MockInterfold.sol";

contract CrispSignalMembersTest is Test {
    MockInterfold internal interfold;
    MockFeeToken internal token;
    CrispSignalMembers internal board;
    address internal creator = makeAddr("creator");

    function setUp() public {
        interfold = new MockInterfold();
        token = interfold.TOKEN();
        board = new CrispSignalMembers(IInterfold(address(interfold)), address(interfold));
        token.mint(creator, 1_000e6);
        vm.prank(creator);
        token.approve(address(board), type(uint256).max);
    }

    string internal constant CENSUS_CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";

    function _request(uint256 root) internal view returns (CrispSignalMembers.PollRequest memory r) {
        r.censusRoot = root;
        r.censusCid = CENSUS_CID;
        r.metadataCid = "bafkreibszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m4";
        r.numOptions = 3;
        r.inputWindow = [block.timestamp + 3600, block.timestamp + 90_000];
        r.paramSet = 4;
        r.maxFee = type(uint256).max;
    }

    function test_createPoll_requestsTheRoundWithTheRootOfTheList() public {
        vm.prank(creator);
        (uint256 pollId, uint256 e3Id) = board.createPoll(_request(7));

        CrispSignalMembers.Poll memory poll = board.getPoll(pollId);
        assertEq(poll.e3Id, e3Id);
        assertEq(poll.creator, creator);
        assertEq(poll.censusRoot, 7);
        assertEq(poll.censusCid, CENSUS_CID);
        assertEq(token.balanceOf(creator), 900e6);
        assertEq(token.balanceOf(address(board)), 0);
        assertEq(token.allowance(address(board), address(interfold)), 0);
        // `CRISPAztecListProgram._initRound` decodes this pair.
        (uint256 options, uint256 root) = abi.decode(interfold.last().customParams, (uint256, uint256));
        assertEq(options, 3);
        assertEq(root, 7);
    }

    function test_createPoll_refusesAMissingCensusAndAFeeAboveTheCap() public {
        vm.startPrank(creator);
        vm.expectRevert(CrispSignalMembers.MissingCensus.selector);
        board.createPoll(_request(0));
        CrispSignalMembers.PollRequest memory r = _request(7);
        r.censusCid = "";
        vm.expectRevert(CrispSignalMembers.MissingCensus.selector);
        board.createPoll(r);
        r = _request(7);
        r.maxFee = 99e6;
        vm.expectRevert(abi.encodeWithSelector(CrispPilotBoard.FeeAboveMax.selector, 100e6, 99e6));
        board.createPoll(r);
    }

    function test_claimRefund_goesToTheCreatorOnly() public {
        vm.prank(creator);
        (uint256 pollId,) = board.createPoll(_request(7));
        interfold.setRefund(40e6);
        vm.expectRevert(abi.encodeWithSelector(CrispPilotBoard.NotCreator.selector, address(this)));
        board.claimRefund(pollId);
        vm.prank(creator);
        assertEq(board.claimRefund(pollId), 40e6);
        assertEq(token.balanceOf(creator), 940e6);
        assertEq(token.balanceOf(address(board)), 0);
    }

    /// Interfold pays the requester directly when a round completes with no active committee node.
    function test_recoverDirectPayment_returnsItToTheCreatorOnce() public {
        Interfold paying = new Interfold();
        Usd usd = paying.TOKEN();
        CrispSignalMembers payingBoard = new CrispSignalMembers(IInterfold(address(paying)), address(paying));
        usd.mint(creator, 100e18);
        vm.startPrank(creator);
        usd.approve(address(payingBoard), type(uint256).max);
        (uint256 pollId, uint256 e3Id) = payingBoard.createPoll(_request(7));

        vm.expectRevert(abi.encodeWithSelector(CrispPilotBoard.PollNotComplete.selector, pollId));
        payingBoard.recoverDirectPayment(pollId);
        paying.completeNormally(e3Id);
        vm.expectRevert(abi.encodeWithSelector(CrispPilotBoard.CommitteeNotEmpty.selector, pollId));
        payingBoard.recoverDirectPayment(pollId);
        vm.stopPrank();

        paying.completeWithNoActiveNode(e3Id);
        vm.expectRevert(abi.encodeWithSelector(CrispPilotBoard.NotCreator.selector, address(this)));
        payingBoard.recoverDirectPayment(pollId);

        vm.startPrank(creator);
        assertEq(payingBoard.recoverDirectPayment(pollId), 95e18);
        assertEq(usd.balanceOf(creator), 95e18);
        assertEq(usd.balanceOf(address(payingBoard)), 0);
        vm.expectRevert(abi.encodeWithSelector(CrispPilotBoard.NothingToRecover.selector, pollId));
        payingBoard.recoverDirectPayment(pollId);
        vm.stopPrank();
    }

    function test_constructor_refusesMainnetAndAForeignProgram() public {
        MockInterfold other = new MockInterfold();
        vm.expectRevert(CrispPilotBoard.InvalidConfiguration.selector);
        new CrispSignalMembers(IInterfold(address(interfold)), address(other));
        vm.chainId(1);
        vm.expectRevert(CrispPilotBoard.TestnetOnly.selector);
        new CrispSignalMembers(IInterfold(address(interfold)), address(interfold));
    }
}
