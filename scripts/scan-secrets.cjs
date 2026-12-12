// Fails if any testnet private key from the local key file appears in the working tree or git history.
// Prints only counts, never the keys.
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const keyFile = path.join(os.homedir(), ".config", "hsk-hackathon", "deployer.env");
if (!fs.existsSync(keyFile)) {
  console.log("no key file; nothing to scan for");
  process.exit(0);
}
// Same line format as scripts/env.ts parseKeyFile (CRLF, spaces, quotes, `export` tolerated).
const keys = fs
  .readFileSync(keyFile, "utf8")
  .split(/\r?\n/)
  .map((l) => l.trim().match(/^(?:export\s+)?[A-Z0-9_]+\s*=\s*(["']?)(0x[0-9a-fA-F]{64})\1$/))
  .filter(Boolean)
  .map((m) => m[2].toLowerCase().slice(2));
if (keys.length === 0) {
  // A key file we cannot parse must not look like a clean scan.
  console.error("key file exists but no keys could be parsed; refusing to report a clean scan");
  process.exit(2);
}

const repo = path.join(__dirname, "..");
const history = execFileSync("git", ["log", "-p", "--all"], { cwd: repo, maxBuffer: 512 * 1024 * 1024, encoding: "utf8" }).toLowerCase();
// Staged changes are not in history yet and may differ from the working tree.
const staged = execFileSync("git", ["diff", "--cached", "--no-color"], { cwd: repo, maxBuffer: 512 * 1024 * 1024, encoding: "utf8" }).toLowerCase();
const tracked = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: repo, encoding: "utf8" })
  .split("\n")
  .filter(Boolean)
  .map((f) => path.join(repo, f))
  .filter((f) => fs.existsSync(f) && fs.statSync(f).isFile() && fs.statSync(f).size < 5 * 1024 * 1024);

let hits = 0;
for (const k of keys) {
  if (history.includes(k)) hits++;
  if (staged.includes(k)) hits++;
  for (const f of tracked) if (fs.readFileSync(f, "latin1").toLowerCase().includes(k)) hits++;
}
console.log(`keys checked: ${keys.length}, files: ${tracked.length}, hits: ${hits}`);
process.exit(hits ? 1 : 0);
