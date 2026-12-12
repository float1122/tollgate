// Tollgate dashboard. Live mode: talks to the hub (npm run demo). Replay mode: plays recorded
// testnet runs from demo-run.json when the hub is not running (e.g. static hosting).
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const STAGE_OF = {
    "payment-required": "payment-required",
    "mandate-signed": "mandate-signed",
    "escrow-opened": "escrow-opened",
    delivered: "delivered",
    "service-response": "service-response",
    "acceptance-signed": "service-response",
    settled: "settled",
  };
  const BAD = new Set(["payment-rejected", "terms-rejected", "service-failed", "disputed", "error"]);
  const STAGES = [...document.querySelectorAll("#stages li")].map((li) => li.dataset.stage);
  const ACTOR = (a) => (a === "buyer" ? "Buyer" : a.startsWith("seller:") ? a.slice(7) : a);

  const state = { mode: "loading", cfg: null, replay: {}, jobs: new Map(), busy: false, rejectSeq: 0 };

  const short = (h) => (h && h.length > 14 ? `${h.slice(0, 8)}…${h.slice(-6)}` : h || "");
  const txUrl = (h) => (state.cfg && state.cfg.explorer ? `${state.cfg.explorer}/tx/${h}` : null);
  const addrUrl = (a) => (state.cfg && state.cfg.explorer ? `${state.cfg.explorer}/address/${a}` : null);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const link = (href, text) => {
    const a = el("a", "", text);
    if (href) {
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener";
    }
    return a;
  };

  // ---------- boot ----------
  // The hub only runs locally (npm run demo). On static hosting, skip the hub probe so the page
  // does not log a failed /api request; ?hub=1 forces the probe anywhere.
  const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
  const tryHub = () => LOOPBACK.has(location.hostname) || new URLSearchParams(location.search).has("hub");

  async function boot() {
    try {
      if (!tryHub()) throw new Error("static hosting");
      const res = await fetch("/api/config", { cache: "no-store" });
      if (!res.ok) throw new Error("no hub");
      state.cfg = await res.json();
      setMode("live");
      connectEvents();
      refreshBalances();
      setInterval(refreshBalances, 15000);
    } catch {
      try {
        state.cfg = await (await fetch("deployment.json", { cache: "no-store" })).json();
        state.replay = await (await fetch("demo-run.json", { cache: "no-store" })).json();
        setMode("replay");
      } catch {
        setMode("offline");
      }
    }
    renderConfig();
  }

  function setMode(mode) {
    state.mode = mode;
    const chip = $("mode-chip");
    chip.dataset.mode = mode;
    chip.textContent =
      mode === "live" ? "Live · testnet" : mode === "replay" ? "Replay of recorded testnet runs" : "Offline";
    if (mode === "replay") $("flow-hint").textContent = "Replaying real testnet transactions";
  }

  function renderConfig() {
    const cfg = state.cfg;
    const box = $("scenarios");
    box.textContent = "";
    if (!cfg) {
      box.append(el("p", "hint", "Start the hub with npm run demo, then reload."));
      return;
    }
    $("network-chip").textContent = cfg.chainId === 133 ? "HSK Chain testnet · 133" : `chain ${cfg.chainId}`;
    for (const sc of cfg.scenarios || []) {
      const b = el("button", "scenario");
      b.type = "button";
      b.dataset.id = sc.id;
      b.append(el("span", "scenario__title", sc.title), el("span", "scenario__go", state.mode === "live" ? "Run" : "Replay"));
      b.append(el("span", "scenario__desc", sc.description));
      b.addEventListener("click", () => start(sc.id));
      if (state.mode === "replay" && !state.replay[sc.id]) b.disabled = true;
      box.append(b);
    }
    setAddr("addr-buyer", cfg.roles.buyerAgent);
    setAddr("addr-escrow", cfg.contracts.TollEscrow);
    if (cfg.policy) $("policy").textContent = `${(+cfg.policy.maxPerCall).toFixed(2)} / call · ${(+cfg.policy.dailyLimit).toFixed(2)} / day`;
    const list = $("contracts");
    list.textContent = "";
    const rows = [
      ["TollEscrow", cfg.contracts.TollEscrow],
      ["tUSD (test-only token)", cfg.contracts.MockUSD],
      ["USDC (HSP, testnet)", cfg.contracts.USDC],
      ["Principal / relayer", cfg.roles.principal],
    ];
    for (const [label, addr] of rows) {
      if (!addr) continue;
      const li = el("li");
      li.append(el("span", "", label), link(addrUrl(addr), short(addr)));
      li.lastChild.className = "hash";
      list.append(li);
    }
    if (cfg.hsp && cfg.hsp.reason) {
      $("hsp-status").textContent = `HSP adapter wired behind the same payment interface, currently off: ${cfg.hsp.reason}. Sellers already advertise the HSP "exact" option next to the escrow option.`;
    }
  }

  function setAddr(id, addr) {
    const a = $(id);
    a.textContent = short(addr);
    const href = addrUrl(addr);
    if (href) a.href = href;
  }

  // ---------- running ----------
  async function start(id) {
    if (state.busy) return;
    setBusy(true);
    if (state.mode === "live") {
      // A network error (hub stopped) must not leave every scenario button disabled until reload.
      try {
        const res = await fetch(`/api/run?scenario=${encodeURIComponent(id)}`, { method: "POST" });
        if (!res.ok) setBusy(false);
      } catch {
        setBusy(false);
      }
      return;
    }
    const events = state.replay[id] || [];
    for (const e of events) {
      handle(e);
      await new Promise((r) => setTimeout(r, e.type === "escrow-opened" || e.type === "settled" ? 900 : 450));
    }
    setBusy(false);
  }

  function setBusy(b) {
    state.busy = b;
    document.querySelectorAll(".scenario").forEach((btn) => {
      if (state.mode === "live" || state.replay[btn.dataset.id]) btn.disabled = b;
    });
  }

  function connectEvents() {
    const es = new EventSource("/api/events");
    es.onmessage = (m) => {
      try {
        handle(JSON.parse(m.data));
      } catch {
        /* ignore malformed */
      }
    };
  }

  // ---------- rendering events ----------
  function handle(e) {
    if (e.type === "task") resetRun();
    appendEvent(e);
    updateStages(e);
    updateLedger(e);
    if (e.type === "done") {
      const out = e.data && e.data.output;
      $("result").hidden = !out;
      if (out) $("result-text").textContent = out;
      $("flow-hint").textContent = out ? "Done: paid and settled" : "Done: no paid result";
      if (state.mode === "live") setBusy(false);
    }
    if (e.type === "error" && state.mode === "live") setBusy(false);
    if (e.txHash && state.mode === "live") refreshBalances();
  }

  function resetRun() {
    $("events").textContent = "";
    $("result").hidden = true;
    STAGES.forEach((s) => stageEl(s).classList.remove("is-done", "is-active", "is-bad"));
    $("flow-hint").textContent = "Running…";
  }

  function appendEvent(e) {
    const li = el("li");
    li.dataset.type = e.type;
    const who = el("span", "who", ACTOR(e.actor));
    who.dataset.actor = e.actor;
    li.append(who, el("span", "msg", e.message));
    if (e.txHash) {
      const tx = el("span", "tx");
      tx.append("tx ", link(txUrl(e.txHash), short(e.txHash)));
      li.append(tx);
    }
    const list = $("events");
    list.append(li);
    list.scrollTop = list.scrollHeight;
  }

  const stageEl = (s) => document.querySelector(`#stages li[data-stage="${s}"]`);

  function updateStages(e) {
    if (e.type === "request") STAGES.forEach((s) => stageEl(s).classList.remove("is-done", "is-active", "is-bad"));
    const stage = STAGE_OF[e.type];
    if (stage) {
      const idx = STAGES.indexOf(stage);
      STAGES.forEach((s, i) => {
        const n = stageEl(s);
        n.classList.toggle("is-done", i < idx || (i === idx && e.type === "settled"));
        n.classList.toggle("is-active", i === idx && e.type !== "settled");
      });
    }
    if (BAD.has(e.type)) {
      const active = document.querySelector("#stages li.is-active") || stageEl(STAGES[0]);
      active.classList.remove("is-active");
      active.classList.add("is-bad");
    }
    if (e.type === "refunded") {
      document.querySelectorAll("#stages li.is-bad").forEach((n) => n.classList.remove("is-bad"));
    }
  }

  function updateLedger(e) {
    const d = e.data || {};
    if (e.type === "escrow-opened") {
      state.jobs.set(d.jobId, { id: d.jobId, seller: d.seller, amount: `${d.amount} ${d.symbol}`, status: "locked", links: [["lock", e.txHash]] });
    } else if (e.type === "payment-rejected" || e.type === "terms-rejected") {
      state.rejectSeq += 1;
      state.jobs.set(`rej-${state.rejectSeq}`, {
        id: null,
        seller: d.seller || "seller",
        amount: d.amount ? `${d.amount} ${d.symbol}` : "",
        status: "rejected",
        note: d.reason,
        links: [],
      });
    } else if (d.jobId && state.jobs.has(d.jobId)) {
      const job = state.jobs.get(d.jobId);
      const next = { delivered: "delivered", settled: "settled", refunded: "refunded", disputed: "disputed" }[e.type];
      if (next) {
        job.status = next;
        if (e.txHash) job.links.push([e.type === "delivered" ? "proof" : e.type === "settled" ? "settle" : e.type === "refunded" ? "refund" : "dispute", e.txHash]);
      }
    } else {
      return;
    }
    renderJobs();
  }

  function renderJobs() {
    const ul = $("jobs");
    ul.textContent = "";
    const jobs = [...state.jobs.values()].reverse();
    if (!jobs.length) {
      ul.append(el("li", "empty", "No calls yet."));
      return;
    }
    for (const j of jobs) {
      const li = el("li", "job");
      const top = el("div", "job__top");
      top.append(el("span", "job__name", j.seller));
      const pill = el("span", "pill", j.status);
      pill.dataset.s = j.status;
      top.append(pill);
      li.append(top);
      const meta = el("div", "job__amt", [j.amount, j.id ? `job ${short(j.id)}` : "", j.note || ""].filter(Boolean).join(" · "));
      li.append(meta);
      if (j.links.length) {
        const links = el("div", "job__links");
        for (const [label, h] of j.links) links.append(link(txUrl(h), `${label} ${short(h)}`));
        li.append(links);
      }
      ul.append(li);
    }
  }

  // ---------- balances ----------
  async function refreshBalances() {
    try {
      const b = await (await fetch("/api/balances", { cache: "no-store" })).json();
      const fmt = (v) => `${(+v).toFixed(2)} tUSD`;
      $("bal-principal").textContent = fmt(b.principal);
      $("bal-escrow").textContent = fmt(b.escrow);
      $("bal-summarize").textContent = fmt(b.summarize);
      $("bal-romanize").textContent = fmt(b.romanize);
      $("spent-today").textContent = fmt(b.spentToday);
      const limit = state.cfg && state.cfg.policy ? +state.cfg.policy.dailyLimit : 5;
      $("spent-meter").style.width = `${Math.min(100, (+b.spentToday / limit) * 100)}%`;
    } catch {
      /* hub went away; keep last values */
    }
  }

  boot();
})();
