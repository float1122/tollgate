// Demo hub: starts the seller agents, serves the dashboard, streams flow events over SSE,
// and runs the buyer agent on demand.  `npm run demo`  ->  http://127.0.0.1:8790
import fs from "fs";
import http from "http";
import path from "path";
import { Contract, formatUnits } from "ethers";
import { loadRuntime } from "./runtime";
import { FlowBus, FlowEvent } from "./lib/events";
import { ERC20_ABI, ESCROW_ABI } from "./lib/abi";
import { startSeller } from "./seller";
import { summarizerOptions, romanizerOptions } from "./sellers";
import { BuyerAgent } from "./buyer";
import { OnchainEscrowAdapter } from "./payments/onchainEscrow";
import { HspAdapter } from "./payments/hsp";
import { SCENARIOS } from "./scenarios";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 8790);
const SELLER_PORTS = { summarize: 8791, romanize: 8792, pro: 8793 };
const DASHBOARD_DIR = path.join(__dirname, "..", "dashboard");
const REPLAY_FILE = path.join(DASHBOARD_DIR, "demo-run.json");
const USD = (n: number) => BigInt(Math.round(n * 1e6));
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

async function main() {
  const rt = loadRuntime();
  const d = rt.deployment;
  const bus = new FlowBus();
  const chainId = BigInt(d.chainId);
  let failRomanizer = false;

  const common = {
    token: d.contracts.MockUSD,
    tokenSymbol: "tUSD",
    escrow: d.contracts.TollEscrow,
    chainId,
    provider: rt.provider,
    hspAsset: d.contracts.USDC,
    timeoutSeconds: 120,
    emit: bus.emitFlow,
  };
  const sellers = [
    await startSeller(
      summarizerOptions(common, d.roles.sellers.summarize, rt.sellerSigners.summarize, USD(0.05), "0.05 tUSD"),
      SELLER_PORTS.summarize,
      HOST,
    ),
    await startSeller(
      {
        ...romanizerOptions(common, d.roles.sellers.romanize, rt.sellerSigners.romanize, USD(0.02), "0.02 tUSD"),
        shouldFail: () => failRomanizer,
      },
      SELLER_PORTS.romanize,
      HOST,
    ),
    await startSeller(
      {
        ...summarizerOptions(common, d.roles.sellers.summarize, rt.sellerSigners.summarize, USD(0.75), "0.75 tUSD"),
        id: "summarize-pro",
        name: "Brief Pro — premium summarizer",
      },
      SELLER_PORTS.pro,
      HOST,
    ),
  ];

  const escrowAdapter = new OnchainEscrowAdapter(rt.relayer, d.contracts.TollEscrow, `eip155:${d.chainId}`);
  const hspAdapter = new HspAdapter({ enabled: false, merchantName: process.env.HSP_MERCHANT_NAME ?? "tollgate" });
  const token = new Contract(d.contracts.MockUSD, ERC20_ABI, rt.provider);
  const escrow = new Contract(d.contracts.TollEscrow, ESCROW_ABI, rt.provider);

  let busy = false;
  const clients = new Set<http.ServerResponse>();
  bus.on("flow", (e: FlowEvent) => {
    const line = `data: ${JSON.stringify(e)}\n\n`;
    for (const c of clients) c.write(line);
  });

  const balances = async () => {
    const who = {
      principal: d.roles.principal,
      escrow: d.contracts.TollEscrow,
      summarize: d.roles.sellers.summarize,
      romanize: d.roles.sellers.romanize,
    };
    const out: Record<string, string> = {};
    for (const [k, a] of Object.entries(who)) out[k] = formatUnits(await token.balanceOf(a), 6);
    out.spentToday = formatUnits(await escrow.spentToday(d.roles.principal, d.roles.buyerAgent, d.contracts.MockUSD), 6);
    out.relayerGas = formatUnits(await rt.provider.getBalance(d.roles.relayer), 18);
    out.disputeWindow = String(await escrow.disputeWindow());
    return out;
  };

  const run = async (scenarioId: string) => {
    const sc = SCENARIOS.find((s) => s.id === scenarioId);
    if (!sc) throw new Error("unknown scenario");
    failRomanizer = sc.failRomanizer === true;
    const buyer = new BuyerAgent({
      agent: rt.agent,
      principal: d.roles.principal,
      escrow: d.contracts.TollEscrow,
      chainId,
      provider: rt.provider,
      adapters: [hspAdapter, escrowAdapter],
      directory: sellers.map((s) => s.descriptorUrl),
      trustedPayees: {
        summarize: d.roles.sellers.summarize,
        romanize: d.roles.sellers.romanize,
        "summarize-pro": d.roles.sellers.summarize,
      },
      acceptedAssets: [d.contracts.MockUSD, ...(d.contracts.USDC ? [d.contracts.USDC] : [])],
      taskBudget: USD(2),
      jobTimeoutSeconds: sc.jobTimeoutSeconds ?? 120,
      emit: bus.emitFlow,
    });
    // Not bus.recent().slice(startIdx): the history is capped at 500, so that slice goes empty
    // once the buffer is full and would overwrite a good recording with [].
    const stopRecording = bus.record();
    try {
      return await buyer.run(sc.task);
    } finally {
      failRomanizer = false;
      const events = stopRecording();
      if (d.chainId !== 31337) saveReplay(sc.id, events);
    }
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
    try {
      if (url.pathname === "/api/config") {
        return sendJson(res, 200, {
          live: true,
          network: d.network,
          chainId: d.chainId,
          explorer: d.explorer,
          contracts: d.contracts,
          roles: d.roles,
          policy: d.policy,
          scenarios: SCENARIOS.map(({ id, title, description }) => ({ id, title, description })),
          hsp: { available: hspAdapter.unavailableReason() === null, reason: hspAdapter.unavailableReason() },
        });
      }
      if (url.pathname === "/api/balances") return sendJson(res, 200, await balances());
      if (url.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(": connected\n\n");
        clients.add(res);
        req.on("close", () => clients.delete(res));
        return;
      }
      if (url.pathname === "/api/run" && req.method === "POST") {
        if (busy) return sendJson(res, 409, { error: "a run is already in progress" });
        const scenario = url.searchParams.get("scenario") ?? "brief";
        if (!SCENARIOS.some((s) => s.id === scenario)) return sendJson(res, 400, { error: "unknown scenario" });
        busy = true;
        sendJson(res, 202, { started: scenario });
        run(scenario)
          .catch((err: unknown) =>
            bus.emitFlow({ type: "error", runId: "-", actor: "hub", message: err instanceof Error ? err.message : String(err) }),
          )
          .finally(() => {
            busy = false;
          });
        return;
      }
      return serveStatic(url.pathname, res);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  // public, secret-free snapshot so the dashboard can replay recorded runs without the hub
  if (d.chainId !== 31337) {
    fs.writeFileSync(
      path.join(DASHBOARD_DIR, "deployment.json"),
      JSON.stringify(
        {
          network: d.network,
          chainId: d.chainId,
          explorer: d.explorer,
          contracts: d.contracts,
          roles: d.roles,
          policy: d.policy,
          scenarios: SCENARIOS.map(({ id, title, description }) => ({ id, title, description })),
        },
        null,
        2,
      ) + "\n",
    );
  }

  server.listen(PORT, HOST, () => {
    process.stdout.write(`Tollgate hub on http://${HOST}:${PORT}  (network ${d.network}, escrow ${d.contracts.TollEscrow})\n`);
  });

  const shutdown = async () => {
    for (const c of clients) c.end();
    server.close();
    await Promise.all(sellers.map((s) => s.close()));
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function saveReplay(scenario: string, events: FlowEvent[]) {
  let existing: Record<string, FlowEvent[]> = {};
  try {
    existing = JSON.parse(fs.readFileSync(REPLAY_FILE, "utf8")) as Record<string, FlowEvent[]>;
  } catch {
    existing = {};
  }
  fs.writeFileSync(REPLAY_FILE, JSON.stringify({ ...existing, [scenario]: events }, null, 1) + "\n");
}

function serveStatic(pathname: string, res: http.ServerResponse) {
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
  const file = path.normalize(path.join(DASHBOARD_DIR, rel));
  if (!file.startsWith(DASHBOARD_DIR + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    return sendJson(res, 404, { error: "not found" });
  }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
