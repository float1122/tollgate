HIGH 2 / MED 14 / LOW 26 — 읽은 파일 44/53 (미독: PNG 8개 바이너리, package-lock.json 1개)

# 클라우드 전수 감사 1212 — tollgate

- 브랜치: `audit/cloud-1212` (기준 `main` @ e749290)
- 방식: 영역 3개(컨트랙트·배포 / 에이전트 런타임 / 대시보드·서비스·스크립트)로 나눠 서브에이전트 3개가 병렬로 모든 텍스트 소스를 한 줄씩 읽음. 각 결과는 본 세션이 코드로 재확인함.
- 서브에이전트 보고서 중 `hub.ts`, `runtime.ts`, `events.ts`의 줄 번호가 실제와 달랐음. 아래 표의 줄 번호는 grep으로 다시 확인한 값임.
- 비밀값: 저장소에 키 값 없음. 키는 저장소 밖 `~/.config/hsk-hackathon/deployer.env`에서만 읽음(`scripts/env.ts:6`). 이 보고서에 값은 쓰지 않음.
- 외부 API 호출 없음. 모든 테스트는 인프로세스 Hardhat 체인과 로컬 HTTP 스텁으로 실행함.

## 고친 것 (직접 재현함. RED → 수정 → GREEN)

| # | 심각도 | 위치 | 실패 시나리오 | 수정 | 테스트 |
|---|---|---|---|---|---|
| F1 | HIGH | `agents/buyer.ts` (기존 :295-297, 결제 이후 settle) | 판매자가 온체인에는 해시 H1을 commit하고, 실제 응답은 다른 본문 B를 보내면서 헤더에 `keccak(B)`를 적음. 구매자는 B에 서명하지만 `settle`이 `ResponseMismatch`로 revert함. 예외가 `run()` 밖으로 빠져나가 분쟁이 제기되지 않고 job이 Delivered로 남음. 분쟁 창이 끝나면 판매자가 `claim()`으로 대금을 가져감. | 결제 이후 단계(6~7과 settle)를 `receiveAndSettle()`로 분리함. 어떤 예외든 `recover()`로 보내 분쟁 또는 취소로 처리함. 단, 이미 Settled면 그대로 둠. | e2e `disputes … reveals bytes that differ from its on-chain commit`. RED: `PaymentRejectedError: ResponseMismatch` |
| F2 | HIGH | `agents/buyer.ts` (기존 :274-289) | 결제 후 fetch 실패, `PAYMENT-RESPONSE` 헤더 누락(`missing x402 header`), 또는 헤더에 `extra`가 없는 경우. 예외가 그대로 던져져 cancel도 dispute도 일어나지 않고 자금이 잠긴 채 남음. | F1과 같음. `sellerSays?.extra?.`로 방어함. | e2e `disputes … omits the PAYMENT-RESPONSE header`. RED: `Error: missing x402 header` |
| F3 | MED | `contracts/TollEscrow.sol` constructor | `arbiter_ = address(0)`으로 배포하면 Disputed 상태의 job을 풀 방법이 없어 자금이 영구 잠김. | `ZeroArbiter` revert 추가 | `constructor guards: rejects a zero arbiter` |
| F4 | LOW | `contracts/TollEscrow.sol` constructor, `:211/:219`의 `deliveredAt + disputeWindow` | `disputeWindow`가 `2^64-1`에 가까우면 덧셈이 overflow로 revert함. 그러면 모든 Delivered job이 claim도 dispute도 못 하게 되어 잠김. 값이 0이면 분쟁이 사실상 불가능함. | `0 < w <= MAX_DISPUTE_WINDOW(30 days)`가 아니면 `BadDisputeWindow` revert | `rejects a dispute window that is zero or …` |
| F5 | MED | `scripts/scan-secrets.cjs:13-18` | 키 파일이 CRLF이거나 값에 따옴표가 있으면 키를 0개 파싱함. 그 상태로 `hits: 0`, exit 0이 되어 누출을 놓침. | CRLF·공백·따옴표·`export` 허용. 키 파일은 있는데 파싱된 키가 0개면 exit 2. | `agents/tests/keyfile.test.ts` (임시 git 저장소 + HOME 대체) |
| F6 | MED | `scripts/scan-secrets.cjs:21-26` | 키를 `git add`로 스테이징한 뒤 작업 트리에서 지우면 검사를 통과함. 이후 커밋하면 키가 누출됨. | `git diff --cached`도 검사 | 같은 파일 `staged but no longer in the working tree` |
| F7 | LOW | `scripts/env.ts:9-15` | F5와 같은 파싱 문제. CRLF 줄바꿈이면 배포 키를 찾지 못해 원인을 알 수 없는 `Wallet(undefined)` 오류가 남. | `parseKeyFile()` 추출, 같은 규칙 적용 | `parseKeyFile reads CRLF, quoted …` |
| F8 | MED | `agents/hub.ts:124-131` (`lib/events.ts` 이력 500개 상한) | 이력이 500개로 차면 `recent().slice(startIdx)`가 빈 배열을 돌려줌. `saveReplay`가 그 빈 배열로 `dashboard/demo-run.json`의 정상 녹화를 덮어씀(데이터 유실). | `FlowBus.record()` 리스너로 해당 실행의 이벤트만 수집 | `agents/tests/events.test.ts` |
| F9 | MED | `dashboard/app.js:128-134` | live 모드에서 `/api/run` fetch가 네트워크 오류로 reject되면 unhandled rejection이 나고 `busy`가 true로 남음. 새로고침 전까지 모든 버튼이 비활성 상태로 유지됨. | try/catch에서 `setBusy(false)` | Playwright 재현 스크립트(저장소 밖). RED `disabled:[true,true,true]` → GREEN `[false,false,false]` |
| F10 | LOW | `agents/seller.ts:134` | `PAYMENT-SIGNATURE: !!!` 같은 잘못된 헤더에 500을 반환하고 내부 파서 메시지를 노출함. | 400 `malformed PAYMENT-SIGNATURE header` | e2e `seller answers 400 …` |
| F11 | LOW | `.gitignore` | `.env.local`, `.env.production`이 무시되지 않음(`git check-ignore`로 확인). | `.env.*`, `!.env.example` 추가 | `git check-ignore`로 수정 전후 확인 |
| F12 | LOW | `agents/services/romanize.ts` (ㅎ 경계 처리) | `못하다`가 `mothada`, `깨끗하다`가 `kkaekkeuthada`로 나옴(RR로는 motada, kkaekkeutada). | 받침 소리가 t(ㅅ/ㅆ/ㅊ/ㅌ)이고 다음이 ㅎ이면 t로 처리 | services.test 신규 케이스 |
| F13 | LOW | `agents/services/summarize.ts:38` | 서로 다른 토큰이 약 20만 개를 넘으면 `Math.max(...freq.values())`가 `Maximum call stack size exceeded`로 실패함. | 반복문으로 최댓값 계산 | services.test |
| F14 | LOW | `agents/services/summarize.ts:40` | `maxSentences: -1`을 주면 `slice(0,-1)`이 되어 마지막 문장만 빼고 전부 반환함. | `Math.max(0, …)` | services.test |

