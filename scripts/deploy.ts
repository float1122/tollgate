// Deploys MockUSD (test-only) + TollEscrow and bootstraps the demo:
// mints tUSD to the principal (deployer), approves the escrow, and sets the buyer agent's policy.
// Networks: hskTestnet (chain 133, keys from the local key file) or localhost (Hardhat node).
import fs from "fs";
import path from "path";
import { ethers, network } from "hardhat";
import { Wallet } from "ethers";
import { loadKeys } from "./env";

const IS_LOCAL = network.config.chainId === 31337;
const EXPLORER = IS_LOCAL ? null : "https://testnet-explorer.hskchain.net";
const HSK_TESTNET_USDC = "0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6";
const USD = (n: number) => ethers.parseUnits(n.toString(), 6);
const DISPUTE_WINDOW_S = 600; // buyer has 10 minutes after a delivery proof to dispute
const SELLER_GAS = ethers.parseEther("0.004"); // testnet HSK so payees can commit delivery proofs
const link = (kind: "tx" | "address", v: string) => (EXPLORER ? `${EXPLORER}/${kind}/${v}` : v);

async function roleAddresses() {
  const signers = await ethers.getSigners();
  if (IS_LOCAL) {
    return {
      deployer: signers[0],
      buyerAgent: signers[1].address,
      sellers: { summarize: signers[2].address, romanize: signers[3].address },
    };
  }
  const keys = loadKeys();
  return {
    deployer: signers[0],
    buyerAgent: new Wallet(keys.BUYER_AGENT_PRIVATE_KEY).address,
    sellers: {
      summarize: new Wallet(keys.SELLER_SUMMARIZE_PRIVATE_KEY).address,
      romanize: new Wallet(keys.SELLER_ROMANIZE_PRIVATE_KEY).address,
    },
  };
}

async function main() {
  if (network.config.chainId !== 133 && !IS_LOCAL) throw new Error("Only HSK Chain testnet (133) or localhost");
  const { deployer, buyerAgent, sellers } = await roleAddresses();
  const txs: Record<string, string> = {};

  const token = await ethers.deployContract("MockUSD");
  await token.waitForDeployment();
  txs.deployMockUSD = token.deploymentTransaction()!.hash;
  // arbiter = deployer for the hackathon demo (see README: replace with a multisig / HSP dispute desk)
  const escrow = await ethers.deployContract("TollEscrow", [deployer.address, DISPUTE_WINDOW_S]);
  await escrow.waitForDeployment();
  txs.deployTollEscrow = escrow.deploymentTransaction()!.hash;
  const escrowAddr = await escrow.getAddress();
  const tokenAddr = await token.getAddress();

  const step = async (name: string, p: Promise<{ hash: string; wait: () => Promise<unknown> }>) => {
    const tx = await p;
    await tx.wait();
    txs[name] = tx.hash;
    console.log(`${name}: ${link("tx", tx.hash)}`);
  };
  await step("mintPrincipal", token.mint(deployer.address, USD(1000)));
  await step("approveEscrow", token.approve(escrowAddr, ethers.MaxUint256));
  // buyer agent may spend at most 0.50 tUSD per call and 5 tUSD per day of the principal's funds
  await step("setPolicyTUSD", escrow.setPolicy(buyerAgent, tokenAddr, USD(0.5), USD(5)));
  if (!IS_LOCAL) {
    for (const [name, addr] of Object.entries(sellers)) {
      if ((await ethers.provider.getBalance(addr)) < SELLER_GAS / 2n) {
        await step(`gas_${name}`, deployer.sendTransaction({ to: addr, value: SELLER_GAS }));
      }
    }
    // same policy pre-registered for the official HSK-testnet USDC, for when test USDC is obtainable
    await step("setPolicyUSDC", escrow.setPolicy(buyerAgent, HSK_TESTNET_USDC, USD(0.5), USD(5)));
  }

  const out = {
    network: network.name,
    chainId: network.config.chainId,
    rpc: IS_LOCAL ? "http://127.0.0.1:8545" : "https://testnet.hsk.xyz",
    explorer: EXPLORER,
    contracts: { TollEscrow: escrowAddr, MockUSD: tokenAddr, ...(IS_LOCAL ? {} : { USDC: HSK_TESTNET_USDC }) },
    roles: { principal: deployer.address, relayer: deployer.address, buyerAgent, sellers },
    policy: { maxPerCall: "0.5", dailyLimit: "5" },
    arbiter: deployer.address,
    disputeWindowSeconds: DISPUTE_WINDOW_S,
    txs,
    deployedAt: new Date().toISOString(),
  };
  const file = path.join(__dirname, "..", "deployments", `${network.name}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  console.log(`TollEscrow: ${link("address", escrowAddr)}`);
  console.log(`MockUSD:    ${link("address", tokenAddr)}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
