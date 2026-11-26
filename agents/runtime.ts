// Resolves chain, contracts and wallets for the demo hub.
//   TOLLGATE_NETWORK=hskTestnet (default) -> deployments/hskTestnet.json + the local key file (scripts/env.ts)
//   TOLLGATE_NETWORK=localhost            -> deployments/localhost.json + Hardhat's public test mnemonic
import fs from "fs";
import path from "path";
import { HDNodeWallet, JsonRpcProvider, NonceManager, Wallet } from "ethers";
import { loadKeys } from "../scripts/env";

export interface Deployment {
  network: string;
  chainId: number;
  rpc: string;
  explorer: string | null;
  contracts: { TollEscrow: string; MockUSD: string; USDC?: string };
  roles: { principal: string; relayer: string; buyerAgent: string; sellers: Record<string, string> };
  policy?: { maxPerCall: string; dailyLimit: string };
}

export interface Runtime {
  deployment: Deployment;
  provider: JsonRpcProvider;
  relayer: NonceManager;
  agent: Wallet | HDNodeWallet;
  /** payee wallets that commit delivery proofs (need a little gas) */
  sellerSigners: Record<"summarize" | "romanize", NonceManager>;
}

// Hardhat's well-known development mnemonic (public, local chain only).
const HARDHAT_MNEMONIC = "test test test test test test test test test test test junk";

export function loadRuntime(network = process.env.TOLLGATE_NETWORK ?? "hskTestnet"): Runtime {
  const file = path.join(__dirname, "..", "deployments", `${network}.json`);
  if (!fs.existsSync(file)) throw new Error(`No deployment for ${network}. Run the deploy script first (see README).`);
  const deployment = JSON.parse(fs.readFileSync(file, "utf8")) as Deployment;
  const provider = new JsonRpcProvider(deployment.rpc, deployment.chainId, { staticNetwork: true });

  let relayerKey: string;
  let agentKey: string;
  let sellerKeys: [string, string];
  if (deployment.chainId === 31337) {
    const dev = (i: number) => HDNodeWallet.fromPhrase(HARDHAT_MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).privateKey;
    relayerKey = dev(0);
    agentKey = dev(1);
    sellerKeys = [dev(2), dev(3)];
  } else {
    const keys = loadKeys();
    if (!keys.DEPLOYER_PRIVATE_KEY || !keys.BUYER_AGENT_PRIVATE_KEY) {
      throw new Error("Missing testnet keys (run node scripts/new-wallets.cjs)");
    }
    relayerKey = keys.DEPLOYER_PRIVATE_KEY;
    agentKey = keys.BUYER_AGENT_PRIVATE_KEY;
    sellerKeys = [keys.SELLER_SUMMARIZE_PRIVATE_KEY, keys.SELLER_ROMANIZE_PRIVATE_KEY];
  }
  const relayerWallet = new Wallet(relayerKey, provider);
  const agent = new Wallet(agentKey); // offline signer: the agent key never sends transactions
  if (agent.address !== deployment.roles.buyerAgent) throw new Error("buyer agent key does not match deployment");
  const sellerSigners = {
    summarize: new NonceManager(new Wallet(sellerKeys[0], provider)),
    romanize: new NonceManager(new Wallet(sellerKeys[1], provider)),
  };
  return { deployment, provider, relayer: new NonceManager(relayerWallet), agent, sellerSigners };
}
