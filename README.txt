LEO BACKEND — DEPLOY GUIDE

WHAT IT IS:
The server that feeds the LEO dashboard automatically and runs the
self-optimization loop. It sits in the webhook path: every TradingView
trade lands here, LEO logs it, analyzes, runs scenarios, and (optionally)
forwards to TradersPost.

WHY IT EXISTS THIS WAY (API reality, verified):
- TradersPost has NO data API yet (waitlist only). Cannot read fills from it.
- Tradovate API (for real fills) requires a paid add-on subscription.
- So LEO's source of truth = the TradingView alert itself, which already
  contains every entry/exit. Slippage is ESTIMATED until you add Tradovate.

DATA PATH:
  TradingView V6.6 alert --> POST https://YOUR-LEO.app/hook/trade
  (LEO logs + analyzes, then forwards to TradersPost if FORWARD=true)
  OR keep execution separate: TradingView fires TWO alerts, one to LEO
  /hook/trade (telemetry) and one to TradersPost (execution). Safer.

DEPLOY (Railway or Render, ~15 min):
  1. Put leo.js, package.json in a GitHub repo (files at root).
  2. Connect repo to Railway/Render. Runtime Node, build "npm install",
     start "npm start". PAID tier (free sleeps and misses webhooks).
  3. Add a persistent disk/volume mounted at /data.
  4. Env vars:
       WEBHOOK_SECRET   = long random string (also in TradingView alert)
       DATA_DIR         = /data
       TRADERSPOST_URL  = your TradersPost webhook (only if FORWARD=true)
       FORWARD          = true  (LEO relays to TradersPost) OR leave unset
                          and run a SEPARATE TradingView alert to TradersPost
  5. Deploy -> https://YOUR-LEO.app

WIRE THE DASHBOARD:
  The LEO dashboard (artifact) polls GET /api/state for live data.
  Point it at your deployed URL.

UPGRADE PATH (Path 2 — real fills):
  Subscribe to Tradovate's API add-on, add a poller that pulls actual
  fills + balances, and LEO's slippage becomes MEASURED not estimated.
  That's the number that decides whether 5-account scaling is viable.

ENDPOINTS:
  POST /hook/trade     ingest a trade (+ optional forward)
  GET  /api/state      full state for dashboard
  POST /api/scenarios  re-run Monte Carlo on demand
  GET  /health         status

═══════════════════════════════════════════════════════════════════
LEO'S EYES — Claude in Chrome watching TradingView (no API needed)
═══════════════════════════════════════════════════════════════════
CONFIRMED: TradingView's Trading panel (connected to TPT/Tradovate)
shows REAL broker data — Account Balance, Equity, and the Orders tab
with Avg Fill Price, Qty, Side, Profit, Update Time, Position ID.
This is measured fill data on a screen you OWN and may automate.
The Tradovate API is NOT needed and NOT eligible for prop anyway.

SETUP:
1. Install Claude in Chrome (paid plans). Grant permission on
   tradingview.com only.
2. Create a scheduled task (every 10-15 min, market hours):
   "On my TradingView tab, open the Trading panel's Orders tab and
    Account summary. Read every filled order (side, qty, avg fill
    price, profit, update time, position id) and the account balance.
    POST them as JSON to https://YOUR-LEO.app/observe with
    secret=YOUR_SECRET and account=TPT-1."
3. LEO dedupes on positionId+updateTime, so repeated reads are safe.

MEASURED SLIPPAGE (the number that decides scaling):
If the agent ALSO captures the strategy's intended price (from the
alert or the chart), include it as intendedPrice per order. LEO then
computes REAL slippage = |avgFillPrice - intendedPrice|. This is the
single most valuable number — it determines whether 5-account scaling
is worth $1M or $40k. No other method on a prop account can get it.

ENDPOINTS (updated):
  POST /observe        agent's panel read -> measured fills + balance
  POST /hook/trade     direct webhook ingest (alternative)
  GET  /api/state      full state for dashboard
  POST /api/scenarios  re-run Monte Carlo
  GET  /health         status

READ-ONLY BOUNDARY: the agent only OBSERVES. Orders execute via the
deterministic Pine -> TradersPost path. The agent never places trades.
