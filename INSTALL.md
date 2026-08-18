# 🚀 Master PUMP — Complete Installation & Replication Guide

This guide is designed so that **any developer, sysadmin, or AI agent** can clone this repository on a fresh Linux VPS and replicate the entire **FOMO Smart Money & Signal Detection System** from scratch in under 10 minutes.

---

## 1. System Requirements

* **Operating System:** Ubuntu 22.04 LTS / Ubuntu 24.04 LTS (or Debian 12)
* **CPU / RAM:** 2 vCPU, 2 GB+ RAM (optimized for low-RAM profile)
* **Node.js:** `v20.x LTS`
* **Databases:** MongoDB `v7.x+`, Redis `v7.x+`
* **Process Manager:** PM2 (`npm install -g pm2`)

---

## 2. Step-by-Step Installation

### Step 1: Install OS Packages & Headless Browser Dependencies
Puppeteer requires standard Chromium rendering libraries on Linux:

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl wget git build-essential \
  ca-certificates gnupg libnss3 libatk1.0-0 libatk-bridge2.0-0 \
  libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 \
  libxfixes3 libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2
```

---

### Step 2: Install Node.js 20 LTS, MongoDB, Redis & PM2

#### 1. Install Node.js 20:
```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pm2
```

#### 2. Install MongoDB 7:
```bash
curl -fsSL https://www.mongodb.org/static/pgp/server-7.0.asc | \
  sudo gpg -o /usr/share/keyrings/mongodb-server-7.0.gpg --dearmor
echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-7.0.gpg ] https://repo.mongodb.org/apt/ubuntu jammy/mongodb-org/7.0 multiverse" | \
  sudo tee /etc/apt/sources.list.d/mongodb-org-7.0.list
sudo apt update && sudo apt install -y mongodb-org
sudo systemctl enable --now mongod
```

#### 3. Install Redis:
```bash
sudo apt install -y redis-server
sudo systemctl enable --now redis-server
```

---

### Step 3: Clone Repository & Install Dependencies

```bash
git clone https://github.com/BFTECH/Master_PUMP.git /var/www/master_pump
cd /var/www/master_pump

# Install exact npm dependencies
npm install
```

---

### Step 4: Configure Environment Variables

Create your `.env` file from the provided template:

```bash
cp .env.example .env
nano .env
```

Set the required parameters:
* `TELEGRAM_TOKEN`: Bot token from [@BotFather](https://t.me/BotFather).
* `ADMIN_ID` / `ADMIN_IDS`: Your Telegram user ID.
* `PULSE_ALERT_CHAT_ID` / `LOG_GROUP_ID`: Telegram channel or group ID where alerts are delivered (e.g. `-1003726673244`).
* `MONGO_URI`: `mongodb://127.0.0.1:27017/master_pump`
* `SOLANA_RPC_URL`, `HELIUS_RPC_URL`, `ALCHEMY_RPC_URL`: Free-tier Solana RPC keys.

---

### Step 5: Build TypeScript Project

Compile the TypeScript source code into `dist/`:

```bash
npm run build
```

---

### Step 6: Start All Services with PM2

Start all 5 microservices defined in `ecosystem.config.js`:

```bash
pm2 start ecosystem.config.js --env production
pm2 save
pm2 startup
```

---

## 3. The 5 Active Microservices

| Service Name | Entry Point | Role & Description | Heap Limit |
| :--- | :--- | :--- | :---: |
| **`fomo-scraper`** | `scripts/fomo-headless-scraper.js` | Headless scraper polling the top 80 FOMO leaderboard handles | 128 MB |
| **`fomo-resolver-api`**| `standalone_fomo_api.js` | Standalone identity resolution API on port `3005` | 128 MB |
| **`pulse-fomo`** | `dist/engines/fomo/index.js` | Convergence detector & signal alert engine | 128 MB |
| **`pulse-bot`** | `dist/bot/pulseBot.js` | Interactive Telegram bot for controls & watchlist | 96 MB |
| **`pulse-crons`** | `dist/crons/index.js` | ROI tracking, daily signal tip & classification guides | 128 MB |

---

## 4. Verification & Health Checks

Run these commands to confirm everything is operating normally:

```bash
# 1. Check all PM2 processes are online
pm2 list

# 2. Check the Resolver API health
curl -s http://localhost:3005/health
# Expected: {"status":"healthy","uptime":...}

# 3. Check logs of the scraper
pm2 logs fomo-scraper --lines 20

# 4. Check logs of the signal engine
pm2 logs pulse-fomo --lines 20
```

---

## 5. Signal Classification Hierarchy

1. 🚨 **`SUPER_MOON`** (Tier 0) — Multi-Alpha Co-Investment ($\ge 2$ Top 10 Alfa traders or 1 Top Trader + 1 Smart Money in the same token).
2. 🚀 **`MOON_TOKEN`** (Tier 1) — Early bonding curve entry ($\le \$55\text{K}$ MC) by an Alpha Trader.
3. 👥 **`CONVERGENCE`** (Tier 2) — Multi-buyer organic convergence.
4. 🧠 **`SMART_MONEY`** (Tier 3) — Solo entry from high track-record wallet.
5. ⚡ **`FOMO`** (Tier 4) — Standard leaderboard entry strictly capped at $\le \$65\text{K}$ MC.

---

## 6. Useful Operations Commands

```bash
# View real-time logs
pm2 logs

# Restart all services
pm2 restart all

# Stop services
pm2 stop all
```
