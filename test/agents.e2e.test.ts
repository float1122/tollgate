// End-to-end: buyer agent -> x402 402 -> signed mandate -> TollEscrow lock -> seller work ->
// acceptance -> settlement, on the in-process Hardhat chain (no testnet, no keys).
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { startSeller, RunningSeller } from "../agents/seller";
import { summarizerOptions, romanizerOptions } from "../agents/sellers";
import { BuyerAgent, plan } from "../agents/buyer";
import { OnchainEscrowAdapter } from "../agents/payments/onchainEscrow";
import { HspAdapter } from "../agents/payments/hsp";
import { FlowBus, FlowEvent } from "../agents/lib/events";
import { DEMO_ARTICLE } from "../agents/scenarios";

const USD = (n: number) => ethers.parseUnits(n.toString(), 6);

describe("Agents end-to-end (local chain)", function () {
  this.timeout(60_000);
  const running: RunningSeller[] = [];
  let failNext = false;

  async function setup() {
    const [principal, agent, relayer, sellerA, sellerB, sellerC] = await ethers.getSigners();
    const token = await ethers.deployContract("MockUSD");
    const escrow = await ethers.deployContract("TollEscrow");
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
    const sum = await startSeller(summarizerOptions(common, sellerA.address, USD(0.05), "0.05 tUSD"));
    const rom = await startSeller({
      ...romanizerOptions(common, sellerB.address, USD(0.02), "0.02 tUSD"),
      shouldFail: () => failNext,
    });
    const pro = await startSeller({
      ...summarizerOptions(common, sellerC.address, USD(0.75), "0.75 tUSD"),
      id: "summarize-pro",
      name: "Brief Pro",
    });
    running.push(sum, rom, pro);

    const buyer = new BuyerAgent({
      agent,
      principal: principal.address,
      escrow: escrowAddr,
      chainId,
      provider: ethers.provider,
      adapters: [new HspAdapter({ enabled: false, merchantName: "tollgate-test" }), new OnchainEscrowAdapter(relayer, escrowAddr, `eip155:${chainId}`)],
      directory: [sum.descriptorUrl, rom.descriptorUrl, pro.descriptorUrl],
      taskBudget: USD(2),
      jobTimeoutSeconds: 60,
      emit: bus.emitFlow,
      sleep: async () => {
        await time.increase(30);
      },
    });
    return { principal, agent, relayer, sellerA, sellerB, sellerC, token, escrow, buyer, events };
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
    expect(await fx.token.balanceOf(await fx.escrow.getAddress())).to.equal(0n);
    expect(result.output).to.match(/Seoul|Hangang|Gyeongbokgung/);
    expect(result.output).to.not.match(/[가-힣]/);

    const types = fx.events.map((e) => e.type);
    for (const t of ["payment-required", "adapter-skipped", "mandate-signed", "escrow-opened", "service-verified", "acceptance-signed", "settled", "done"]) {
      expect(types, t).to.include(t);
    }
    // the agent key never sent a transaction (relayer pays gas)
    expect(await ethers.provider.getTransactionCount(fx.agent.address)).to.equal(0);
  });

  it("is stopped by the on-chain per-call limit when a seller costs more than the policy allows", async () => {
    const fx = await setup();
    const result = await fx.buyer.run({ text: DEMO_ARTICLE, preferSeller: { summarize: "summarize-pro" } });
    expect(result.steps[0].status).to.equal("rejected");
    expect(result.steps[0].reason).to.equal("PerCallLimitExceeded");
    expect(await fx.token.balanceOf(fx.sellerC.address)).to.equal(0n);
  });

  it("refunds the principal when the seller fails after payment", async () => {
    const fx = await setup();
    failNext = true;
    const before = await fx.token.balanceOf(fx.principal.address);
    const result = await fx.buyer.run({ text: "경복궁 근처 한강 공원" });
    expect(result.steps[0].status).to.equal("refunded");
    expect(result.steps[0].refundTx).to.match(/^0x/);
    expect(await fx.token.balanceOf(fx.principal.address)).to.equal(before);
    expect(await fx.token.balanceOf(fx.sellerB.address)).to.equal(0n);
  });

  it("seller refuses a payment header that points to someone else's escrow job", async () => {
    const fx = await setup();
    const sum = running[0];
    const res = await fetch(sum.url, {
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
    void fx;
  });
});
