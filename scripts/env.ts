// Loads testnet keys from ~/.config/hsk-hackathon/deployer.env without printing them.
import fs from "fs";
import os from "os";
import path from "path";

export const KEY_FILE = path.join(os.homedir(), ".config", "hsk-hackathon", "deployer.env");

export function loadKeys(): Record<string, string> {
  if (!fs.existsSync(KEY_FILE)) return {};
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(KEY_FILE, "utf8").split("\n")) {
    const m = line.match(/^([A-Z_]+)=(0x[0-9a-fA-F]{64})$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

export function loadDeployerKey(): string | undefined {
  return loadKeys().DEPLOYER_PRIVATE_KEY;
}
