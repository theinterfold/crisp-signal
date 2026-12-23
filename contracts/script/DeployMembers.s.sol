// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {CrispSignalMembers} from "../src/CrispSignalMembers.sol";
import {IInterfold} from "../src/interfaces/IInterfold.sol";

/// @notice Deploys the voter-list board on Sepolia.
///      forge script script/DeployMembers.s.sol --rpc-url sepolia --broadcast --private-key $PRIVATE_KEY
contract DeployMembers is Script {
    IInterfold internal constant INTERFOLD = IInterfold(0x5611c8aa517FE57D05229Ff94eA37E88b1b8FDDB);
    /// @dev `CRISPProgram`, whose owner is the CRISP server that posts the census root.
    address internal constant CRISP_PROGRAM = 0x1b3a9c730b3D46Db0f9A57938F84cE3B58E49De4;

    error UnsupportedChain(uint256 chainId);

    function run() external returns (CrispSignalMembers board) {
        if (block.chainid != 11155111) revert UnsupportedChain(block.chainid);
        vm.startBroadcast();
        board = new CrispSignalMembers(INTERFOLD, CRISP_PROGRAM);
        vm.stopBroadcast();
        console.log("CrispSignalMembers:", address(board));
    }
}