참고: F3/F4는 소스 수정이라 **이미 배포된 테스트넷 컨트랙트에는 적용되지 않음**. 지시에 따라 재배포는 하지 않았음.

## 고치지 않은 것 (제안만. 삭제 제안 없음)

### MED
1. `deployments/hskTestnet.json:12,24`, `scripts/deploy.ts:47`: arbiter, principal, relayer가 같은 주소임. 구매자가 직접 분쟁을 제기하고 직접 판정할 수 있어 판매자 보호가 무력화됨. 데모용 placeholder로 명시되어 있음. 별도 arbiter 사용을 권장함.
2. `contracts/TollEscrow.sol:153`: jobId 선점이 가능함. 공격자가 mempool에서 피해자의 `openJob`을 보고 같은 `jobId`로 1 wei job을 먼저 열면 피해자 호출이 `JobExists`로 실패함. 공격자는 cancel로 예치금을 돌려받으므로 사실상 gas 비용만으로 방해할 수 있음. 키를 `(principal, agent, jobId)`로 파생하는 것을 제안함. 인터페이스가 바뀌므로 보류함.
3. `scripts/deploy.ts:10,39`: config에 `localhost` 네트워크 정의가 없어 `chainId`가 undefined가 됨. 그래서 `--network localhost`가 "Only HSK Chain testnet…" 오류를 냄. 헤더 주석에는 localhost를 지원한다고 적혀 있음. 코드를 읽어 확인했고 실행은 하지 않음. config에 `localhost: { chainId: 31337 }`를 추가하는 것을 제안함.
4. `agents/buyer.ts:419`: 결제 후 요청에 timeout이 없음. 판매자가 deliver만 하고 응답하지 않으면 구매자가 무기한 대기하고, 분쟁 창이 지나면 판매자가 claim할 수 있음. `AbortSignal.timeout`을 deadline에서 파생하는 것을 제안함(F1/F2의 recover 경로와 연결됨).
5. `agents/seller.ts:146,158`: `deliver` 가스 추정이 실패하면 NonceManager의 nonce가 이미 증가해 있어 nonce 공백이 생김. 그 뒤 해당 판매자의 모든 deliver가 정체될 수 있음. 또 `served.add`가 deliver보다 먼저 실행되어 재시도하면 409가 됨. `staticCall`을 먼저 하고 실패 시 `reset()`하는 것을 제안함. onchainEscrow.ts:94-103과 같은 방식임.
6. `agents/seller.ts:139-146`: 결제 헤더가 제출자와 묶여 있지 않음. jobId와 requestHash는 공개 이벤트에 나오므로, 요청 본문을 아는 제3자가 결과를 먼저 받아갈 수 있음.
7. `agents/hub.ts:158`: `POST /api/run`에 Origin/Host 검사가 없음. 아무 웹페이지에서나 CSRF나 DNS rebinding으로 테스트넷 결제 실행을 시작시킬 수 있음.
8. `agents/payments/onchainEscrow.ts:100`: `openJob` tx가 전송된 뒤 `wait()`만 실패해도(RPC timeout) rejected로 처리하고 복구를 시도하지 않음. 자금이 잠겼을 수 있음.
9. `agents/buyer.ts:158-186`: seller descriptor를 검증하지 않음. `price`가 없거나 `"0.05"` 형태면 `BigInt`가 throw해서 실행 전체가 실패함. 또 `resource` URL을 검증 없이 POST하므로 디렉터리 항목을 통한 SSRF가 가능함.

