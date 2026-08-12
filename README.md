# Master PUMP — FOMO Smart Money Monitoring Bot

Master PUMP monitors verified FOMO trader wallets ("smart money") on Solana, detects their BUY activity in real time, and sends Telegram alerts with buy signals. It also resolves FOMO profile handles → wallet addresses, manages a watchlist, and persists a buy-event ledger for observability.

> **Note:** This README reflects the CURRENT (FOMO-centric) architecture. The legacy ML scoring engine (V3.1, `engines/alpha`, ONNX inference) has been removed; its remnants remain as `*.legacy` files and training scripts under `scratch/`.

---

## 1. Architecture (PM2 processes)

```
[ PumpPortal / PumpDev WS  +  Multi-DEX polling ]
                    │
                    ▼
              pulse-ingestion ─────► Event Lake (MongoDB) + BullMQ queues
                    │
   ┌────────────────┼───────────────────┐
   ▼                ▼                   ▼
pulse-workers   pulse-crons        pulse-fomo
(BullMQ: token  (ROI tracker,     (monitors FOMO wallets,
 analysis,      daily winners,     detects BUYs, alerts)
 alerts)        bonding curve)
   │                                    │
   └──────────────► pulse-bot ◄─────────┘     (Telegram bot)
                        ▲
                        │
              fomo-resolver-api (port 3005)
              (resolves handles → wallets)
```

| Process | Entry point | Role |
|---|---|---|
| `pulse-ingestion` | `src/ingestion/index.ts` | Dual WS ingestion (PumpPortal + PumpDev) + multi-DEX polling; writes Event Lake; discovers candidate wallets |
| `pulse-workers` | `src/queue/index.ts` | BullMQ workers: token analysis, alerts, wallet profile updates |
| `pulse-crons` | `src/crons/index.ts` | Scheduled tasks: ROI tracker, observability, daily winners, bonding curve |
| `pulse-fomo` | `src/engines/fomo/index.ts` | Monitors verified FOMO wallets; detects BUYs and alerts |
| `pulse-bot` | `src/bot/pulseBot.ts` | Telegram bot |
| `fomo-resolver-api` | `standalone_fomo_api.js` | HTTP API (port 3005) for FOMO identity resolution |

---

## 2. Directory layout

```
src/
├── ingestion/             # WS clients (PumpPortalClient, PumpDevClient), DexPollingClient, EventLakeCollector, HybridRequestManager
├── engines/
│   ├── fomo/              # CORE: FomoWalletMonitor, identity resolver, watchlist, buy detector, alert service
│   ├── smartMoney/        # ConvergenceDetector, FomoScanClient, WalletReputation, WalletIntelligence, FomoEnrichmentService
│   ├── discovery/         # OnChainDiscoverySource, FomoDiscoverySource
│   ├── tokenAnalyzer/     # TokenAnalyzer, MetricsCollector
│   ├── tradeReconstruction/ # TradeReconstructionEngine
│   ├── validation/        # OnChainValidator
│   ├── pollingScheduler/  # PollingScheduler
│   ├── reputation/        # WalletQualityEngine
│   ├── risk/              # *.legacy (retired)
│   └── SignalEngine.ts
├── models/                # SmartWallet, FomoWatchlist, FomoIdentity, FomoBuyRecord, WalletProfile, ImmutableEvent, ...
├── queue/                 # BullMQ queues + workers
├── crons/                 # scheduled tasks
├── bot/                   # Telegram bot + handlers + middleware
├── providers/             # RPC providers (Helius, Alchemy, ValidationCloud, SolanaTracker, RpcPoolManager)
├── shared/                # config, logger, metrics, HealthMonitor, memMonitor, cache
└── utils/                 # allocationEngine, distributedEntryEngine, rpcRateLimiter, db, ...
```

---

## 3. Core pipeline flow

