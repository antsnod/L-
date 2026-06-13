// ═══════════════════════════════════════════════════════════════════
//  LEO — BACKEND ENGINE v1
//  The self-bettering trade intelligence layer for B.T.M. / TPT $150K
//
//  DATA PATH (confirmed against TradersPost + Tradovate API reality):
//    TradingView V6.6 alert  ──┬──►  POST /hook/trade   (LEO logs it)
//                              └──►  TradersPost webhook (executes it)
//    One TradingView alert, TWO urls via TradersPost's multi-destination,
//    OR LEO forwards to TradersPost itself (set FORWARD=true).
//
//    LEO is the source of truth because the STRATEGY is the source of
//    truth — every entry/exit it logs is the real signal. Slippage is
//    ESTIMATED here; swap in Tradovate API (Path 2) for measured fills.
//
//  SELF-OPTIMIZATION: after every trade, LEO recomputes rolling stats,
//  runs Monte-Carlo scenarios on its OWN live distribution, detects
//  drift vs the V6.6 backtest baseline, and writes recommendations.
//  It does NOT change live trading (that stays deterministic in Pine) —
//  it produces validated proposals for the weekly review.
//
//  Run:  npm i express && node leo.js
//  Env:  WEBHOOK_SECRET, TRADERSPOST_URL (optional), DATA_DIR (optional)
//  Deploy: Railway/Render, paid tier (no sleep), persistent disk at /data
// ═══════════════════════════════════════════════════════════════════

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const DATA_DIR = process.env.DATA_DIR || __dirname;
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const CFG = {
  PORT: process.env.PORT || 3000,
  SECRET: process.env.WEBHOOK_SECRET || "CHANGE_ME",
  TRADERSPOST_URL: process.env.TRADERSPOST_URL || "",
  FORWARD: process.env.FORWARD === "true",          // LEO forwards to TradersPost
  PV: 20,                                            // $/point NQ
  FLOOR_DD: 4500, START: 150000,                     // TPT $150K (verified)
  TRADES: path.join(DATA_DIR, "leo_trades.jsonl"),
  STATE: path.join(DATA_DIR, "leo_state.json"),
  BASELINE: {                                        // V6.6 backtest, the reference
    winRate: 69.4, profitFactor: 1.863, avgWinPts: 6.3, avgLossPts: 8,
  },
};

let trades = [];
let state = { accounts: {}, lastScenario: null, recommendations: [] };

function load() {
  try { trades = fs.readFileSync(CFG.TRADES, "utf8").split("\n").filter(Boolean).map(JSON.parse); } catch (_) {}
  try { state = { ...state, ...JSON.parse(fs.readFileSync(CFG.STATE)) }; } catch (_) {}
}
function saveState() { fs.writeFileSync(CFG.STATE, JSON.stringify(state, null, 2)); }
function appendTrade(t) { fs.appendFileSync(CFG.TRADES, JSON.stringify(t) + "\n"); trades.push(t); }
load();

// ════════════════════════ ACCOUNT FLOOR MATH (verified TPT) ════════════════════════
function recomputeAccounts() {
  const acc = {};
  const sorted = [...trades].sort((a, b) => (a.ts || 0) - (b.ts || 0));
  for (const t of sorted) {
    const id = t.account || "TPT-1";
    if (!acc[id]) acc[id] = { balance: CFG.START, peak: CFG.START, trades: 0, pnl: 0 };
    acc[id].balance += t.pnl;
    acc[id].peak = Math.max(acc[id].peak, acc[id].balance);
    acc[id].trades++; acc[id].pnl += t.pnl;
  }
  for (const id of Object.keys(acc)) {
    const a = acc[id];
    a.floor = Math.min(a.peak - CFG.FLOOR_DD, CFG.START);
    a.buffer = a.balance - a.floor;
    a.locked = (a.peak - CFG.FLOOR_DD) >= CFG.START;
    a.alive = a.buffer > 0;
  }
  state.accounts = acc;
  return acc;
}

// ════════════════════════ STATS ════════════════════════
function stats(list) {
  if (!list.length) return null;
  const w = list.filter(t => t.pnl > 0), l = list.filter(t => t.pnl < 0);
  const gp = w.reduce((s, t) => s + t.pnl, 0), gl = Math.abs(l.reduce((s, t) => s + t.pnl, 0));
  const slips = list.filter(t => t.slip != null).map(t => t.slip);
  return {
    n: list.length,
    net: +list.reduce((s, t) => s + t.pnl, 0).toFixed(0),
    winRate: +(w.length / list.length * 100).toFixed(1),
    profitFactor: gl > 0 ? +(gp / gl).toFixed(2) : null,
    avgWin: w.length ? +(gp / w.length).toFixed(0) : 0,
    avgLoss: l.length ? +(-gl / l.length).toFixed(0) : 0,
    avgSlip: slips.length ? +(slips.reduce((a, b) => a + b, 0) / slips.length).toFixed(2) : null,
  };
}

