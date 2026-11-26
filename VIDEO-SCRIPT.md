# Tollgate demo video script (2:30 target, 3:00 max)

Screen: the dashboard at http://127.0.0.1:8790 in a browser at 1440 px width. Explorer: https://testnet-explorer.hskchain.net. Narration is spoken English, short sentences. Korean subtitle lines are optional.

| # | Time | On screen | Narration (English) | Subtitle (KO, optional) |
|---|---|---|---|---|
| 1 | 0:00-0:15 | Title card "Tollgate", then the dashboard hero ("Agents paying agents, one API call at a time.") | AI agents now call other agents' APIs, and every call needs a payment. Who trusts whom? The buyer should not pay for nothing. The seller should not work for free. And the owner needs hard limits on the agent's key. | 에이전트끼리 API를 호출할 때, 누구를 믿고 결제할까요? |
| 2 | 0:15-0:30 | Dashboard overview: "Agents & balances", "Live flow", "Settlement ledger", "Contracts on HSK Chain testnet" | This is Tollgate. Pay-per-call escrow for agents, on HSK Chain. The owner sets limits in a contract. The agent only signs. A relayer pays the gas. Today the token is a test token, tUSD. | Tollgate: HSK Chain 위의 호출당 결제 에스크로. 에이전트는 서명만 합니다. |
| 3 | 0:30-1:15 | Click "Korean travel brief". Follow the Live flow: 402 terms, "Payment Mandate signed", "Escrow locked", "Delivery proof committed", "Settled". Ledger shows lock / proof / settle links. | The agent has a task: summarize an article, then romanize the Korean place names. It calls the seller and gets HTTP 402 with the price. It checks the terms against the catalog: price, asset, and payee. Then it signs a Payment Mandate. The relayer locks the funds in escrow. The seller checks the escrow on-chain, does the work, and commits the response hash on-chain before it shows the result. The agent checks the bytes against that hash and signs its acceptance. The seller is paid. Two calls, two settlements. | 402로 가격을 받고, 조건을 확인하고, 서명하고, 에스크로에 잠그고, 결과 해시를 먼저 기록한 뒤, 정산합니다. |
| 4 | 1:15-1:30 | Click a "settle" link in the ledger: explorer tx page opens (JobSettled event, tUSD transfer to the seller). | Here is the settlement on the HSK testnet explorer. The funds moved from the escrow to the seller. Every step has its own transaction. | 정산 트랜잭션: 에스크로에서 판매자로 이동. |
| 5 | 1:30-1:50 | Click "Over the spending limit". Live flow shows "Payment rejected: PerCallLimitExceeded". Ledger shows a "rejected" row with no links. Balances unchanged. | Now the agent tries a premium seller at 0.75. The owner's limit is 0.50 per call. The contract says no. The call is simulated first, so nothing is even sent. No funds move. The limit lives in the contract, not in a prompt. | 호출당 한도 0.50 초과: 컨트랙트가 거부, 자금 이동 없음. |
| 6 | 1:50-2:10 | Click "Seller goes down → refund". Live flow: service down, "Cancelled the undelivered job: refund in the same tx". Ledger shows lock and refund. Optionally open the refund tx on the explorer. | Now the seller goes down after payment. There is no delivery proof, so the agent signs a cancel. The escrow refunds in the same transaction, and the seller can no longer deliver. If the response is delivered but bad, the agent disputes inside the window. If nobody acts, anyone can claim after the window. | 판매자 장애: 취소 서명 한 번으로 즉시 환불. 나쁜 응답은 분쟁 기간 안에 이의 제기. |
| 7 | 2:10-2:20 | Explorer: TollEscrow address, "Contract" tab with verified source. Scroll to `openJob`, `deliver`, `cancel`. | The contract is verified on the explorer. About 300 lines. Limits, signatures, delivery proof, dispute, cancel, refund. | 소스 검증 완료된 TollEscrow. |
| 8 | 2:20-2:35 | Dashboard "HSP Gateway path" section, then `agents/payments/hsp.ts` in an editor. | Payment goes through an adapter interface. The on-chain escrow is live. The HSP adapter is wired in, but disabled. The HSP QA server only accepts allow-listed IPs, and ours is not allow-listed yet. The plan is ready: create order, prepare payment, sign with EIP-3009 USDC, submit, and poll until finalized. | HSP 어댑터는 연결되어 있고, QA MCP 허용 IP 등록 전이라 비활성입니다. |
| 9 | 2:35-2:50 | Terminal: `npm test`, output scrolls to "42 passing" and "21 pass". | Everything is covered by tests: 42 Hardhat tests, 29 on the contract and 13 for the agents end to end, plus 21 unit tests. | 테스트 63개 통과. |
| 10 | 2:50-3:00 | Closing card: "Tollgate. Pay per call. Trust on both sides." with the repo link. | Tollgate: pay per call, with trust on both sides. Limits for the owner, proof for the seller, refunds for the buyer. Thank you. | 호출당 결제, 양쪽 모두에 대한 신뢰. |

Timing notes: scenes 3 and 6 involve live testnet transactions. Cut the waits in the edit (speed up 2x or jump-cut), but keep each event visible for about a second. If the whole thing runs over 3:00, shorten scene 8 first.

## Before recording

- [ ] Hub running on testnet: `npm run demo` (keys file present, `deployments/hskTestnet.json` is v3). Check the terminal prints the hub URL.
- [ ] Relayer gas balance is enough for about 10 transactions (shown in "Agents & balances"). Top up from https://faucet.hsk.xyz if low. Sellers also need a little HSK for `deliver`.
- [ ] Principal has tUSD and the escrow allowance (the deploy script mints 1000 tUSD and approves the escrow). Daily limit is 5 tUSD; if the day's allowance is used up, wait for the next UTC day or redeploy.
- [ ] Browser at 1440 px width, zoom 100%, no bookmarks bar, dark/light as you like; test at http://127.0.0.1:8790.
- [ ] Clear the old ledger by reloading the page right before recording. Reload again between takes.
- [ ] Open the explorer tabs in advance: the TollEscrow address page (Contract tab) and the recorded transactions (links are in the README), as a fallback if a live run stalls.
- [ ] Terminal ready with the repo as working directory, font large, for `npm test` (takes a short while; record it once and cut the wait).
- [ ] Keep `agents/payments/hsp.ts` open in an editor tab for scene 8.
- [ ] No private keys on screen: do not open `~/.config/hsk-hackathon/` or any `.env` file, and do not show terminal environment output.
- [ ] Optional: do one dry run of the "Korean travel brief" off-camera; the first live run after a restart can be slower.

## Notes

- Each live run creates real testnet transactions (a few per scenario) and uses test HSK for gas. They are on-chain and public.
- A live testnet run overwrites that scenario's entry in `dashboard/demo-run.json`, which is what the static replay shows. If you do not want the replay changed, back it up first or record against the static replay.
- The over-limit scenario sends no transaction. In the refund scenario the buyer cancels as soon as the seller fails, so the refund is quick (the job deadline is set to 20 seconds only as a fallback for the watchdog).
- Do not run scenarios in parallel; the hub runs one at a time and answers 409 if busy.
- The token is MockUSD (tUSD), a test-only token with open mint. Say so in the narration; do not call it USDC.
