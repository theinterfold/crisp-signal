// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {CrispSignalMembers} from "../src/CrispSignalMembers.sol";
import {IInterfold} from "../src/interfaces/IInterfold.sol";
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

    function test_createPoll_declaresARequesterCensusWithOneVoteEach() public {
        vm.prank(creator);
        (uint256 pollId, uint256 e3Id) = board.createPoll(_request(7));

        assertEq(board.getPoll(pollId).e3Id, e3Id);
        assertEq(board.getPoll(pollId).creator, creator);
        assertEq(token.balanceOf(creator), 900e6);
        assertEq(token.balanceOf(address(board)), 0);
        assertEq(token.allowance(address(board), address(interfold)), 0);
        // `CRISPProgram._initRound` decodes this tuple.
        (
            address census,
            uint256 floor,
            uint256 options,
            uint256 creditMode,
            uint256 credits,
            uint256 mode,
            uint256 divisor
        ) = abi.decode(
            interfold.last().customParams, (address, uint256, uint256, uint256, uint256, uint256, uint256)
        );
        assertEq(census, address(0));
        assertEq(floor, 0);
        assertEq(options, 3);
        assertEq(creditMode, 0);
        assertEq(credits, 1);
        assertEq(mode, 1);
        assertEq(divisor, 0);
    }

    /// The server reads this some time after the request, so nothing done later may change its answer.
    function test_getCensusCommitment_staysThatOfThePoll() public {
        vm.startPrank(creator);
        (, uint256 e3Id) = board.createPoll(_request(7));
        CrispSignalMembers.PollRequest memory r = _request(8);
        r.censusCid = "other";
        (, uint256 other) = board.createPoll(r);
        vm.stopPrank();

        (uint256 root, string memory cid) = board.getCensusCommitment(e3Id);
        assertEq(root, 7);
        assertEq(cid, CENSUS_CID);
        (root, cid) = board.getCensusCommitment(other);
        assertEq(root, 8);
        assertEq(cid, "other");
        vm.expectRevert(abi.encodeWithSelector(CrispSignalMembers.UnknownE3.selector, other + 1));
        board.getCensusCommitment(other + 1);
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
        vm.expectRevert(abi.encodeWithSelector(CrispSignalMembers.FeeAboveMax.selector, 100e6, 99e6));
        board.createPoll(r);
    }

    function test_claimRefund_goesToTheCreatorOnly() public {
        vm.prank(creator);
        (uint256 pollId,) = board.createPoll(_request(7));
        interfold.setRefund(40e6);
        vm.expectRevert(abi.encodeWithSelector(CrispSignalMembers.NotCreator.selector, address(this)));
        board.claimRefund(pollId);
        vm.prank(creator);
        assertEq(board.claimRefund(pollId), 40e6);
        assertEq(token.balanceOf(creator), 940e6);
        assertEq(token.balanceOf(address(board)), 0);
    }

    function test_constructor_refusesMainnetAndAForeignProgram() public {
        MockInterfold other = new MockInterfold();
        vm.expectRevert(CrispSignalMembers.InvalidConfiguration.selector);
        new CrispSignalMembers(IInterfold(address(interfold)), address(other));
        vm.chainId(1);
        vm.expectRevert(CrispSignalMembers.TestnetOnly.selector);
        new CrispSignalMembers(IInterfold(address(interfold)), address(interfold));
    }
}