// ════════════════════════ SCENARIO ENGINE (the self-bettering core) ════════════════════════
// Monte-Carlo on LEO's OWN live distribution. Answers: given how the
// system is ACTUALLY filling live, what's P(pass eval), P(hit floor),
// and expected extraction — recomputed after every trade.
function runScenarios(sims = 3000, horizonDays = 20) {
  if (trades.length < 25) return { ready: false, need: 25 - trades.length };
  const pnls = trades.map(t => t.pnl);
  const days = new Set(trades.map(t => new Date(t.ts).toDateString())).size || 1;
  const perDay = Math.max(1, Math.round(trades.length / days));
  let pass = 0, dead = 0, extractionSum = 0;
  for (let s = 0; s < sims; s++) {
    let eq = 0, peak = 0, ended = false, passed = false;
    for (let d = 0; d < horizonDays && !ended && !passed; d++) {
      for (let k = 0; k < perDay; k++) {
        eq += pnls[Math.floor(Math.random() * pnls.length)];
        peak = Math.max(peak, eq);
        if (eq - peak <= -CFG.FLOOR_DD) { dead = true; ended = true; break; }
        if (eq >= 9000) { passed = true; break; }   // $150K eval target
      }
    }
    if (passed) pass++;
    if (ended && eq - peak <= -CFG.FLOOR_DD) {} // counted in dead
    extractionSum += Math.max(0, eq);
  }
  return {
    ready: true, sims,
    pPassEval: +(pass / sims * 100).toFixed(1),
    pHitFloor: +(dead / sims * 100).toFixed(1),
    expectedExtraction: +(extractionSum / sims).toFixed(0),
    asOf: new Date().toISOString(),
  };
}

// ════════════════════════ SELF-ANALYSIS (drift + leak detection) ════════════════════════
function analyze() {
  const recs = [];
  const all = stats(trades);
  if (!all) return recs;
  const recent = stats(trades.slice(-30));

  // Slippage drift — the number that decides everything
  if (recent && recent.avgSlip != null) {
    if (recent.avgSlip > 1.5)
      recs.push({ sev: "danger", msg: `Live slippage averaging ${recent.avgSlip}pts over last 30 trades. At 65k-trade scale this is the dominant cost. Reduce size in fast conditions or investigate fills before scaling accounts.` });
    else if (recent.avgSlip <= 1.0)
      recs.push({ sev: "ok", msg: `Slippage ${recent.avgSlip}pts — backtest edge surviving live execution. Scaling is viable.` });
  }
  // Win-rate drift vs V6.6 baseline
  if (all.n >= 30) {
    const drift = CFG.BASELINE.winRate - all.winRate;
    if (drift > 12)
      recs.push({ sev: "warn", msg: `Win rate ${all.winRate}% vs ${CFG.BASELINE.winRate}% backtest — ${drift.toFixed(0)}pt gap. Either fills are degrading the edge or market regime shifted. Flag for review.` });
    else if (all.winRate >= 63)
      recs.push({ sev: "ok", msg: `Win rate ${all.winRate}% tracking the ${CFG.BASELINE.winRate}% baseline.` });
  }
  // Reversal leak (the known V6.6 weakness)
  const rev = trades.filter(t => (t.reason || "").toLowerCase().includes("reversal"));
  if (rev.length >= 5) {
    const rp = rev.reduce((s, t) => s + t.pnl, 0);
    if (rp < 0) recs.push({ sev: "info", msg: `Reversal exits net $${rp} over ${rev.length} trades — the backtest leak is live. Profit-take exit is the validated next optimization.` });
  }
  // Account floor proximity
  const acc = recomputeAccounts();
  for (const [id, a] of Object.entries(acc)) {
    if (!a.alive) recs.push({ sev: "danger", msg: `${id} is blown (buffer $${a.buffer}). Halt this account.` });
    else if (a.buffer < 1500 && !a.locked) recs.push({ sev: "warn", msg: `${id} buffer $${a.buffer} — danger zone. Drop to 1 contract until lock or recovery.` });
  }
  if (!recs.length) recs.push({ sev: "ok", msg: `${all.n} trades, all accounts above floor. Nothing flagged.` });
  state.recommendations = recs;
  return recs;
}

// ════════════════════════ SERVER ════════════════════════
const app = express();
app.use(express.json());
function authed(b) {
  return b.secret && crypto.timingSafeEqual(
    Buffer.from(String(b.secret).padEnd(64).slice(0, 64)),
    Buffer.from(String(CFG.SECRET).padEnd(64).slice(0, 64)));
}

