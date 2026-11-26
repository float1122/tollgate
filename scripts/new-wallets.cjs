// Generates fresh HSK testnet wallets into ~/.config/hsk-hackathon/deployer.env (mode 600).
// Prints addresses only. Refuses to overwrite an existing file.
const { Wallet } = require("ethers");
const fs = require("fs");
const os = require("os");
const path = require("path");

const dir = path.join(os.homedir(), ".config", "hsk-hackathon");
const file = path.join(dir, "deployer.env");
const roles = ["DEPLOYER", "BUYER_AGENT", "SELLER_SUMMARIZE", "SELLER_ROMANIZE"];

if (fs.existsSync(file)) {
  console.error("deployer.env already exists; not overwriting");
  process.exit(1);
}
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const lines = ["# HSK Chain testnet only. Never commit or print."];
const addresses = {};
for (const role of roles) {
  const w = Wallet.createRandom();
  lines.push(`${role}_PRIVATE_KEY=${w.privateKey}`);
  addresses[role] = w.address;
}
fs.writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
fs.chmodSync(file, 0o600);
console.log(JSON.stringify(addresses, null, 2));
