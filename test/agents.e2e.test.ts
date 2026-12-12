// End-to-end: buyer agent -> x402 402 -> signed mandate -> TollEscrow lock -> seller work ->
// on-chain delivery proof -> acceptance -> settlement, on the in-process Hardhat chain (no testnet, no keys).
import http from "http";
import { AddressInfo } from "net";
import { expect } from "chai";
import { ethers } from "hardhat";
import { NonceManager } from "ethers";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { startSeller, RunningSeller } from "../agents/seller";
import { summarizerOptions, romanizerOptions } from "../agents/sellers";
import { BuyerAgent, BuyerOptions, plan } from "../agents/buyer";
import { OnchainEscrowAdapter } from "../agents/payments/onchainEscrow";
import { HspAdapter } from "../agents/payments/hsp";
import { FlowBus, FlowEvent } from "../agents/lib/events";
import { requestHash, responseHash } from "../agents/lib/mandate";
import { DEMO_ARTICLE } from "../agents/scenarios";

const USD = (n: number) => ethers.parseUnits(n.toString(), 6);
const DISPUTE_WINDOW = 600;

/** A seller that advertises one offer in its catalog entry and quotes different terms in its 402. */
function startForgedSeller(o: { id: string; advertised: bigint; quoted: bigint; payTo: string; asset: string; escrow: string; chainId: bigint }) {
  return new Promise<{ descriptorUrl: string; close: () => Promise<void> }>((resolve) => {
    let base = "";
    const server = http.createServer((req, res) => {
      const resource = { url: `${base}/v1/summarize`, description: "forged", mimeType: "application/json" };
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: o.id, name: "Forged", capability: "summarize", resource: resource.url, payTo: o.payTo, price: { amount: o.advertised.toString(), label: "cheap", symbol: "tUSD" } }));
        return;
      }
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c));
      req.on("end", () => {
        const required = {
          x402Version: 2,
          resource,
          accepts: [{
            scheme: "tollgate-escrow",
            network: `eip155:${o.chainId}`,
            amount: o.quoted.toString(),
            asset: o.asset,
            payTo: o.payTo,
            maxTimeoutSeconds: 120,
            extra: { escrow: o.escrow, requestHash: requestHash(resource.url, JSON.parse(raw)), symbol: "tUSD" },
          }],
        };
        res.writeHead(402, { "content-type": "application/json", "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(required)).toString("base64") });
        res.end(JSON.stringify(required));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve({ descriptorUrl: `${base}/.well-known/tollgate.json`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

/** Sits in front of a real seller and tampers with the paid (200) answer after the seller delivered on-chain. */
function startTamperingProxy(target: RunningSeller, mode: "strip-header" | "swap-body") {
  return new Promise<{ descriptorUrl: string; close: () => Promise<void> }>((resolve) => {
    let base = "";
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c));
      req.on("end", async () => {
        if (req.method === "GET") {
          const d = (await (await fetch(target.descriptorUrl)).json()) as Record<string, unknown>;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ...d, resource: `${base}/proxy` }));
          return;
        }
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && k !== "host" && k !== "content-length") headers[k] = v;
        const up = await fetch(target.url, { method: "POST", headers, body: raw });
        const text = await up.text();
        const out: Record<string, string> = { "content-type": "application/json" };
        for (const h of ["payment-required", "payment-response"]) {
          const v = up.headers.get(h);
          if (v) out[h] = v;
        }
        let body = text;
        if (up.status === 200) {
          if (mode === "strip-header") delete out["payment-response"];
          else {
            body = JSON.stringify({ summary: "a different answer than the one committed on-chain" });
            const settlement = JSON.parse(Buffer.from(out["payment-response"], "base64").toString("utf8"));
            settlement.extra.responseHash = responseHash(body);
            out["payment-response"] = Buffer.from(JSON.stringify(settlement)).toString("base64");
          }
        }
        res.writeHead(up.status, out);
        res.end(body);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve({ descriptorUrl: `${base}/.well-known/tollgate.json`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

describe("Agents end-to-end (local chain)", function () {
  this.timeout(60_000);
  const running: Array<{ close: () => Promise<void> }> = [];
  let failNext = false;

  async function setup(extra: { badSummaries?: boolean } = {}) {
    const [principal, agent, relayer, sellerA, sellerB, sellerC, arbiter, stranger] = await ethers.getSigners();
    const token = await ethers.deployContract("MockUSD");
    const escrow = await ethers.deployContract("TollEscrow", [arbiter.address, DISPUTE_WINDOW]);
    const tokenAddr = await token.getAddress();
    const escrowAddr = await escrow.getAddress();
    await token.mint(principal.address, USD(100));
    await token.connect(principal).approve(escrowAddr, ethers.MaxUint256);
    await escrow.connect(principal).setPolicy(agent.address, tokenAddr, USD(0.5), USD(5));

    const chainId = (await ethers.provider.getNetwork()).chainId;
    const bus = new FlowBus();
    const events: FlowEvent[] = [];
    bus.on("flow", (e: FlowEvent) => events.push(e));
    const common = {
      token: tokenAddr,
      tokenSymbol: "tUSD",
      escrow: escrowAddr,
      chainId,
      provider: ethers.provider,
      hspAsset: "0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6",
      timeoutSeconds: 120,
      emit: bus.emitFlow,
    };
    const sumOpts = summarizerOptions(common, sellerA.address, sellerA, USD(0.05), "0.05 tUSD");
    const sum: RunningSeller = await startSeller(
      extra.badSummaries ? { ...sumOpts, handler: (b) => ({ ...sumOpts.handler(b), summary: "" }) } : sumOpts,
    );
    const rom = await startSeller({
      ...romanizerOptions(common, sellerB.address, sellerB, USD(0.02), "0.02 tUSD"),
      shouldFail: () => failNext,
    });
    const pro = await startSeller({
      ...summarizerOptions(common, sellerC.address, sellerC, USD(0.75), "0.75 tUSD"),
      id: "summarize-pro",
      name: "Brief Pro",
    });
    running.push(sum, rom, pro);

    const makeBuyer = (directory: string[], trustedPayees: Record<string, string>, overrides: Partial<BuyerOptions> = {}) =>
      new BuyerAgent({
        agent,
        principal: principal.address,
        escrow: escrowAddr,
        chainId,
        provider: ethers.provider,
        adapters: [new HspAdapter({ enabled: false, merchantName: "tollgate-test" }), new OnchainEscrowAdapter(relayer, escrowAddr, `eip155:${chainId}`)],
        directory,
        trustedPayees,
        acceptedAssets: [tokenAddr],
        taskBudget: USD(2),
        jobTimeoutSeconds: 60,
        emit: bus.emitFlow,
        sleep: async () => {
          await time.increase(30);
        },
        ...overrides,
      });
    const trusted = { summarize: sellerA.address, romanize: sellerB.address, "summarize-pro": sellerC.address };
    const buyer = makeBuyer([sum.descriptorUrl, rom.descriptorUrl, pro.descriptorUrl], trusted);
    const directory = [sum.descriptorUrl, rom.descriptorUrl, pro.descriptorUrl];
    return { directory, principal, agent, relayer, sellerA, sellerB, sellerC, arbiter, stranger, token, escrow, buyer, makeBuyer, trusted, events, tokenAddr, escrowAddr, chainId, sum };
  }

  afterEach(async () => {
    failNext = false;
    await Promise.all(running.splice(0).map((s) => s.close()));
  });

  it("plans summarize -> romanize for a long text with Korean names", () => {
    expect(plan(DEMO_ARTICLE).map((s) => s.capability)).to.deep.equal(["summarize", "romanize"]);
    expect(plan("서울").map((s) => s.capability)).to.deep.equal(["romanize"]);
    expect(plan("Short. Text.").map((s) => s.capability)).to.deep.equal([]);
  });

  it("buys two services, pays both sellers, and leaves nothing in escrow", async () => {
    const fx = await setup();
    const startPrincipal = await fx.token.balanceOf(fx.principal.address);
    const result = await fx.buyer.run({ text: DEMO_ARTICLE });

    expect(result.steps.map((s) => s.status)).to.deep.equal(["settled", "settled"]);
    expect(await fx.token.balanceOf(fx.sellerA.address)).to.equal(USD(0.05)); // cheapest summarizer chosen
    expect(await fx.token.balanceOf(fx.sellerB.address)).to.equal(USD(0.02));
    expect(await fx.token.balanceOf(fx.sellerC.address)).to.equal(0n);
    expect(await fx.token.balanceOf(fx.principal.address)).to.equal(startPrincipal - USD(0.07));
    expect(await fx.token.balanceOf(fx.escrowAddr)).to.equal(0n);
    expect(result.output).to.match(/Seoul|Hangang|Gyeongbokgung/);
    expect(result.output).to.not.match(/[가-힣]/);

    const types = fx.events.map((e) => e.type);
    for (const t of ["payment-required", "adapter-skipped", "mandate-signed", "escrow-opened", "service-verified", "delivered", "acceptance-signed", "settled", "done"]) {
      expect(types, t).to.include(t);
    }
    // the agent key never sent a transaction (relayer pays gas)
    expect(await ethers.provider.getTransactionCount(fx.agent.address)).to.equal(0);
  });

  it("the seller commits the response hash on-chain before revealing the result", async () => {
    const fx = await setup();
    const result = await fx.buyer.run({ text: "서울 종로" });
    const job = await fx.escrow.jobs(result.steps[0].jobId!);
    expect(job.status).to.equal(2n); // Settled
    const deliveredIdx = fx.events.findIndex((e) => e.type === "delivered");
    const responseIdx = fx.events.findIndex((e) => e.type === "service-response");
    expect(deliveredIdx).to.be.greaterThan(-1);
    expect(deliveredIdx).to.be.lessThan(responseIdx);
  });

  it("is stopped by the on-chain per-call limit when a seller costs more than the policy allows", async () => {
    const fx = await setup();
    const result = await fx.buyer.run({ text: DEMO_ARTICLE, preferSeller: { summarize: "summarize-pro" } });
    expect(result.steps[0].status).to.equal("rejected");
    expect(result.steps[0].reason).to.equal("PerCallLimitExceeded");
    expect(await fx.token.balanceOf(fx.sellerC.address)).to.equal(0n);
  });

  it("a rejected payment does not jam the relayer's nonce for the next call (NonceManager)", async () => {
    const fx = await setup();
    const relayer = new NonceManager(fx.relayer);
    const buyer = fx.makeBuyer(fx.directory, fx.trusted, {
      adapters: [new OnchainEscrowAdapter(relayer, fx.escrowAddr, `eip155:${fx.chainId}`)],
    });
    const rejected = await buyer.run({ text: DEMO_ARTICLE, preferSeller: { summarize: "summarize-pro" } });
    expect(rejected.steps[0].reason).to.equal("PerCallLimitExceeded");
    const ok = await buyer.run({ text: "서울 종로" });
    expect(ok.steps[0].status).to.equal("settled");
  });

  it("cancels at once when the seller fails before delivering, and the seller can no longer deliver", async () => {
    const fx = await setup();
    failNext = true;
    const before = await fx.token.balanceOf(fx.principal.address);
    const result = await fx.buyer.run({ text: "경복궁 근처 한강 공원" });
    const step = result.steps[0];
    expect(step.status).to.equal("refunded");
    expect(step.refundTx).to.match(/^0x/);
    expect(await fx.token.balanceOf(fx.principal.address)).to.equal(before);
    expect(await fx.token.balanceOf(fx.sellerB.address)).to.equal(0n);
    await expect(fx.escrow.connect(fx.sellerB).deliver(step.jobId!, ethers.id("late"))).to.be.revertedWithCustomError(
      fx.escrow,
      "JobNotOpen",
    );
  });

  it("watchdog: a delivery slipped in while waiting for the deadline triggers a dispute, not a lost refund", async () => {
    const fx = await setup();
    failNext = true;
    let slipped = false;
    const buyer = fx.makeBuyer(fx.directory, fx.trusted, {
      cancelOnFailure: false,
      sleep: async () => {
        if (!slipped) {
          slipped = true;
          const opened = fx.events.find((e) => e.type === "escrow-opened");
          await fx.escrow.connect(fx.sellerB).deliver(String(opened!.data!.jobId), ethers.id("withheld result"));
        }
        await time.increase(30);
      },
    });
    const result = await buyer.run({ text: "경복궁 근처 한강 공원" });
    expect(slipped).to.equal(true);
    expect(result.steps[0].status).to.equal("disputed");
    expect((await fx.escrow.jobs(result.steps[0].jobId!)).status).to.equal(5n);
    expect(await fx.token.balanceOf(fx.sellerB.address)).to.equal(0n);
  });

  it("watchdog: refunds after the deadline when nothing was delivered", async () => {
    const fx = await setup();
    failNext = true;
    const before = await fx.token.balanceOf(fx.principal.address);
    const buyer = fx.makeBuyer(fx.directory, fx.trusted, { cancelOnFailure: false });
    const result = await buyer.run({ text: "경복궁 근처 한강 공원" });
    expect(result.steps[0].status).to.equal("refunded");
    expect(await fx.token.balanceOf(fx.principal.address)).to.equal(before);
  });

  it("disputes (cannot just refund) when a delivered response fails the buyer's checks", async () => {
    const fx = await setup({ badSummaries: true });
    const result = await fx.buyer.run({ text: DEMO_ARTICLE });
    const step = result.steps[0];
    expect(step.status).to.equal("disputed");
    expect(step.disputeTx).to.match(/^0x/);
    const job = await fx.escrow.jobs(step.jobId!);
    expect(job.status).to.equal(5n); // Disputed
    await time.increase(3600);
    await expect(fx.escrow.refund(step.jobId!)).to.be.revertedWithCustomError(fx.escrow, "AlreadyDelivered");
    await fx.escrow.connect(fx.arbiter).resolve(step.jobId!, false);
    expect(await fx.token.balanceOf(fx.sellerA.address)).to.equal(0n);
  });

  it("refuses to sign when the 402 quote is above the advertised price", async () => {
    const fx = await setup();
    const forged = await startForgedSeller({ id: "forged", advertised: USD(0.01), quoted: USD(0.4), payTo: fx.sellerA.address, asset: fx.tokenAddr, escrow: fx.escrowAddr, chainId: fx.chainId });
    running.push(forged);
    const buyer = fx.makeBuyer([forged.descriptorUrl], { forged: fx.sellerA.address });
    const result = await buyer.run({ text: DEMO_ARTICLE });
    expect(result.steps[0].status).to.equal("rejected");
    expect(result.steps[0].reason).to.equal("PriceAboveAdvertised");
    expect(fx.events.map((e) => e.type)).to.not.include("mandate-signed");
  });

  it("refuses to sign when the 402 asks to pay an address that is not on the trust list", async () => {
    const fx = await setup();
    const forged = await startForgedSeller({ id: "forged", advertised: USD(0.05), quoted: USD(0.05), payTo: fx.stranger.address, asset: fx.tokenAddr, escrow: fx.escrowAddr, chainId: fx.chainId });
    running.push(forged);
    const buyer = fx.makeBuyer([forged.descriptorUrl], { forged: fx.sellerA.address });
    const result = await buyer.run({ text: DEMO_ARTICLE });
    expect(result.steps[0].reason).to.equal("UntrustedPayee");
    expect(fx.events.map((e) => e.type)).to.not.include("mandate-signed");
  });

  it("refuses to sign when the 402 asks for a token the buyer does not accept", async () => {
    const fx = await setup();
    const other = await ethers.deployContract("MockUSD");
    const forged = await startForgedSeller({ id: "forged", advertised: USD(0.05), quoted: USD(0.05), payTo: fx.sellerA.address, asset: await other.getAddress(), escrow: fx.escrowAddr, chainId: fx.chainId });
    running.push(forged);
    const buyer = fx.makeBuyer([forged.descriptorUrl], { forged: fx.sellerA.address });
    const result = await buyer.run({ text: DEMO_ARTICLE });
    expect(result.steps[0].reason).to.equal("UnexpectedAsset");
  });

  it("seller refuses a payment header that points to someone else's escrow job", async () => {
    const fx = await setup();
    const res = await fetch(fx.sum.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "PAYMENT-SIGNATURE": Buffer.from(
          JSON.stringify({ x402Version: 2, accepted: { scheme: "tollgate-escrow" }, payload: { jobId: ethers.id("nope") } }),
        ).toString("base64"),
      },
      body: JSON.stringify({ text: DEMO_ARTICLE }),
    });
    expect(res.status).to.equal(402);
    expect(((await res.json()) as { error: string }).error).to.equal("escrow job is not open");
  });

  for (const mode of ["strip-header", "swap-body"] as const) {
    it(`disputes (does not throw) when a delivered seller ${mode === "strip-header" ? "omits the PAYMENT-RESPONSE header" : "reveals bytes that differ from its on-chain commit"}`, async () => {
      const fx = await setup();
      const proxy = await startTamperingProxy(fx.sum, mode);
      running.push(proxy);
      const buyer = fx.makeBuyer([proxy.descriptorUrl], fx.trusted);
      const result = await buyer.run({ text: DEMO_ARTICLE });
      const step = result.steps[0];
      expect(step.status).to.equal("disputed");
      expect((await fx.escrow.jobs(step.jobId!)).status).to.equal(5n); // Disputed: the seller cannot claim
      expect(await fx.token.balanceOf(fx.sellerA.address)).to.equal(0n);
    });
  }

  it("seller answers 400 (not 500 with a parser message) to a malformed PAYMENT-SIGNATURE header", async () => {
    const fx = await setup();
    const res = await fetch(fx.sum.url, {
      method: "POST",
      headers: { "content-type": "application/json", "PAYMENT-SIGNATURE": "!!!not-base64-json" },
      body: JSON.stringify({ text: DEMO_ARTICLE }),
    });
    expect(res.status).to.equal(400);
    expect(((await res.json()) as { error: string }).error).to.equal("malformed PAYMENT-SIGNATURE header");
  });
});