// TRADE INGEST — TradingView alert lands here (and optionally forwards to TradersPost)
app.post("/hook/trade", async (req, res) => {
  const a = req.body || {};
  if (!authed(a)) return res.status(401).json({ ok: false });
  delete a.secret;

  // Expected payload from V6.6 alert_message (or a fills-mirror alert):
  // { account, event:"entry"|"exit", dir, qty, price, reason, slip?, mfe?, mae? }
  if (a.event === "exit" || a.pnl != null) {
    const t = {
      ts: Date.now(), account: a.account || "TPT-1", dir: a.dir,
      qty: a.qty || 1, entryPrice: a.entryPrice, exitPrice: a.price ?? a.exitPrice,
      pnl: a.pnl != null ? Number(a.pnl) : null,
      slip: a.slip != null ? Number(a.slip) : null,
      mfe: a.mfe != null ? Number(a.mfe) : null, mae: a.mae != null ? Number(a.mae) : null,
      reason: a.reason || a.exitReason || null,
    };
    if (t.pnl != null) { appendTrade(t); analyze(); state.lastScenario = runScenarios(); saveState(); }
  }

  if (CFG.FORWARD && CFG.TRADERSPOST_URL) {
    try { await fetch(CFG.TRADERSPOST_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(a) }); } catch (_) {}
  }
  res.json({ ok: true });
});

// ════════════════════════ /observe — LEO'S EYES ════════════════════════
// The Chrome agent reads TradingView's Trading panel (Orders tab + balance)
// and POSTs what it sees here. LEO reconciles observed fills into trades,
// computes REAL slippage (observed fill price vs strategy intended price),
// and updates the true account balance from the panel's Account Balance line.
//
// Expected payload from the agent's read:
// {
//   secret, account, accountBalance, equity,
//   orders: [ { side:"Buy"|"Sell", qty, avgFillPrice, profit, updateTime, positionId, intendedPrice? } ]
// }
// LEO dedupes on positionId+updateTime so repeated reads don't double-count.
let seenFills = new Set();
try { const r = fs.readFileSync(path.join(DATA_DIR, "leo_seen.json")); seenFills = new Set(JSON.parse(r)); } catch (_) {}

app.post("/observe", (req, res) => {
  const b = req.body || {};
  if (!authed(b)) return res.status(401).json({ ok: false });
  const acct = b.account || "TPT-1";
  let added = 0;

  // True balance from the panel overrides computed (panel is broker truth)
  if (b.accountBalance != null) {
    if (!state.observed) state.observed = {};
    state.observed[acct] = { balance: Number(b.accountBalance), equity: Number(b.equity ?? b.accountBalance), at: Date.now() };
  }

  for (const o of (b.orders || [])) {
    const key = `${o.positionId || ""}:${o.updateTime || ""}:${o.avgFillPrice}`;
    if (seenFills.has(key)) continue;        // already counted this fill
    seenFills.add(key);
    // Each observed CLOSING fill with a profit is a completed trade
    if (o.profit != null && o.profit !== "" && o.profit !== "0.00") {
      const slip = (o.intendedPrice != null && o.avgFillPrice != null)
        ? Math.abs(Number(o.avgFillPrice) - Number(o.intendedPrice))
        : null;  // MEASURED slippage when the agent also captured the alert price
      const t = {
        ts: o.updateTime ? Date.parse(o.updateTime) || Date.now() : Date.now(),
        account: acct, dir: /sell/i.test(o.side) ? "Short" : "Long",
        qty: Number(o.qty) || 1, exitPrice: Number(o.avgFillPrice),
        pnl: Number(o.profit), slip, source: "observed",
      };
      appendTrade(t); added++;
    }
  }
  if (added) {
    fs.writeFileSync(path.join(DATA_DIR, "leo_seen.json"), JSON.stringify([...seenFills].slice(-5000)));
    analyze(); state.lastScenario = runScenarios(); saveState();
  }
  res.json({ ok: true, observed: added, balance: b.accountBalance ?? null });
});

// FULL STATE for the LEO dashboard to poll
app.get("/api/state", (_req, res) => {
  const acc = recomputeAccounts();
  res.json({
    accounts: acc,
    allTime: stats(trades),
    today: stats(trades.filter(t => new Date(t.ts).toDateString() === new Date().toDateString())),
    recent: trades.slice(-25).reverse(),
    scenario: state.lastScenario || runScenarios(),
    recommendations: state.recommendations.length ? state.recommendations : analyze(),
    baseline: CFG.BASELINE,
  });
});

// On-demand scenario run (e.g. dashboard "re-run scenarios" button)
app.post("/api/scenarios", (req, res) => {
  if (!authed(req.body || {})) return res.status(401).json({ ok: false });
  state.lastScenario = runScenarios(req.body.sims || 3000, req.body.days || 20);
  saveState();
  res.json(state.lastScenario);
});

app.get("/health", (_req, res) => res.json({ ok: true, trades: trades.length, accounts: Object.keys(state.accounts).length }));

app.listen(CFG.PORT, () => {
  console.log(`LEO engine on :${CFG.PORT} | ${trades.length} trades loaded`);
  console.log(`Ingest: POST /hook/trade | Dashboard feed: GET /api/state`);
  console.log(`Forwarding to TradersPost: ${CFG.FORWARD ? "ON" : "OFF (set FORWARD=true)"}`);
});
