import { expect } from "chai";
import { ethers } from "hardhat";
import { time, loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";

const USD = (n: number) => ethers.parseUnits(n.toString(), 6);
const DAY = 24 * 60 * 60;

interface Mandate {
  jobId: string;
  principal: string;
  agent: string;
  payee: string;
  token: string;
  amount: bigint;
  requestHash: string;
  deadline: bigint;
  validUntil: bigint;
}

const MANDATE_TYPES = {
  Mandate: [
    { name: "jobId", type: "bytes32" },
    { name: "principal", type: "address" },
    { name: "agent", type: "address" },
    { name: "payee", type: "address" },
    { name: "token", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "requestHash", type: "bytes32" },
    { name: "deadline", type: "uint64" },
    { name: "validUntil", type: "uint64" },
  ],
};
const ACCEPTANCE_TYPES = {
  Acceptance: [
    { name: "jobId", type: "bytes32" },
    { name: "responseHash", type: "bytes32" },
  ],
};

async function deployFixture() {
  const [principal, agent, seller, relayer, stranger] = await ethers.getSigners();
  const token = await ethers.deployContract("MockUSD");
  const escrow = await ethers.deployContract("TollEscrow");
  await token.mint(principal.address, USD(1000));
  await token.connect(principal).approve(await escrow.getAddress(), ethers.MaxUint256);
  // principal lets its agent spend up to 5 per call and 20 per day
  await escrow.connect(principal).setPolicy(agent.address, await token.getAddress(), USD(5), USD(20));
  const chainId = (await ethers.provider.getNetwork()).chainId;
  const domain = { name: "Tollgate", version: "1", chainId, verifyingContract: await escrow.getAddress() };
  return { principal, agent, seller, relayer, stranger, token, escrow, domain };
}

type Fx = Awaited<ReturnType<typeof deployFixture>>;

let nonce = 0;
async function makeMandate(fx: Fx, overrides: Partial<Mandate> = {}): Promise<Mandate> {
  const now = BigInt(await time.latest());
  nonce += 1;
  return {
    jobId: ethers.id(`job-${nonce}`),
    principal: fx.principal.address,
    agent: fx.agent.address,
    payee: fx.seller.address,
    token: await fx.token.getAddress(),
    amount: USD(1),
    requestHash: ethers.id(`request-${nonce}`),
    deadline: now + 600n,
    validUntil: now + 300n,
    ...overrides,
  };
}

async function signMandate(fx: Fx, m: Mandate, signer: HardhatEthersSigner = fx.agent) {
  return signer.signTypedData(fx.domain, MANDATE_TYPES, m);
}

async function signAcceptance(fx: Fx, jobId: string, responseHash: string, signer: HardhatEthersSigner = fx.agent) {
  return signer.signTypedData(fx.domain, ACCEPTANCE_TYPES, { jobId, responseHash });
}

async function openJob(fx: Fx, overrides: Partial<Mandate> = {}) {
  const m = await makeMandate(fx, overrides);
  const sig = await signMandate(fx, m);
  await fx.escrow.connect(fx.relayer).openJob(m, sig);
  return m;
}

describe("TollEscrow", () => {
  describe("success path", () => {
    it("locks funds on openJob and pays the seller on settle with the agent's acceptance", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await makeMandate(fx);
      const sig = await signMandate(fx, m);

      await expect(fx.escrow.connect(fx.relayer).openJob(m, sig))
        .to.emit(fx.escrow, "JobOpened")
        .withArgs(m.jobId, m.principal, m.agent, m.payee, m.token, m.amount, m.requestHash, m.deadline);
      expect(await fx.token.balanceOf(await fx.escrow.getAddress())).to.equal(USD(1));

      const responseHash = ethers.id("the response body");
      const acceptance = await signAcceptance(fx, m.jobId, responseHash);
      await expect(fx.escrow.connect(fx.relayer).settle(m.jobId, responseHash, acceptance))
        .to.emit(fx.escrow, "JobSettled")
        .withArgs(m.jobId, m.payee, m.token, m.amount, responseHash);

      expect(await fx.token.balanceOf(fx.seller.address)).to.equal(USD(1));
      expect(await fx.token.balanceOf(await fx.escrow.getAddress())).to.equal(0n);
      const job = await fx.escrow.jobs(m.jobId);
      expect(job.status).to.equal(2n); // Settled
      expect(job.responseHash).to.equal(responseHash);
    });

    it("accepts an acceptance signed by the principal", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await openJob(fx);
      const responseHash = ethers.id("ok");
      const acceptance = await signAcceptance(fx, m.jobId, responseHash, fx.principal);
      await fx.escrow.settle(m.jobId, responseHash, acceptance);
      expect(await fx.token.balanceOf(fx.seller.address)).to.equal(USD(1));
    });
  });

  describe("refunds", () => {
    it("refunds the principal after the deadline when nothing was settled", async () => {
      const fx = await loadFixture(deployFixture);
      const before = await fx.token.balanceOf(fx.principal.address);
      const m = await openJob(fx);
      await time.increaseTo(m.deadline + 1n);
      await expect(fx.escrow.connect(fx.stranger).refund(m.jobId))
        .to.emit(fx.escrow, "JobRefunded")
        .withArgs(m.jobId, m.principal, m.token, m.amount, 0);
      expect(await fx.token.balanceOf(fx.principal.address)).to.equal(before);
      expect((await fx.escrow.jobs(m.jobId)).status).to.equal(3n); // Refunded
    });

    it("does not refund before the deadline", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await openJob(fx);
      await expect(fx.escrow.refund(m.jobId)).to.be.revertedWithCustomError(fx.escrow, "DeadlineNotReached");
    });

    it("lets the payee reject a job and refund immediately", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await openJob(fx);
      await expect(fx.escrow.connect(fx.stranger).reject(m.jobId)).to.be.revertedWithCustomError(fx.escrow, "NotPayee");
      await expect(fx.escrow.connect(fx.seller).reject(m.jobId))
        .to.emit(fx.escrow, "JobRefunded")
        .withArgs(m.jobId, m.principal, m.token, m.amount, 1);
    });

    it("gives the refunded amount back to today's spending allowance", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await openJob(fx, { amount: USD(5) });
      expect(await fx.escrow.spentToday(fx.principal.address, fx.agent.address, m.token)).to.equal(USD(5));
      await fx.escrow.connect(fx.seller).reject(m.jobId);
      expect(await fx.escrow.spentToday(fx.principal.address, fx.agent.address, m.token)).to.equal(0n);
    });
  });

  describe("spending limits", () => {
    it("rejects a call above the per-call limit", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await makeMandate(fx, { amount: USD(6) });
      await expect(fx.escrow.openJob(m, await signMandate(fx, m))).to.be.revertedWithCustomError(
        fx.escrow,
        "PerCallLimitExceeded",
      );
    });

    it("rejects calls once the daily limit is used up, and resets the next day", async () => {
      const fx = await loadFixture(deployFixture);
      for (let i = 0; i < 4; i++) await openJob(fx, { amount: USD(5) });
      const m = await makeMandate(fx, { amount: USD(1) });
      await expect(fx.escrow.openJob(m, await signMandate(fx, m))).to.be.revertedWithCustomError(
        fx.escrow,
        "DailyLimitExceeded",
      );
      await time.increase(DAY);
      await openJob(fx, { amount: USD(5) });
    });

    it("rejects an agent without a policy, and a revoked agent", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await makeMandate(fx, { agent: fx.stranger.address });
      await expect(fx.escrow.openJob(m, await signMandate(fx, m, fx.stranger))).to.be.revertedWithCustomError(
        fx.escrow,
        "NoPolicy",
      );
      await fx.escrow.connect(fx.principal).setPolicy(fx.agent.address, await fx.token.getAddress(), 0, 0);
      const m2 = await makeMandate(fx);
      await expect(fx.escrow.openJob(m2, await signMandate(fx, m2))).to.be.revertedWithCustomError(fx.escrow, "NoPolicy");
    });

    it("emits PolicySet", async () => {
      const fx = await loadFixture(deployFixture);
      const tokenAddr = await fx.token.getAddress();
      await expect(fx.escrow.connect(fx.principal).setPolicy(fx.agent.address, tokenAddr, USD(2), USD(3)))
        .to.emit(fx.escrow, "PolicySet")
        .withArgs(fx.principal.address, fx.agent.address, tokenAddr, USD(2), USD(3));
    });
  });

  describe("double payment protection", () => {
    it("cannot settle the same job twice", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await openJob(fx);
      const rh = ethers.id("r");
      const acc = await signAcceptance(fx, m.jobId, rh);
      await fx.escrow.settle(m.jobId, rh, acc);
      await expect(fx.escrow.settle(m.jobId, rh, acc)).to.be.revertedWithCustomError(fx.escrow, "JobNotOpen");
      expect(await fx.token.balanceOf(fx.seller.address)).to.equal(USD(1));
    });

    it("cannot refund a settled job, nor settle a refunded job", async () => {
      const fx = await loadFixture(deployFixture);
      const a = await openJob(fx);
      const rh = ethers.id("r");
      await fx.escrow.settle(a.jobId, rh, await signAcceptance(fx, a.jobId, rh));
      await time.increaseTo(a.deadline + 1n);
      await expect(fx.escrow.refund(a.jobId)).to.be.revertedWithCustomError(fx.escrow, "JobNotOpen");

      const b = await openJob(fx);
      await time.increaseTo(b.deadline + 1n);
      await fx.escrow.refund(b.jobId);
      await expect(fx.escrow.settle(b.jobId, rh, await signAcceptance(fx, b.jobId, rh))).to.be.revertedWithCustomError(
        fx.escrow,
        "JobNotOpen",
      );
    });

    it("cannot reuse a jobId (replaying the same mandate)", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await makeMandate(fx);
      const sig = await signMandate(fx, m);
      await fx.escrow.openJob(m, sig);
      await expect(fx.escrow.openJob(m, sig)).to.be.revertedWithCustomError(fx.escrow, "JobExists");
    });

    it("cannot settle a job after its deadline", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await openJob(fx);
      await time.increaseTo(m.deadline + 1n);
      const rh = ethers.id("late");
      await expect(fx.escrow.settle(m.jobId, rh, await signAcceptance(fx, m.jobId, rh))).to.be.revertedWithCustomError(
        fx.escrow,
        "DeadlinePassed",
      );
    });
  });

  describe("signature checks", () => {
    it("rejects a mandate not signed by its agent", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await makeMandate(fx);
      await expect(fx.escrow.openJob(m, await signMandate(fx, m, fx.stranger))).to.be.revertedWithCustomError(
        fx.escrow,
        "BadSignature",
      );
    });

    it("rejects a tampered mandate (amount changed after signing)", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await makeMandate(fx);
      const sig = await signMandate(fx, m);
      await expect(fx.escrow.openJob({ ...m, amount: USD(2) }, sig)).to.be.revertedWithCustomError(
        fx.escrow,
        "BadSignature",
      );
    });

    it("rejects an expired mandate and a bad deadline", async () => {
      const fx = await loadFixture(deployFixture);
      const now = BigInt(await time.latest());
      const expired = await makeMandate(fx, { validUntil: now - 1n });
      await expect(fx.escrow.openJob(expired, await signMandate(fx, expired))).to.be.revertedWithCustomError(
        fx.escrow,
        "MandateExpired",
      );
      const tooLong = await makeMandate(fx, { deadline: now + BigInt(8 * DAY) });
      await expect(fx.escrow.openJob(tooLong, await signMandate(fx, tooLong))).to.be.revertedWithCustomError(
        fx.escrow,
        "BadDeadline",
      );
    });

    it("rejects an acceptance from someone other than the agent or principal", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await openJob(fx);
      const rh = ethers.id("r");
      await expect(
        fx.escrow.settle(m.jobId, rh, await signAcceptance(fx, m.jobId, rh, fx.seller)),
      ).to.be.revertedWithCustomError(fx.escrow, "BadSignature");
    });

    it("rejects an acceptance for a different response hash", async () => {
      const fx = await loadFixture(deployFixture);
      const m = await openJob(fx);
      const acc = await signAcceptance(fx, m.jobId, ethers.id("what the buyer saw"));
      await expect(fx.escrow.settle(m.jobId, ethers.id("something else"), acc)).to.be.revertedWithCustomError(
        fx.escrow,
        "BadSignature",
      );
    });
  });
});
