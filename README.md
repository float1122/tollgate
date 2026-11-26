# Tollgate

**Pay-per-call escrow and settlement for AI agents on HSK Chain.** An agent pays for each API call from an on-chain escrow, the seller proves delivery before it reveals the result, and the human owner's spending limits are enforced by the contract.

Built for the HSK Chain Horizon Hackathon Seoul, track "Agent Payments & A2A Settlement (HSP)".

- **Team:** FLOAT
- **Live demo (replay of recorded testnet runs):** https://float.do/tollgate/
- **Network:** HSK Chain testnet (chain ID 133). Payments settle in `tUSD`, a test-only token, because HSK-testnet USDC has no faucet path (see Limitations).

![Tollgate dashboard](docs/screenshots/dashboard-1440.png)

## Problem

AI agents increasingly call other agents' APIs and need to pay per call. Today that means trusting the other side:

- The buyer should not pay for nothing (a seller that times out, errors, or returns garbage).
- The seller should not deliver for free (a buyer that takes the result and walks away).
- The human owner needs hard spending limits on the agent's key, not a promise in a prompt.

## Solution

Tollgate puts the payment between the two agents in a small escrow contract (`TollEscrow`) and speaks x402 v2 over plain HTTP, so any API can sell to any agent.

Trust guarantees:

- **Spending limits.** The owner (principal) sets `maxPerCall` and `dailyLimit` per agent and token in the contract. A mandate above the limit reverts with `PerCallLimitExceeded`; the buyer simulates first, so nothing is even sent.
- **Request binding.** The signed Payment Mandate carries a `requestHash` of the exact request (resource URL + JSON body). The seller checks it on-chain before doing any work.
- **Delivery proof before reveal.** The seller commits the response hash on-chain with `deliver` before it returns the result. After that the buyer cannot take the result and claim a timeout refund.
- **Accept, dispute, claim.** The buyer checks the bytes against the hash and signs an Acceptance, so the seller is paid. If the response is bad, the buyer signs a Dispute inside the dispute window (600 s on testnet) and the arbiter decides. If nobody acts, anyone can `claim` after the window and the seller is paid by default.
- **Cancel and refund.** If the seller fails before delivering, the buyer signs a Cancel: instant refund, and a later `deliver` is blocked. Undelivered jobs can also be refunded by anyone after the deadline.
- **402 term checks.** Before signing anything the buyer checks the terms against the seller's advertised catalog: price <= advertised, asset accepted, `payTo` on its trust list.
- **Gasless agent key.** The agent key only signs EIP-712 messages. A relayer submits transactions and pays gas.

## Architecture

Happy path:

```mermaid
sequenceDiagram
    autonumber
    participant B as Buyer agent (signs only)
    participant S as Seller API
    participant R as Relayer
    participant E as TollEscrow (HSK Chain)
    B->>S: POST /v1/summarize (no payment)
    S-->>B: 402 + PAYMENT-REQUIRED (x402 v2: tollgate-escrow, exact via HSP)
    Note over B: check terms vs catalog (price, asset, payTo)
    Note over B: sign EIP-712 Mandate (jobId, payee, token, amount, requestHash, deadline)
    B->>R: Mandate + signature
    R->>E: openJob(mandate, sig)
    Note over E: verify signature, check policy (maxPerCall, dailyLimit), pull funds from principal
    B->>S: retry + PAYMENT-SIGNATURE (jobId, mandate)
    S->>E: read job: status, payee, token, amount, requestHash, deadline
    Note over S: do the work
    S->>E: deliver(jobId, responseHash)
    S-->>B: 200 result + PAYMENT-RESPONSE
    Note over B: keccak256(bytes) == responseHash, output usable
    B->>R: Acceptance signature over responseHash
    R->>E: settle(jobId, responseHash, sig)
    E-->>S: tUSD transferred to the seller
```

Components:

