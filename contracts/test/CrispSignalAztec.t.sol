// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {CrispSignalAztec} from "../src/CrispSignalAztec.sol";
import {IInterfold} from "../src/interfaces/IInterfold.sol";
import {MockFeeToken, MockInterfold} from "./mocks/MockInterfold.sol";

contract CrispSignalAztecTest is Test {
    MockInterfold internal interfold;
    MockFeeToken internal token;
    CrispSignalAztec internal board;
    address internal creator = makeAddr("creator");

    function setUp() public {
        interfold = new MockInterfold();
        token = interfold.TOKEN();
        // The mock is both the coordinator and the program; any contract with `interfold()` returning it works.
        board = new CrispSignalAztec(IInterfold(address(interfold)), address(interfold), true);
        token.mint(creator, 1_000e6);
    }

    function _request(uint256 maxFee) internal view returns (CrispSignalAztec.PollRequest memory r) {
        r.metadataCid = "bafkreibszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m4";
        r.numOptions = 3;
        r.inputWindow = [block.timestamp + 3600, block.timestamp + 90_000];
        r.committeeSize = IInterfold.CommitteeSize.Micro;
        r.paramSet = 4;
        r.computeProviderParams = bytes('{"name":"OpenVM"}');
        r.expectedCryptoConfigId = keccak256("config");
        r.minAge = 18;
        r.allowMockDocuments = true;
        r.maxFee = maxFee;
    }

    function test_createPoll_requestsTheAztecProgramAndPaysTheFee() public {
        vm.startPrank(creator);
        token.approve(address(board), type(uint256).max);
        (uint256 pollId, uint256 e3Id) = board.createPoll(_request(type(uint256).max));
        vm.stopPrank();

        assertEq(pollId, 0);
        assertEq(e3Id, 1 << 96);
        CrispSignalAztec.Poll memory poll = board.getPoll(pollId);
        assertEq(poll.e3Id, e3Id);
        assertEq(poll.creator, creator);
        assertEq(poll.metadataCid, "bafkreibszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m4");
        assertEq(address(poll.feeToken), address(token));
        assertEq(poll.createdAt, block.timestamp);

        // The creator paid the quote; nothing stays with the board and no allowance is left behind.
        assertEq(token.balanceOf(creator), 900e6);
        assertEq(token.balanceOf(address(board)), 0);
        assertEq(token.allowance(address(board), address(interfold)), 0);

        IInterfold.E3RequestParams memory sent = interfold.last();
        assertEq(interfold.lastRequester(), address(board));
        assertEq(sent.e3Program, address(interfold));
        assertEq(uint8(sent.committeeSize), uint8(IInterfold.CommitteeSize.Micro));
        assertEq(sent.maxFee, 100e6);
        assertEq(address(sent.expectedFeeToken), address(token));
        assertEq(sent.expectedCryptoConfigId, keccak256("config"));
        assertEq(sent.inputWindow[0], block.timestamp + 3600);
        assertEq(sent.inputWindow[1], block.timestamp + 90_000);

        // `CRISPRemoteProgram._roundConfig` decodes this tuple.
        (
            uint256 numOptions,
            uint256 credits,
            uint256 minAge,
            bool allowMock,
            uint8 mode,
            string[] memory countries,
            uint256 commitment
        ) = abi.decode(sent.customParams, (uint256, uint256, uint256, bool, uint8, string[], uint256));
        assertEq(numOptions, 3);
        assertEq(credits, 1);
        assertEq(minAge, 18);
        assertTrue(allowMock);
        assertEq(mode, 0);
        assertEq(countries.length, 0);
        assertEq(commitment, 0);
    }

    function test_createPoll_passesTheNationalityRuleAndCommitment() public {
        CrispSignalAztec.PollRequest memory r = _request(type(uint256).max);
        r.nationalityMode = 2;
        r.countries = new string[](2);
        r.countries[0] = "DEU";
        r.countries[1] = "FRA";
        r.nationalityCommitment = 12345;
        vm.startPrank(creator);
        token.approve(address(board), type(uint256).max);
        board.createPoll(r);
        vm.stopPrank();

        (,,,, uint8 mode, string[] memory countries, uint256 commitment) = abi.decode(
            interfold.last().customParams, (uint256, uint256, uint256, bool, uint8, string[], uint256)
        );
        assertEq(mode, 2);
        assertEq(countries.length, 2);
        assertEq(countries[0], "DEU");
        assertEq(countries[1], "FRA");
        assertEq(commitment, 12345);
    }

    function test_createPoll_refusesAFeeAboveTheCreatorsCap() public {
        vm.startPrank(creator);
        token.approve(address(board), type(uint256).max);
        CrispSignalAztec.PollRequest memory r = _request(99e6);
        vm.expectRevert(abi.encodeWithSelector(CrispSignalAztec.FeeAboveMax.selector, 100e6, 99e6));
        board.createPoll(r);
        vm.stopPrank();
        assertEq(board.pollCount(), 0);
    }

    function test_createPoll_requiresMetadataAndAnApproval() public {
        vm.startPrank(creator);
        CrispSignalAztec.PollRequest memory r = _request(type(uint256).max);
        vm.expectRevert(); // no allowance
        board.createPoll(r);

        r.metadataCid = "";
        vm.expectRevert(CrispSignalAztec.MissingMetadata.selector);
        board.createPoll(r);
        vm.stopPrank();
    }

    function test_constructor_refusesAProgramOfAnotherInterfold() public {
        IInterfold i = IInterfold(address(interfold));
        // A contract that is no program (no `interfold()`).
        vm.expectRevert();
        new CrispSignalAztec(i, address(token), true);
        vm.expectRevert(CrispSignalAztec.InvalidConfiguration.selector);
        new CrispSignalAztec(i, makeAddr("eoa"), true);
        // A program bound to another Interfold.
        MockInterfold other = new MockInterfold();
        vm.expectRevert(CrispSignalAztec.InvalidConfiguration.selector);
        new CrispSignalAztec(i, address(other), true);
        vm.expectRevert(CrispSignalAztec.InvalidConfiguration.selector);
        new CrispSignalAztec(IInterfold(makeAddr("eoa")), address(interfold), true);
    }

    function test_createPoll_acceptsMockDocumentsOnATestnetBoard() public {
        assertTrue(board.ALLOW_MOCK_DOCUMENTS());
        vm.startPrank(creator);
        token.approve(address(board), type(uint256).max);
        board.createPoll(_request(type(uint256).max)); // allowMockDocuments = true
        vm.stopPrank();
        assertEq(board.pollCount(), 1);
    }

    function test_createPoll_refusesMockDocumentsOnAProductionBoard() public {
        CrispSignalAztec production =
            new CrispSignalAztec(IInterfold(address(interfold)), address(interfold), false);
        assertFalse(production.ALLOW_MOCK_DOCUMENTS());

        vm.startPrank(creator);
        token.approve(address(production), type(uint256).max);
        CrispSignalAztec.PollRequest memory r = _request(type(uint256).max);
        assertTrue(r.allowMockDocuments);
        vm.expectRevert(CrispSignalAztec.MockDocumentsNotAllowed.selector);
        production.createPoll(r);
        assertEq(production.pollCount(), 0);
        assertEq(token.balanceOf(creator), 1_000e6);

        // The same board takes a poll for real documents only.
        r.allowMockDocuments = false;
        production.createPoll(r);
        vm.stopPrank();
        assertEq(production.pollCount(), 1);
        (,,, bool allowMock,,,) = abi.decode(
            interfold.last().customParams, (uint256, uint256, uint256, bool, uint8, string[], uint256)
        );
        assertFalse(allowMock);
    }

    function test_constructor_refusesMockDocumentsOnMainnet() public {
        IInterfold i = IInterfold(address(interfold));
        vm.chainId(1);
        vm.expectRevert(CrispSignalAztec.MockDocumentsOnMainnet.selector);
        new CrispSignalAztec(i, address(interfold), true);
        // A board without mock documents is fine there, and elsewhere either setting is.
        CrispSignalAztec production = new CrispSignalAztec(i, address(interfold), false);
        assertFalse(production.ALLOW_MOCK_DOCUMENTS());
        vm.chainId(11155111);
        assertTrue(new CrispSignalAztec(i, address(interfold), true).ALLOW_MOCK_DOCUMENTS());
    }

    function test_getPolls_pagesNewestFirst() public {
        vm.startPrank(creator);
        token.approve(address(board), type(uint256).max);
        for (uint256 i = 0; i < 3; i++) {
            board.createPoll(_request(type(uint256).max));
        }
        vm.stopPrank();

        (uint256[] memory ids, CrispSignalAztec.Poll[] memory page) = board.getPolls(board.pollCount(), 2);
        assertEq(ids.length, 2);
        assertEq(ids[0], 2);
        assertEq(ids[1], 1);
        assertEq(page[0].e3Id, (1 << 96) + 2);

        (ids, page) = board.getPolls(1, 10);
        assertEq(ids.length, 1);
        assertEq(ids[0], 0);

        (ids,) = board.getPolls(100, 10);
        assertEq(ids.length, 3);

        vm.expectRevert(abi.encodeWithSelector(CrispSignalAztec.UnknownPoll.selector, 3));
        board.getPoll(3);
    }

    function test_claimRefund_forwardsToTheCreatorOnly() public {
        vm.startPrank(creator);
        token.approve(address(board), type(uint256).max);
        (uint256 pollId,) = board.createPoll(_request(type(uint256).max));
        vm.stopPrank();
        interfold.setRefund(40e6);

        vm.prank(makeAddr("other"));
        vm.expectRevert(abi.encodeWithSelector(CrispSignalAztec.NotCreator.selector, makeAddr("other")));
        board.claimRefund(pollId);

        vm.prank(creator);
        uint256 amount = board.claimRefund(pollId);
        assertEq(amount, 40e6);
        assertEq(token.balanceOf(creator), 940e6);
        assertEq(token.balanceOf(address(board)), 0);
    }

    /// The web app verifies a poll's details against its CID and only knows CIDv1 raw sha2-256: any other form is refused at creation,
    /// so no poll exists that the app could not be voted on.
    function test_createPoll_acceptsOnlyACidTheAppCanVerify() public {
        string[8] memory refused = [
            "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG", // CIDv0
            "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi", // CIDv1 dag-pb
            "bafkreibszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m", // one character short
            "bafkreibszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m5", // non-canonical last character
            "bafkreibszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2M4", // upper case
            "bafkreibszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m1", // '1' is not base32
            "bafkreizszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m4", // 8th character 'z': a multihash length other than 0x20
            "bafkreiiszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m4" // 8th character 'i': just past the valid range
        ];
        vm.startPrank(creator);
        token.approve(address(board), type(uint256).max);
        for (uint256 i = 0; i < refused.length; i++) {
            CrispSignalAztec.PollRequest memory r = _request(type(uint256).max);
            r.metadataCid = refused[i];
            vm.expectRevert(CrispSignalAztec.InvalidMetadataCid.selector);
            board.createPoll(r);
        }
        vm.stopPrank();
    }

    /// A real Pinata CID (the Sepolia board's poll #1) and the edges of the valid 8th character are accepted.
    function test_createPoll_acceptsRealPinataCids() public {
        string[3] memory accepted = [
            "bafkreibszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m4", // pinned through Pinata, sha256 of its document checked
            "bafkreiaszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m4", // 8th character 'a'
            "bafkreihszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m4" // 8th character 'h'
        ];
        vm.startPrank(creator);
        token.approve(address(board), type(uint256).max);
        for (uint256 i = 0; i < accepted.length; i++) {
            CrispSignalAztec.PollRequest memory r = _request(type(uint256).max);
            r.metadataCid = accepted[i];
            board.createPoll(r);
            assertEq(board.getPoll(i).metadataCid, accepted[i]);
        }
        vm.stopPrank();
    }
}