1. **Ingestion** (`pulse-ingestion`) subscribes to new pump.fun tokens and to "smart money" wallets (ELITE/TRUSTED) via PumpPortal/PumpDev, plus multi-DEX polling (Meteora, Raydium, Orca).
2. **Event Lake** — every `NEW_TOKEN`, `TRADE`, and `MIGRATION` event is persisted immutably to MongoDB.
3. **Discovery** — `OnChainDiscoverySource` analyzes trades to discover/update candidate wallets, feeding `SmartWallet` and `ConvergenceDetector`.
4. **FOMO monitor** (`pulse-fomo`) watches verified FOMO wallets. On a detected BUY (`StrictBuyDetector` + `TransactionDeduplicator`), it:
   a. sends a Telegram alert (`FomoAlertService`);
   b. feeds the main convergence pipeline (`ConvergenceDetector`);
   c. persists the event to the buy-event ledger (`FomoBuyRecord`).
5. **Identity resolution** (`fomo-resolver-api`) resolves watchlist handles → wallet addresses (browser-assisted) and registers them as `SmartWallet`.
6. **Bot** (`pulse-bot`) manages the watchlist (view/add/remove handles) and delivers alerts.

---

## 4. Retired components (legacy)

The original ML engine (V3.1) has been **removed**. No longer present:

- `src/engines/alpha/` (`AlphaScoreEngine`, `ONNXInferenceEngine`, `TimeSeriesFeatureExtractor`, `OrderFlowImbalanceAnalyzer`, `ExecutionEngine`)
- JSON decision-tree model weights
- `*.legacy` files (`RiskEngine.legacy`, `SmartMoneyEngine.legacy`, `RugDetectors.legacy`, `WalletScorer.legacy`, …)

Kept only as reference (not executed):

- Training scripts in `scratch/` (`train_v3_1_ensemble.py`, `retrain_pipeline.py`, `train_xgboost_explainer.py`)

---

## 5. Deploy & Operations (Production)

> ⚠️ **One folder = source of truth.** `/root/workspace/master_pump` is both the git repo and the production folder. `/var/www/master_pump` is just a symlink to it (`/var/www/master_pump -> /root/workspace/master_pump`). **Never edit `/var/www` directly** — it resolves to the repo, but edits there bypass git.

### Standard deploy flow (build → restart → commit)

```bash
cd /root/workspace/master_pump

# 1. Build (src/ → dist/)
npx tsc

# 2. Restart the affected processes (reloads the freshly compiled dist/)
pm2 restart pulse-bot          # Telegram bot
pm2 restart pulse-fomo         # FOMO monitor
pm2 restart pulse-ingestion    # event ingestion
pm2 restart pulse-workers      # job queue
pm2 restart pulse-crons        # crons

# 3. Version the code (NEVER dist/, .env or scratch/)
git add -A
git commit -m "fix(...): description"
git push origin main           # → github.com/BFTECH/Master_PUMP
```

### PM2 processes (reference)

| Process | Entry point | Role |
|---|---|---|
| `fomo-resolver-api` | `standalone_fomo_api.js` | FOMO identity resolver (serves port **3005**; NOT in `ecosystem.config.js`) |
| `pulse-fomo` | `dist/engines/fomo/index.js` | FOMO wallet monitor |
| `pulse-bot` | `dist/bot/pulseBot.js` | Telegram bot |
| `pulse-ingestion` | `dist/ingestion/index.js` | Event ingestion |
| `pulse-workers` | `dist/queue/index.js` | Job queue |
| `pulse-crons` | `dist/crons/index.js` | Scheduled tasks |

### Golden rules (to avoid desync)

| Rule | Why |
|---|---|
| `dist/` is gitignored | It's build output; regenerated by `npx tsc`. Never commit it. |
| `.env` is gitignored | Holds secrets (MONGO_URI, tokens, RPCs). Lives on disk only. |
| `scratch/`, `*.txt`, `check_*.js`, `find_*.js`, `query_db.js` are gitignored | Exploration/audit scripts, not project code. |
| To change `node_args`/`max_memory_restart` use `pm2 delete` + `pm2 start ecosystem.config.js --only <app>` | `pm2 restart` does NOT re-read `node_args` from the ecosystem file. |
| Restart the resolver API separately: `pm2 restart fomo-resolver-api` | It's not declared in `ecosystem.config.js`. |

### Quick post-deploy verification

```bash
pm2 list                          # all online, 0 recent restarts
pm2 logs pulse-fomo --lines 20     # no startup errors
curl -s http://localhost:3005/health   # resolver API OK
```
