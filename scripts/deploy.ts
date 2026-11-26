// Deploys MockUSD (test-only) + TollEscrow to HSK Chain testnet and bootstraps the demo:
// mints tUSD to the principal (deployer), approves the escrow, and sets the buyer agent's policy.
import fs from "fs";
import path from "path";
import { ethers, network } from "hardhat";
import { Wallet } from "ethers";
import { loadKeys } from "./env";

const EXPLORER = "https://testnet-explorer.hskchain.net";
const HSK_TESTNET_USDC = "0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6";
const USD = (n: number) => ethers.parseUnits(n.toString(), 6);

async function main() {
  if (network.config.chainId !== 133) throw new Error("This script only targets HSK Chain testnet (133)");
  const keys = loadKeys();
  const [deployer] = await ethers.getSigners();
  const buyerAgent = new Wallet(keys.BUYER_AGENT_PRIVATE_KEY).address;
  const sellers = {
    summarize: new Wallet(keys.SELLER_SUMMARIZE_PRIVATE_KEY).address,
    romanize: new Wallet(keys.SELLER_ROMANIZE_PRIVATE_KEY).address,
  };
  const txs: Record<string, string> = {};

  const token = await ethers.deployContract("MockUSD");
  await token.waitForDeployment();
  txs.deployMockUSD = token.deploymentTransaction()!.hash;
  const escrow = await ethers.deployContract("TollEscrow");
  await escrow.waitForDeployment();
  txs.deployTollEscrow = escrow.deploymentTransaction()!.hash;
  const escrowAddr = await escrow.getAddress();
  const tokenAddr = await token.getAddress();

  const step = async (name: string, p: Promise<{ hash: string; wait: () => Promise<unknown> }>) => {
    const tx = await p;
    await tx.wait();
    txs[name] = tx.hash;
    console.log(`${name}: ${EXPLORER}/tx/${tx.hash}`);
  };
  await step("mintPrincipal", token.mint(deployer.address, USD(1000)));
  await step("approveEscrow", token.approve(escrowAddr, ethers.MaxUint256));
  // buyer agent may spend at most 0.50 tUSD per call and 5 tUSD per day of the principal's funds
  await step("setPolicyTUSD", escrow.setPolicy(buyerAgent, tokenAddr, USD(0.5), USD(5)));
  // same policy pre-registered for the official HSK-testnet USDC, for when test USDC is obtainable
  await step("setPolicyUSDC", escrow.setPolicy(buyerAgent, HSK_TESTNET_USDC, USD(0.5), USD(5)));

  const out = {
    network: "hskTestnet",
    chainId: 133,
    rpc: "https://testnet.hsk.xyz",
    explorer: EXPLORER,
    contracts: { TollEscrow: escrowAddr, MockUSD: tokenAddr, USDC: HSK_TESTNET_USDC },
    roles: { principal: deployer.address, relayer: deployer.address, buyerAgent, sellers },
    policy: { maxPerCall: "0.5", dailyLimit: "5" },
    txs,
    deployedAt: new Date().toISOString(),
  };
  const file = path.join(__dirname, "..", "deployments", "hskTestnet.json");
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  console.log(`TollEscrow: ${EXPLORER}/address/${escrowAddr}`);
  console.log(`MockUSD:    ${EXPLORER}/address/${tokenAddr}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
