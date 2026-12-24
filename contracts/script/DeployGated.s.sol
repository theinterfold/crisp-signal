// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {CrispSignalGated} from "../src/CrispSignalGated.sol";
import {IInterfold} from "../src/interfaces/IInterfold.sol";

/// @notice Deploys the board of polls with gates on Sepolia, for the `CRISPAztecGatedProgram` its polls run on.
///      CRISP_AZTEC_GATED_PROGRAM=0x<program> forge script script/DeployGated.s.sol --rpc-url sepolia --broadcast --private-key $PRIVATE_KEY
contract DeployGated is Script {
    IInterfold internal constant INTERFOLD = IInterfold(0x5611c8aa517FE57D05229Ff94eA37E88b1b8FDDB);

    error UnsupportedChain(uint256 chainId);

    function run() external returns (CrispSignalGated board) {
        if (block.chainid != 11155111) revert UnsupportedChain(block.chainid);
        vm.startBroadcast();
        board = new CrispSignalGated(INTERFOLD, vm.envAddress("CRISP_AZTEC_GATED_PROGRAM"));
        vm.stopBroadcast();
        console.log("CrispSignalGated:", address(board));
    }
}
