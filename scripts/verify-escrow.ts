// Verifies the deployed TollEscrow on the HSK testnet Blockscout.
// `hardhat verify` fails there (the explorer's gateway rejects the large standard-JSON body with 413),
// so this flattens the source, strips comments (same bytecode, metadata hash differs -> partial match)
// and uses Blockscout's v2 flattened-code endpoint.
//   npx tsx scripts/verify-escrow.ts [deployments/hskTestnet.json]
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const deploymentFile = process.argv[2] ?? path.join(__dirname, "..", "deployments", "hskTestnet.json");
const dep = JSON.parse(fs.readFileSync(deploymentFile, "utf8")) as { explorer: string; contracts: { TollEscrow: string } };

async function main() {
  // `hardhat flatten` truncates at 64 KB when stdout is a pipe, so write to a file descriptor instead.
  const tmp = path.join(os.tmpdir(), `tollescrow-flat-${process.pid}.sol`);
  const fd = fs.openSync(tmp, "w");
  execFileSync("npx", ["hardhat", "flatten", "contracts/TollEscrow.sol"], {
    cwd: path.join(__dirname, ".."),
    stdio: ["ignore", fd, "ignore"],
  });
  fs.closeSync(fd);
  const flat = fs.readFileSync(tmp, "utf8");
  const body =
    "// SPDX-License-Identifier: MIT\n" +
    flat
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^[ \t]*\/\/.*$/gm, "")
      .replace(/\n\s*\n+/g, "\n");
  const url = `${dep.explorer}/api/v2/smart-contracts/${dep.contracts.TollEscrow}/verification/via/flattened-code`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      compiler_version: "v0.8.24+commit.e11b9ed9",
      license_type: "mit",
      source_code: body,
      is_optimization_enabled: true,
      optimization_runs: 200,
      contract_name: "TollEscrow",
      evm_version: "cancun",
      autodetect_constructor_args: true,
    }),
  });
  process.stdout.write(`${res.status} ${await res.text()}\n`);
  for (let i = 0; i < 30; i++) {
    const info = (await (await fetch(`${dep.explorer}/api/v2/addresses/${dep.contracts.TollEscrow}`)).json()) as {
      is_verified?: boolean;
    };
    if (info.is_verified) {
      process.stdout.write(`verified: ${dep.explorer}/address/${dep.contracts.TollEscrow}?tab=contract\n`);
      return;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  process.stdout.write("not verified yet; check the explorer later\n");
}

main().catch((e) => {
  process.stderr.write(`${(e as Error).message}\n`);
  process.exit(1);
});