### LOW
- `TollEscrow.sol:321-322`: 일일 한도가 UTC 자정에 초기화되어 자정 전후로 2배까지 쓸 수 있음(의도된 동작으로 보이나 테스트 없음).
- `test/TollEscrow.test.ts:183-209`: 테스트가 UTC 자정을 걸쳐 실행되면 실패할 수 있음.
- `deploy.ts`: 실행할 때마다 `deployments/<net>.json`을 백업 없이 덮어씀.
- `verify-escrow.ts`: POST 결과(`res.ok`)를 확인하지 않음. `:20`에서 flatten stderr를 버림. `:16`의 임시 파일이 남음. `explorer`가 null이면 `null/api` 주소로 요청함.
- rebasing 토큰을 쓰면 마지막 지급이 revert될 수 있음(UNSURE).
- `hub.ts:215-219`: 손상된 demo-run.json을 조용히 버리고 덮어씀(ENOENT만 무시해야 함).
- `hub.ts:230`: `createReadStream`에 error 리스너가 없음.
- `buyer.ts`: `accepts` 항목을 검증하지 않음. 402 본문 `JSON.parse`(readTerms)의 예외를 잡지 않음. 둘 다 결제 이전 단계임.
- `runtime.ts:54-59`: 판매자·relayer 키가 deployment의 roles와 일치하는지 확인하지 않음. `:56`의 주소 비교가 대소문자를 구분함.
- `hsp.ts:46`: `Number/1e6 toFixed(2)`로 정밀도가 손실됨(현재 호출되지 않음).
- `buyer.ts:431`: `formatUnits6`가 음수 값을 깨뜨림.
- `seller.ts:60`: `served` Set이 무한히 커짐. handler가 호출당 2번 실행됨.
- `app.js:194`: `actor`가 없는 이벤트는 throw 후 삼켜짐. 그 이벤트가 `done`이면 busy가 해제되지 않음. SSE에 `onerror`가 없음.
- `app.js:221`: refund 리플레이에서 활성 단계가 없으면 첫 단계(402 terms)가 빨갛게 표시됨(일시적).
- `app.js:58-64`: deployment.json만 로드되고 demo-run.json 로드가 실패하면 버튼은 보이지만 눌러도 동작하지 않음.
- `romanize.ts`: 명사의 ㅎ 유지(북한 → Bukhan)를 처리하지 못함. 품사 정보가 필요함(UNSURE).
- `summarize.ts`: 약어("Dr.")에서 문장을 분리함. `。` 뒤에서 분리하지 못함. 악센트 문자 토큰이 잘림.
- `new-wallets.cjs:12,24`: existsSync와 write 사이에 경쟁 조건이 있음. `flag:"wx"`를 제안함.
- 문서: VIDEO-SCRIPT.md:20은 gas 잔액이 표시된다고 하지만 대시보드에는 표시되지 않음. README 레이아웃에 scan-secrets.cjs가 빠져 있음.

## 검증 결과 (수정 후)

환경 메모: 샌드박스에서 `binaries.soliditylang.org`가 차단되어(403) `hardhat test`가 HH502로 컴파일러를 받지 못함. 그래서 npm의 `solc@0.8.24` soljson을 쓰는 로컬 전용 config(`hardhat.offline.config.ts`, 커밋하지 않음)로 같은 0.8.24 컴파일러를 써서 실행함. 수정 전 기준선은 Hardhat 43개, agents 21개 통과, 타입체크 0 오류였음.

```
$ npx hardhat --config hardhat.offline.config.ts test     # exit 0
  ...
  constructor guards (audit 1212)
    ✔ rejects a zero arbiter, which would lock every disputed job forever
    ✔ rejects a dispute window that is zero or so large that deliveredAt + window overflows
  ...
    ✔ disputes (does not throw) when a delivered seller omits the PAYMENT-RESPONSE header
    ✔ disputes (does not throw) when a delivered seller reveals bytes that differ from its on-chain commit
    ✔ seller answers 400 (not 500 with a parser message) to a malformed PAYMENT-SIGNATURE header
  48 passing (1s)

$ npm run test:agents                                       # exit 0
# tests 30
# pass 30
# fail 0

$ npx tsc --noEmit                                          # exit 0 (출력 없음)

$ node scripts/scan-secrets.cjs
no key file; nothing to scan for
```