```
 owner (principal) --setPolicy--> TollEscrow <--openJob/settle/cancel/dispute-- Relayer (pays gas)
        funds + allowance            ^  |                                          ^
                                     |  | deliver (seller pays a little gas)       | signed messages
                                     |  v                                          |
                     Seller APIs  <--HTTP 402/x402 v2-->  Buyer agent --PaymentAdapter--+
                     (Brief, Hangul, Brief Pro)           (planner + signer)      |
                                                                  OnchainEscrowAdapter (live)
                                                                  HspAdapter (disabled placeholder)
```

Payment execution sits behind a `PaymentAdapter` interface, so the buyer does not care whether a call is paid through the on-chain escrow or through HSP.

## Contract API (`TollEscrow`)

Job states: `Open`, `Delivered`, `Disputed`, `Settled`, `Refunded`.

| Function | Who calls it | What it does | Transition |
|---|---|---|---|
| `setPolicy(agent, token, maxPerCall, dailyLimit)` | Principal (the owner) | Sets or revokes (both zero) the limits for an agent key and token | none |
| `openJob(mandate, agentSig)` | Anyone holding an agent-signed mandate (the relayer) | Checks signature, deadline, policy; locks funds from the principal | none -> Open |
| `deliver(jobId, responseHash)` | Payee only, before the deadline | Commits the response hash before the result is revealed | Open -> Delivered |
| `settle(jobId, responseHash, acceptanceSig)` | Anyone with an Acceptance signed by the agent or principal | Pays the payee (hash must match if already delivered) | Open / Delivered / Disputed -> Settled |
| `claim(jobId)` | Anyone, after the dispute window | Pays the payee by default | Delivered -> Settled |
| `dispute(jobId, disputeSig)` | Anyone with a Dispute signed by the agent or principal, inside the window | Freezes the funds for the arbiter | Delivered -> Disputed |
| `resolve(jobId, payPayee)` | Arbiter only | Pays the payee or refunds the principal | Disputed -> Settled / Refunded |
| `cancel(jobId, cancelSig)` | Anyone with a Cancel signed by the agent or principal | Instant refund of an undelivered job; blocks later delivery | Open -> Refunded |
| `reject(jobId)` | Payee only | Payee declines; instant refund | Open -> Refunded |
| `refund(jobId)` | Anyone, after the deadline | Returns funds of an undelivered job | Open -> Refunded |

Refunds in the same spending day also give the amount back to the daily allowance. Jobs last at most 7 days.

## Testnet deployment

HSK Chain testnet, chain id 133, RPC `https://testnet.hsk.xyz`, explorer https://testnet-explorer.hskchain.net.

