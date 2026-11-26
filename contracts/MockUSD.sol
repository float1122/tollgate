// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice TEST-ONLY stablecoin stand-in (6 decimals, open mint) so the testnet demo
///         does not depend on obtaining HSK-testnet USDC. Worthless; never deploy to mainnet.
contract MockUSD is ERC20 {
    uint256 public constant MAX_MINT = 1_000_000e6;

    constructor() ERC20("Tollgate Test USD", "tUSD") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        require(amount <= MAX_MINT, "mint too large");
        _mint(to, amount);
    }
}
