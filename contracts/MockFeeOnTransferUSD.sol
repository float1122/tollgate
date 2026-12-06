// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {MockUSD} from "./MockUSD.sol";

contract MockFeeOnTransferUSD is MockUSD {
    function _update(address from, address to, uint256 amount) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = amount / 100;
            super._update(from, address(0), fee);
            amount -= fee;
        }
        super._update(from, to, amount);
    }
}
