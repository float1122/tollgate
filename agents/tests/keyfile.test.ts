// Audit 1212: key-file parsing must tolerate CRLF, quotes and `export`, and scan-secrets must not
// report "clean" when it could not read any key or when a key is only staged in the git index.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { parseKeyFile } from "../../scripts/env";

// Throwaway test values (not real keys), built at runtime so no key-shaped literal sits in the repo.
const FAKE = "0x" + "ab".repeat(32);
const FAKE2 = "0x" + "cd".repeat(32);

test("parseKeyFile reads CRLF, quoted, spaced and `export` lines", () => {
  const text = `DEPLOYER_PRIVATE_KEY=${FAKE}\r\nexport BUYER_AGENT_PRIVATE_KEY="${FAKE2}"\r\n  RELAYER_PRIVATE_KEY = '${FAKE}'  \r\n# comment\r\n`;
  assert.deepEqual(parseKeyFile(text), {
    DEPLOYER_PRIVATE_KEY: FAKE,
    BUYER_AGENT_PRIVATE_KEY: FAKE2,
    RELAYER_PRIVATE_KEY: FAKE,
  });
});

function sandbox(keyFileText: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scan-"));
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(home, ".config", "hsk-hackathon"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config", "hsk-hackathon", "deployer.env"), keyFileText);
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "..", "..", "scripts", "scan-secrets.cjs"), path.join(repo, "scripts", "scan-secrets.cjs"));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "init");
  const scan = () => spawnSync(process.execPath, [path.join(repo, "scripts", "scan-secrets.cjs")], { env: { ...process.env, HOME: home }, encoding: "utf8" });
  return { repo, git, scan, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("scan-secrets finds a leaked key even when the key file uses CRLF line endings", () => {
  const sb = sandbox(`DEPLOYER_PRIVATE_KEY=${FAKE}\r\n`);
  try {
    fs.writeFileSync(path.join(sb.repo, "leak.txt"), FAKE);
    assert.equal(sb.scan().status, 1);
  } finally {
    sb.cleanup();
  }
});

test("scan-secrets fails when the key file exists but no key could be parsed", () => {
  const sb = sandbox("DEPLOYER_PRIVATE_KEY=not-a-key\n");
  try {
    assert.notEqual(sb.scan().status, 0);
  } finally {
    sb.cleanup();
  }
});

test("scan-secrets finds a key that is staged but no longer in the working tree", () => {
  const sb = sandbox(`DEPLOYER_PRIVATE_KEY=${FAKE}\n`);
  try {
    fs.writeFileSync(path.join(sb.repo, "leak.txt"), FAKE);
    sb.git("add", "leak.txt");
    fs.writeFileSync(path.join(sb.repo, "leak.txt"), "clean");
    assert.equal(sb.scan().status, 1);
  } finally {
    sb.cleanup();
  }
});

test("scan-secrets passes on a clean repo", () => {
  const sb = sandbox(`DEPLOYER_PRIVATE_KEY=${FAKE}\n`);
  try {
    assert.equal(sb.scan().status, 0);
  } finally {
    sb.cleanup();
  }
});
