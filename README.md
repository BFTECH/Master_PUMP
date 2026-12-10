# 🚀 Master PUMP — FOMO Smart Money Signal & Copy-Trading Engine

Master PUMP is a high-performance, real-time signal detection engine for Solana tokens. It tracks the **Top 80 FOMO Traders & Alpha Whales**, monitors their first BUY entries in real time, classifies momentum via multi-tier convergence heuristics, and dispatches rich visual alerts to Telegram.

---

## ⚡ Key Features

* **Multi-Alpha Co-Investment Detection (`SUPER_MOON`):** Detects when $\ge 2$ Top 10 Alfa traders co-invest in the same token (backtested 68.4% Win Rate $\ge 2\text{x}$, +3.6x to +17x momentum).
* **Early Precursor Alerts (`ALPHA 1`):** Flags solo entries from Top 10 Alfa traders before the second buyer confirms, allowing entry at the absolute price floor ($15K - $45K MC).
* **Bonding Curve Protection:** Strict Market Cap ceiling filter ($\le \$65,000$ MC) on standard FOMO signals to eliminate 100% of late Raydium exit liquidity traps.
* **First Buy Guarantee:** Zero spam or re-buys; only the first observed buy of a `(trader, token)` pair feeds the signal engine.
* **Low-RAM VPS Optimization:** Engineered for lightweight execution under strict PM2 heap limits (96MB - 128MB).
* **Free-Tier Solana RPC Resilient:** Protected by `RpcPoolManager` with token-bucket rate limiting and quarantine cooldowns.

---

## 🏗️ Architecture & Pipeline Flow

```
┌────────────────────────┐
│  fomo-headless-scraper │ ──► Optional manual scraper (disabled by default)
└───────────┬────────────┘
            │ Swaps feed
            ▼
┌────────────────────────┐
│   fomo-resolver-api    │ ──► Resolves FOMO handle ➔ Solana wallet address (Port 3005)
└───────────┬────────────┘
            │ Resolved BUYs
            ▼
┌────────────────────────┐
│       pulse-fomo       │ ──► FomoFeedSignalSource ➔ ConvergenceDetector ➔ FomoAlertService
└───────────┬────────────┘
            │ Telegram Signals
            ▼
┌────────────────────────┐
│       pulse-bot        │ ──► Interactive Telegram bot, watchlist management, controls
└────────────────────────┘
            ▲
            │ Daily Guides & ROI Tracking
┌────────────────────────┐
│      pulse-crons       │ ──► SignalClassesGuideCron, DailySignalTipCron, ROI Tracker
└────────────────────────┘
```

---

## 📊 Signal Classification Hierarchy

| Tier | Class | Description | Optimal Exit | Risk |
| :---: | :--- | :--- | :---: | :---: |
| 🚨 **0** | **`SUPER_MOON`** | Co-inversión de $\ge 2$ Top Traders Alfa o 1 Alfa + 1 Smart Money | 15 - 45 min | Medio |
| 🚀 **1** | **`MOON_TOKEN`** | Entrada en curva temprana ($\le \$55\text{K}$ MC) por Trader Alfa / Smart Money | 10 - 25 min | Medio |
| 👥 **2** | **`CONVERGENCE`** | Múltiples billeteras de la lista entrando al mismo token (FOMO orgánico) | 5 - 15 min | Medio |
| 🧠 **3** | **`SMART_MONEY`** | Compra solitaria respaldada por alto track-record histórico | 15 - 45 min | Medio |
| ⚡ **4** | **`FOMO`** | Entrada estándar en curva Pump.fun pura ($\le \$65\text{K}$ MC) | 5 - 10 min | Alto |

---

## 🛠️ Quick Installation & Setup

For complete, step-by-step instructions from a fresh VPS to full production, see the [Installation Guide (INSTALL.md)](INSTALL.md).

### Quick Start

For a fresh VPS, follow [INSTALL.md](INSTALL.md).

Production deployment is handled by GitHub Actions:
- Pushes to main trigger typechecking and tests.
- GitHub Actions builds the TypeScript project.
- The workflow deploys the build to the configured VPS.
- The VPS must already have its .env file and runtime dependencies configured.

The initial VPS provisioning and environment configuration are manual steps.
---

## 🔍 Verification & Logs

```bash
# Check PM2 application status
pm2 list

# Check live signal engine logs
pm2 logs pulse-fomo

# The headless scraper is not a PM2 service.
# Run manually when needed: node scripts/fomo-headless-scraper.js --once
```

---

## 📄 License & Ownership
Copyright © 2026 Master PUMP / BFTECH. All rights reserved.