| Item | Address |
|---|---|
| TollEscrow (v3, source verified) | [0xDabBa119f67218337Cc1A5F0B73F21652849E805](https://testnet-explorer.hskchain.net/address/0xDabBa119f67218337Cc1A5F0B73F21652849E805) |
| MockUSD, tUSD (test-only token, verified) | [0x67Ab0866e7661976ea4c24036A7E466161F68d04](https://testnet-explorer.hskchain.net/address/0x67Ab0866e7661976ea4c24036A7E466161F68d04) |
| USDC (HSP testnet, policy pre-set in the escrow) | [0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6](https://testnet-explorer.hskchain.net/address/0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6) |
| Principal / relayer / arbiter | [0x1057373DED327bE03a80c6Ba952806A77AD8c3F5](https://testnet-explorer.hskchain.net/address/0x1057373DED327bE03a80c6Ba952806A77AD8c3F5) |
| Buyer agent (signs only) | [0xbfa025d48DabAD8eEFd78837578EEf86033E1f3C](https://testnet-explorer.hskchain.net/address/0xbfa025d48DabAD8eEFd78837578EEf86033E1f3C) |
| Seller: summarize | [0x61FD37601D795F525c3651b0D8F11C0846c80E01](https://testnet-explorer.hskchain.net/address/0x61FD37601D795F525c3651b0D8F11C0846c80E01) |
| Seller: romanize | [0x5334CEe174f1A549f53B9C4e51509ae4f6Bb38ce](https://testnet-explorer.hskchain.net/address/0x5334CEe174f1A549f53B9C4e51509ae4f6Bb38ce) |

Policy for the buyer agent: 0.50 per call, 5 per day, for tUSD and for the HSP USDC. Dispute window: 600 s. Earlier deployments (v1, v2) are superseded; see `deployments/*-superseded.json`.

Recorded demo transactions:

| Scenario | Step | Transaction |
|---|---|---|
| Korean travel brief, call 1 | Escrow locked | [0x2d6d8ba2...a7b740](https://testnet-explorer.hskchain.net/tx/0x2d6d8ba288258168094cca6c4183a14f76f77e1ccdf50f16a9ce8aa3cfa7b740) |
| | Delivery proof | [0xebe2705f...480741](https://testnet-explorer.hskchain.net/tx/0xebe2705feee35c91096179a54fc31ae2ea86839ccf5bbd41f476874611480741) |
| | Settled | [0x007007b3...052f99](https://testnet-explorer.hskchain.net/tx/0x007007b38a57b46379769a343cc63e7763e6b46eb8497a6c6378f4fdf7052f99) |
| Korean travel brief, call 2 | Escrow locked | [0xb293730e...c0f28a](https://testnet-explorer.hskchain.net/tx/0xb293730effaeac1b8e79a0a973fe61a674141c8dc1aba61a85dff08c41c0f28a) |
| | Delivery proof | [0x3b0d2ee0...e3254](https://testnet-explorer.hskchain.net/tx/0x3b0d2ee04d3c0a18e82aff7f10aa2697a6fed05ace9aaea6bc20d8f6bf9e3254) |
| | Settled | [0x545ae4bc...33c301](https://testnet-explorer.hskchain.net/tx/0x545ae4bcbb14acc31d2c5b07801e0771dc4857f6ac498edeed42e331ec33c301) |
| Seller goes down | Escrow locked | [0x7cc9887e...43709e](https://testnet-explorer.hskchain.net/tx/0x7cc9887ee994a5b06050b3eaab64a6e47eb024ab6c4b08b2358bd2548843709e) |
| | Cancel + refund | [0x8718f7ba...98a756](https://testnet-explorer.hskchain.net/tx/0x8718f7ba6097c556ec564958e35e166a6aebf3a5e40683c62114a5bb7c98a756) |
| Over the spending limit | Rejected before sending | no transaction |

## Demo scenarios

The dashboard has three buttons. The sellers do real, deterministic work (no LLM API key needed): "Brief" is an extractive summarizer (0.05 tUSD per call), "Hangul" is a Korean romanizer using the Revised Romanization rules (0.02 tUSD), and "Brief Pro" is a premium summarizer (0.75 tUSD) that exists to hit the per-call limit. The buyer's planner is rule-based: summarize when the text has 3+ sentences, romanize when it contains Hangul (romanizing the summary).

1. **Korean travel brief.** The agent summarizes an English article, then romanizes the Korean place names. Two paid calls, each with 402 terms, a signed Mandate, escrow lock, delivery proof, and settlement.
2. **Over the spending limit.** The agent tries Brief Pro at 0.75 tUSD. The policy allows 0.50 per call, so the contract rejects the mandate (`PerCallLimitExceeded`). The adapter simulates with `staticCall` first, so no transaction is sent and no funds move.
3. **Seller goes down, refund.** The romanizer verifies the lock but fails before delivering. The buyer signs a Cancel, and the escrow refunds in the same transaction; the seller can no longer deliver. If cancel were unavailable, a watchdog polls the job and switches to a dispute if a delivery appears (also when `refund` reverts with `AlreadyDelivered`).

## Running it

```bash
npm install
```

**Local chain, no keys:**

```bash
# terminal 1
npx hardhat node
# terminal 2
npx hardhat run scripts/deploy.ts --network localhost
TOLLGATE_NETWORK=localhost npm run demo
# open http://127.0.0.1:8790
```

`hardhat.config.ts` has no custom `localhost` entry, so Hardhat's built-in `localhost` (http://127.0.0.1:8545) is used. The local run uses Hardhat's public development accounts.

**HSK testnet:**

```bash
node scripts/new-wallets.cjs           # writes keys to a local 600-mode file outside the repo, prints addresses only
# fund the printed deployer address with test HSK from https://faucet.hsk.xyz
npm run deploy:testnet                 # deploys MockUSD + TollEscrow, sets the policy, writes deployments/hskTestnet.json
npx tsx scripts/verify-escrow.ts       # verifies the source on the testnet explorer
npm run demo                           # http://127.0.0.1:8790
```

Each live run sends real testnet transactions and overwrites that scenario's entry in `dashboard/demo-run.json` (the static replay).

**Static replay, no hub:** serve `dashboard/` with any static server. Without a hub the page replays the recorded testnet runs from `dashboard/demo-run.json`.

Ports: 8790 for the dashboard and API, 8791-8793 for the seller agents. Everything binds to 127.0.0.1.

## Tests

```bash
npm test          # Hardhat tests, then the unit tests
npm run typecheck
```

- 42 Hardhat tests: 29 contract tests (`test/TollEscrow.test.ts`: limits, signatures, double-payment, delivery proof, dispute, cancel, refunds) and 13 agent end-to-end tests on the in-process chain (`test/agents.e2e.test.ts`: pay and settle, over-limit, cancel, watchdog, term checks).
- 21 unit tests for the romanizer and summarizer (`agents/tests/services.test.ts`).
- `node scripts/scan-secrets.cjs` checks that no testnet private key from the local key file appears in the working tree or the git history (prints counts only).

## HSP integration plan

Status: the HSP path is wired into the buyer as a `HspAdapter`, and it is **disabled**. It never makes a network call. Sellers already offer an `exact` option (EIP-3009 USDC through HSP) next to `tollgate-escrow` in their 402 terms, and the buyer logs why it skipped the HSP option.

It is blocked because the HSP QA MCP (https://mcp-qa.hashkeymerchant.com/) answers only allow-listed egress IPs, and ours is not allow-listed yet.

The adapter maps to the HSP Agentic Payment MCP tools:

`get_chain_config` -> `create_order` (merchant_name, pay_to, cart_mandate with supported_methods `https://www.x402.org/`, x402Version 2) -> `prepare_payment` (eip3009 for USDC, permit2 for USDT) -> wallet EIP-712 signature -> `finalize_payment` -> `submit_payment` -> `query_payment` polling until `payment-finalized`.

Steps to finish:

1. Get the egress IP allow-listed for the QA MCP.
2. Inject an MCP client into `HspAdapter` (the `McpToolCaller` interface) and implement the signing step that is a stub today.
3. Pay with the official testnet USDC `0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6`. A policy for it is already set on-chain.
4. Keep the escrow for delivery-proof jobs; HSP covers plain settlement.
5. If selected for the demo, deploy the contracts on HSK Chain mainnet (chain 177). The rules allow HSP QA payments with mainnet contracts.

## Limitations

- **MockUSD instead of USDC.** We could not get HSK-testnet USDC (no faucet path found), so the demo settles in `tUSD`, a test-only 6-decimal token with open mint. It is worthless and must never be deployed to mainnet.
- **The deployer is the arbiter.** One key resolves disputes in the demo. Not acceptable beyond a hackathon.
- **The HSP path has not been executed yet.** It is a disabled adapter plus a plan (see above).
- **The hub is a demo process.** One Node process runs the dashboard, the three sellers, the buyer, and the relayer, all on 127.0.0.1. It is not a hardened gateway.
- **The request hash binds the resource URL and the JSON body.** Headers and other request parts are not covered, and the URL includes the seller's address and port.
- Sellers' deterministic services are simple on purpose; the point is the payment flow, not the model.
- The relayer is a trusted submitter for liveness only; it cannot move funds without agent- or principal-signed messages, but it can delay submission.

## Roadmap

- HSP live: finish `HspAdapter` once the allow-list is granted.
- HSK Chain mainnet (chain 177) deployment with the official USDC.
- Replace the single arbiter with a multisig or an HSP dispute desk.
- Marketplace operator idea (not built): an operator collects the payment and pays partners out ("collect, then partner payout").
- More seller agents and a seller SDK for wrapping an existing API behind a 402.

## Repo layout

```
contracts/       TollEscrow.sol, MockUSD.sol (test-only)
agents/          buyer.ts, seller.ts, sellers.ts, hub.ts, runtime.ts, scenarios.ts
agents/payments/ PaymentAdapter interface, OnchainEscrowAdapter, HspAdapter (disabled)
agents/lib/      EIP-712 mandate, x402 v2 codec, ABI, flow events
agents/services/ summarizer and Korean romanizer
agents/tests/    unit tests (npm run test:agents)
test/            Hardhat contract and agent end-to-end tests
scripts/         deploy.ts, verify-escrow.ts, new-wallets.cjs
dashboard/       live dashboard and static replay (demo-run.json)
deployments/     hskTestnet.json (+ superseded v1, v2)
docs/screenshots dashboard screenshots
RESEARCH.md      hackathon research notes
```

## License

MIT

## 한국어 요약

Tollgate는 AI 에이전트가 다른 에이전트의 API를 호출할 때 호출 건마다 결제하고 정산하는 에스크로입니다. HSK Chain 위에서 동작합니다.

- 문제: 에이전트끼리 거래할 때 구매자는 아무것도 못 받고 돈만 낼 수 있고, 판매자는 결과만 주고 돈을 못 받을 수 있습니다. 사람 주인은 에이전트 키의 지출 한도가 필요합니다.
- 흐름: 판매자 API가 HTTP 402(x402 v2)로 결제 조건을 보냅니다. 구매 에이전트가 조건을 확인하고 EIP-712 결제 위임장(Payment Mandate)에 서명합니다. 릴레이어가 `openJob`으로 에스크로에 돈을 잠급니다. 판매자는 온체인에서 잠금을 확인하고 일을 한 뒤, 결과를 보내기 전에 응답 해시를 `deliver`로 기록합니다. 구매자는 해시와 결과를 대조해 서명하면 정산됩니다.
- 안전장치: 호출당 한도와 일일 한도는 컨트랙트가 강제합니다. 요청 내용은 해시로 묶입니다. 판매자가 실패하면 취소 서명 한 번으로 즉시 환불되고, 결과가 나쁘면 분쟁 기간(테스트넷 600초) 안에 이의를 제기합니다. 아무도 행동하지 않으면 기간 후 누구나 `claim`으로 판매자에게 지급합니다.
- 에이전트 키는 서명만 하고 가스를 내지 않습니다.
- 데모: 한국어 여행 요약(요약 후 로마자 변환), 한도 초과 거부, 판매자 다운 시 환불. 세 시나리오 모두 HSK Chain 테스트넷(chain id 133) 실제 트랜잭션으로 기록했습니다.
- 실행: `npm install`, `npm test`, 로컬은 `npx hardhat node` 후 배포하고 `TOLLGATE_NETWORK=localhost npm run demo`, 접속 주소는 http://127.0.0.1:8790 입니다.
- 한계: HSK 테스트넷 USDC를 구하지 못해 테스트 전용 토큰 tUSD(MockUSD)를 썼습니다. 분쟁 중재자는 배포자 한 명이고, HSP 연동은 어댑터만 만들어 두었으며 QA MCP 허용 IP 등록 전이라 비활성입니다.
- 계획: HSP 연동 완료, 메인넷(chain 177) 배포, 멀티시그 중재자, 더 많은 판매자 에이전트.
