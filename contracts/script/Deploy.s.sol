// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {CrispSignalAztec} from "../src/CrispSignalAztec.sol";
import {IInterfold} from "../src/interfaces/IInterfold.sol";

/// @notice Deploys the poll board against the Interfold of the connected chain and the `CRISPAztecProgram`
///         named by `CRISP_AZTEC_PROGRAM`. The chain decides the board's kind:
///         - Sepolia (testnet): ZKPassport mock documents allowed (`ALLOW_MOCK_DOCUMENTS` true).
///         - Ethereum mainnet: mock documents refused for ever (`ALLOW_MOCK_DOCUMENTS` false).
///      forge script script/Deploy.s.sol --rpc-url sepolia --broadcast --skip-simulation --private-key $PRIVATE_KEY
contract Deploy is Script {
    /// @dev The running Sepolia deployment (`@interfold/contracts` 0.20.0).
    IInterfold internal constant SEPOLIA_INTERFOLD = IInterfold(0x5611c8aa517FE57D05229Ff94eA37E88b1b8FDDB);
    /// @dev The Ethereum mainnet Interfold.
    IInterfold internal constant MAINNET_INTERFOLD = IInterfold(0x28cF63B459e6218C69EA97ea7D90541cf648c715);

    error UnsupportedChain(uint256 chainId);

    function run() external returns (CrispSignalAztec board) {
        address program = vm.envAddress("CRISP_AZTEC_PROGRAM");
        (IInterfold interfold, bool allowMockDocuments) = _network();

        vm.startBroadcast();
        board = new CrispSignalAztec(interfold, program, allowMockDocuments);
        vm.stopBroadcast();

        console.log("CrispSignalAztec:", address(board));
        console.log("allowMockDocuments:", allowMockDocuments);
    }

    function _network() internal view returns (IInterfold interfold, bool allowMockDocuments) {
        if (block.chainid == 11155111) return (SEPOLIA_INTERFOLD, true);
        if (block.chainid == 1) return (MAINNET_INTERFOLD, false);
        revert UnsupportedChain(block.chainid);
    }
}
