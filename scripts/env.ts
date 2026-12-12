// Loads testnet keys from ~/.config/hsk-hackathon/deployer.env without printing them.
import fs from "fs";
import os from "os";
import path from "path";

export const KEY_FILE = path.join(os.homedir(), ".config", "hsk-hackathon", "deployer.env");

/** Parses `NAME=0x<64 hex>` lines; tolerates CRLF, surrounding spaces, quotes and a leading `export`. */
export function parseKeyFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(["']?)(0x[0-9a-fA-F]{64})\2$/);
    if (m) out[m[1]] = m[3];
  }
  return out;
}

export function loadKeys(): Record<string, string> {
  if (!fs.existsSync(KEY_FILE)) return {};
  return parseKeyFile(fs.readFileSync(KEY_FILE, "utf8"));
}

export function loadDeployerKey(): string | undefined {
  return loadKeys().DEPLOYER_PRIVATE_KEY;
}
