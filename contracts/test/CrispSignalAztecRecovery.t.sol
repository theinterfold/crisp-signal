// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {CrispSignalAztec} from "../src/CrispSignalAztec.sol";
import {IInterfold} from "../src/interfaces/IInterfold.sol";

contract Usd is ERC20 {
    constructor() ERC20("USD", "USD") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev Mirrors `E3RefundManager.claimRequesterRefund`: only the E3's requester, only for an E3 whose refund this manager
///      calculated, paid to msg.sender.
contract RefundManager {
    error RefundNotCalculated(uint256 e3Id);
    error NotRequester(uint256 e3Id, address caller);

    Usd internal immutable TOKEN;
    mapping(uint256 => uint256) public requesterAmount;
    mapping(uint256 => address) public requester;

    constructor(Usd token) {
        TOKEN = token;
    }

    function fund(uint256 e3Id, address requester_, uint256 amount) external {
        requesterAmount[e3Id] = amount;
        requester[e3Id] = requester_;
    }

    function claimRequesterRefund(uint256 e3Id) external returns (uint256 amount) {
        amount = requesterAmount[e3Id];
        if (amount == 0) revert RefundNotCalculated(e3Id);
        if (msg.sender != requester[e3Id]) revert NotRequester(e3Id, msg.sender);
        requesterAmount[e3Id] = 0;
        TOKEN.transfer(msg.sender, amount);
    }
}

/// @dev `getActiveCommitteeNodes` of the ciphernode registry: the committee members that are not expelled.
contract Registry {
    mapping(uint256 => uint256) public activeCount;

    function setActive(uint256 e3Id, uint256 count) external {
        activeCount[e3Id] = count;
    }

    function getActiveCommitteeNodes(uint256 e3Id) external view returns (address[] memory nodes, uint256[] memory scores) {
        nodes = new address[](activeCount[e3Id]);
        scores = new uint256[](activeCount[e3Id]);
    }
}

/// @dev Mirrors the Interfold behaviours these tests need: `request` snapshots the refund manager per E3, `e3RefundManager()` is
///      the current one (replaceable by the owner), a failed E3's escrow goes to the manager snapshotted for it, and a round that
///      completes with no active committee node pays the requester directly (`InterfoldPricing.distributeRewards`).
contract Interfold {
    Usd public immutable TOKEN;
    Registry public REGISTRY = new Registry();
    address public e3RefundManager;
    uint256 public nextE3Id = 1;
    uint256 public constant FEE = 100e18;
    mapping(uint256 => address) public refundManagerOf;
    mapping(uint256 => address) public requesterOf;
    mapping(uint256 => uint8) public stageOf;
    /// @dev `getPricingConfig()` returns 16 static words; the last is the flat randomness fee, which the treasury keeps.
    uint256 public randomnessFlatFee = 5e18;
    bool public pricingConfigReverts;

    function setPricing(uint256 flat, bool reverts) external {
        randomnessFlatFee = flat;
        pricingConfigReverts = reverts;
    }

    function getPricingConfig() external view returns (uint256[16] memory config) {
        require(!pricingConfigReverts, "no pricing config");
        config[15] = randomnessFlatFee;
    }

    constructor() {
        TOKEN = new Usd();
        e3RefundManager = address(new RefundManager(TOKEN));
    }

    function interfold() external view returns (address) {
        return address(this);
    }

    function feeToken() external view returns (IERC20) {
        return TOKEN;
    }

    function getE3Quote(IInterfold.E3RequestParams calldata) external pure returns (uint256) {
        return FEE;
    }

    /// @dev The DAO replaces the Interfold's registry: E3s formed before keep their committees in the old one.
    function replaceRegistry() external {
        REGISTRY = new Registry();
    }

    function ciphernodeRegistry() external view returns (address) {
        return address(REGISTRY);
    }

    function getE3Stage(uint256 e3Id) external view returns (uint8) {
        return stageOf[e3Id];
    }

    function request(IInterfold.E3RequestParams calldata) external returns (uint256 e3Id, IInterfold.E3 memory e3) {
        TOKEN.transferFrom(msg.sender, address(this), FEE);
        e3Id = nextE3Id++;
        refundManagerOf[e3Id] = e3RefundManager;
        requesterOf[e3Id] = msg.sender;
        stageOf[e3Id] = 1;
        REGISTRY.setActive(e3Id, 19);
        e3.requester = msg.sender;
    }

    function setE3RefundManager() external {
        e3RefundManager = address(new RefundManager(TOKEN));
    }

    function processE3Failure(uint256 e3Id) external {
        stageOf[e3Id] = 6;
        TOKEN.transfer(refundManagerOf[e3Id], FEE);
        RefundManager(refundManagerOf[e3Id]).fund(e3Id, requesterOf[e3Id], FEE);
    }

    function completeWithNoActiveNode(uint256 e3Id) external {
        stageOf[e3Id] = 5;
        REGISTRY.setActive(e3Id, 0);
        TOKEN.transfer(requesterOf[e3Id], FEE - randomnessFlatFee);
    }

    function completeNormally(uint256 e3Id) external {
        stageOf[e3Id] = 5;
    }
}

contract CrispSignalAztecRecoveryTest is Test {
    Interfold internal interfold;
    Usd internal token;
    CrispSignalAztec internal board;
    address internal creator = makeAddr("creator");
    address internal other = makeAddr("other");

    function setUp() public {
        interfold = new Interfold();
        token = interfold.TOKEN();
        board = new CrispSignalAztec(IInterfold(address(interfold)), address(interfold), false);
        token.mint(creator, 100e18);
        token.mint(other, 100e18);
    }

    function _create(address who) internal returns (uint256 pollId, uint256 e3Id) {
        CrispSignalAztec.PollRequest memory r;
        r.metadataCid = "bafkreibszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m4";
        r.numOptions = 2;
        r.maxFee = type(uint256).max;
        vm.startPrank(who);
        token.approve(address(board), type(uint256).max);
        (pollId, e3Id) = board.createPoll(r);
        vm.stopPrank();
    }

    /// A failed poll's refund sits in the manager snapshotted for its E3. The board claims from that one, so replacing the
    /// Interfold's global refund manager does not strand it.
    function test_claimRefund_usesTheManagerOfThePollNotTheCurrentOne() public {
        (uint256 pollId, uint256 e3Id) = _create(creator);
        address oldManager = interfold.e3RefundManager();
        assertEq(board.refundManagerOf(pollId), oldManager);
        assertEq(board.feePaid(pollId), 100e18);

        interfold.setE3RefundManager();
        interfold.processE3Failure(e3Id);
        assertEq(token.balanceOf(oldManager), 100e18);

        vm.prank(other);
        vm.expectRevert(abi.encodeWithSelector(CrispSignalAztec.NotCreator.selector, other));
        board.claimRefund(pollId);

        vm.prank(creator);
        assertEq(board.claimRefund(pollId), 100e18);
        assertEq(token.balanceOf(creator), 100e18);
        assertEq(token.balanceOf(address(board)), 0);
        assertEq(board.returned(pollId), 100e18);
    }

    /// Interfold pays the requester directly when a round completes with no active committee node: the creator recovers exactly that.
    function test_recoverDirectPayment_returnsWhatInterfoldPaidTheBoard() public {
        (uint256 pollId, uint256 e3Id) = _create(creator);
        assertEq(board.directPaymentCap(pollId), 95e18, "the fee less the 5 the treasury keeps");
        interfold.completeWithNoActiveNode(e3Id);
        assertEq(token.balanceOf(address(board)), 95e18);

        vm.prank(other);
        vm.expectRevert(abi.encodeWithSelector(CrispSignalAztec.NotCreator.selector, other));
        board.recoverDirectPayment(pollId);

        vm.prank(creator);
        assertEq(board.recoverDirectPayment(pollId), 95e18);
        assertEq(token.balanceOf(creator), 95e18);
        assertEq(token.balanceOf(address(board)), 0);

        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(CrispSignalAztec.NothingToRecover.selector, pollId));
        board.recoverDirectPayment(pollId);
    }

    /// Only a completed poll can have had a direct payment: a poll that is still running or has failed cannot reach the balance.
    function test_recoverDirectPayment_needsACompletePoll() public {
        (uint256 pollId, uint256 e3Id) = _create(creator);
        (, uint256 otherE3) = _create(other);
        interfold.completeWithNoActiveNode(otherE3);

        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(CrispSignalAztec.PollNotComplete.selector, pollId));
        board.recoverDirectPayment(pollId);

        interfold.processE3Failure(e3Id);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(CrispSignalAztec.PollNotComplete.selector, pollId));
        board.recoverDirectPayment(pollId);
    }

    /// A poll whose committee was paid never paid the requester: another creator's stray cannot be taken through it.
    function test_recoverDirectPayment_refusesAPollWhoseCommitteeWasPaid() public {
        (uint256 pollId, uint256 e3Id) = _create(creator);
        (, uint256 strayE3) = _create(other);
        interfold.completeWithNoActiveNode(strayE3);
        interfold.completeNormally(e3Id);
        assertEq(token.balanceOf(address(board)), 95e18, "another creator's stray sits in the board");

        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(CrispSignalAztec.CommitteeNotEmpty.selector, pollId));
        board.recoverDirectPayment(pollId);
    }

    /// Two polls that both qualify: each recovers what Interfold paid for it, so neither is short whoever calls first.
    function test_recoverDirectPayment_twoQualifyingPollsAreBothMadeWhole() public {
        (uint256 first, uint256 firstE3) = _create(creator);
        (uint256 second, uint256 secondE3) = _create(other);
        interfold.completeWithNoActiveNode(firstE3);
        interfold.completeWithNoActiveNode(secondE3);
        assertEq(token.balanceOf(address(board)), 190e18);

        vm.prank(other);
        assertEq(board.recoverDirectPayment(second), 95e18);
        vm.prank(creator);
        assertEq(board.recoverDirectPayment(first), 95e18);
        assertEq(token.balanceOf(address(board)), 0);
    }

    /// The recovery is bounded by the poll's own cap, whatever else sits in the board.
    function test_recoverDirectPayment_isBoundedByThePollsCap() public {
        (uint256 pollId, uint256 e3Id) = _create(creator);
        interfold.completeWithNoActiveNode(e3Id);
        token.mint(address(board), 500e18);

        vm.prank(creator);
        assertEq(board.recoverDirectPayment(pollId), 95e18, "at most what Interfold pays the requester");
        assertEq(token.balanceOf(address(board)), 500e18, "the rest stays");
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(CrispSignalAztec.NothingToRecover.selector, pollId));
        board.recoverDirectPayment(pollId);
    }

    /// What a refund already returned counts against the same bound.
    function test_recoverDirectPayment_countsWhatWasRefunded() public {
        (uint256 pollId, uint256 e3Id) = _create(creator);
        interfold.processE3Failure(e3Id);
        vm.prank(creator);
        assertEq(board.claimRefund(pollId), 100e18);
        assertEq(board.returned(pollId), board.feePaid(pollId));
        // A failed poll is not complete, so nothing can be recovered for it.
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(CrispSignalAztec.PollNotComplete.selector, pollId));
        board.recoverDirectPayment(pollId);
    }

    function test_recoverDirectPayment_neverExceedsTheBoardsBalance() public {
        (uint256 pollId, uint256 e3Id) = _create(creator);
        interfold.completeWithNoActiveNode(e3Id);
        // Whatever the board holds is all it can return: 30 of the 95.
        vm.prank(address(board));
        token.transfer(address(0xdead), 65e18);

        vm.prank(creator);
        assertEq(board.recoverDirectPayment(pollId), 30e18);
        assertEq(board.returned(pollId), 30e18);
    }

    /// A pricing config the board cannot read (another shape, or a revert) never blocks a poll: the cap is then the whole fee.
    function test_createPoll_withoutAReadablePricingConfigCapsAtTheFee() public {
        interfold.setPricing(5e18, true);
        (uint256 pollId,) = _create(creator);
        assertEq(board.directPaymentCap(pollId), 100e18);
    }

    function test_directPaymentCap_followsTheFlatFeeOfTheRequest() public {
        interfold.setPricing(0, false);
        (uint256 free,) = _create(creator);
        assertEq(board.directPaymentCap(free), 100e18);
        interfold.setPricing(150e18, false);
        (uint256 dearer,) = _create(other);
        assertEq(board.directPaymentCap(dearer), 0, "a flat fee above the fee leaves nothing");
    }

    /// The committee is read from the registry stored with the poll: a registry the Interfold replaced later (empty for this E3) must
    /// not make a normally paid poll qualify, nor hide the committee of one that did not.
    function test_recoverDirectPayment_readsTheRegistryOfThePoll() public {
        (uint256 pollId, uint256 e3Id) = _create(creator);
        (, uint256 strayE3) = _create(other);
        address registry = address(interfold.REGISTRY());
        assertEq(board.registryOf(pollId), registry);
        interfold.completeWithNoActiveNode(strayE3);
        interfold.completeNormally(e3Id);
        // The replacement registry knows no committee at all: asked, it would report no active node for the paid poll.
        interfold.replaceRegistry();
        assertTrue(address(interfold.REGISTRY()) != registry);

        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(CrispSignalAztec.CommitteeNotEmpty.selector, pollId));
        board.recoverDirectPayment(pollId);

        // And the qualifying poll still qualifies, from the registry it was created under.
        vm.prank(other);
        assertEq(board.recoverDirectPayment(1), 95e18);
    }
}
