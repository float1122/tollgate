import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import { loadDeployerKey } from "./scripts/env";

const deployerKey = loadDeployerKey();

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.24",
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun" },
  },
  networks: {
    hskTestnet: {
      url: process.env.HSK_TESTNET_RPC ?? "https://testnet.hsk.xyz",
      chainId: 133,
      accounts: deployerKey ? [deployerKey] : [],
    },
  },
  etherscan: {
    apiKey: { hskTestnet: "empty" },
    customChains: [
      {
        network: "hskTestnet",
        chainId: 133,
        urls: {
          apiURL: "https://testnet-explorer.hskchain.net/api",
          browserURL: "https://testnet-explorer.hskchain.net",
        },
      },
    ],
  },
  sourcify: { enabled: false },
};

export default config;
