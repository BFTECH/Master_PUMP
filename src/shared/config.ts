import dotenv from 'dotenv';
dotenv.config();

// ─── GLOBAL THROTTLING CONSTANTS ─────────────────────────────────────────────
// These are intentionally module-level constants (not in the config object) so
// they can be imported independently without circular deps.

/** Minimum ms between full heavy-analysis cycles for the SAME token. */
export const TOKEN_ANALYSIS_COOLDOWN_MS = 60_000;

/** Maximum concurrent heavy-analysis operations across all tokens. */
export const MAX_CONCURRENT_HEAVY_ANALYSIS = 3;

/** Status-based reanalysis intervals (ms). */
export const POLLING_INTERVAL_HIGH   = 60_000;   // high-conviction candidate
export const POLLING_INTERVAL_MEDIUM = 120_000;  // promising
export const POLLING_INTERVAL_LOW    = 300_000;  // candidate

/** Candidate filter thresholds — tokens below these are discarded early. */
export const CANDIDATE_MIN_BUY_COUNT  = 1;   // Lowered to 1 to increase token analysis flow
export const CANDIDATE_MIN_HOLDERS    = 1;   // minimum distinct holders
export const CANDIDATE_MIN_MARKETCAP  = 0;   // USD — set to 0 to keep all, raise to filter

/** Deduplication window for newly detected tokens (ms). */
export const TOKEN_SEEN_DEDUP_TTL_MS = 5 * 60 * 1000; // 5 minutes

// ─────────────────────────────────────────────────────────────────────────────

export const config = {
  // Database & Redis
  mongoUri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump',
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',

  // RPC Rate Limiter (Token Bucket)
  rpcMaxTokens: parseInt(process.env.RPC_MAX_TOKENS || '5', 10),
  rpcRefillRate: parseFloat(process.env.RPC_REFILL_RATE || '1.5'),

  // RPC request timeouts (ms). The per-connection fetch wrapper aborts requests
  // past the ceiling; heavy analysis/parsing tiers get a longer deadline than
  // light balance/slot calls. Configurable via RPC_TIMEOUT_MS / RPC_TIMEOUT_ANALYSIS_MS.
  rpcTimeoutMs: parseInt(process.env.RPC_TIMEOUT_MS || '10000', 10),
  rpcTimeoutAnalysisMs: parseInt(process.env.RPC_TIMEOUT_ANALYSIS_MS || '20000', 10),

  // Telegram
  telegramToken: process.env.TELEGRAM_TOKEN || '',
  adminIds: (process.env.ADMIN_IDS || process.env.ADMIN_ID || '')
    .split(',')
    .map(id => id.trim())
    .filter(Boolean)
    .map(id => parseInt(id, 10)),
  pulseAlertChatId: process.env.PULSE_ALERT_CHAT_ID || process.env.LOG_GROUP_ID || '',
  fomoFreeChatId: process.env.FOMO_FREE_CHAT_ID || '-5432865715',

  // Signal classes showcased in the public FREE channel (the funnel's proof that
  // the system works). Everything NOT listed here is VIP-only.
  //
  // DECIDED ON MEASURED DATA (2026-09-15), replacing the earlier conviction pick
  // (SUPER_MOON, MOON_TOKEN, SMART_MONEY).
  //
  // 1. SUPER_MOON was REMOVED: it has never fired. 0 signals in 30 days / 1730
  //    tokens. Top Traders appeared in only 7 of those tokens and ALWAYS alone,
  //    while SUPER_MOON needs >= 2 Top Traders, or 1 Top Trader + 1 other
  //    smart-money wallet, inside the same 5-min window. It showcased nothing.
  // 2. FOMO was REJECTED: it is by far the highest-volume class (186-294 signals
  //    per 7d) and its ranking is the least stable between windows (39.7% over 7d
  //    vs 80.3% over 30d, i.e. dominated by the recency-biased resolved sample).
  //    Routing it to FREE would leave PRO almost nothing exclusive to sell.
  // 3. MOON_TOKEN is KEPT because the MC floor fixed what made it bad: at $20k it
  //    is 25 signals/7d at 60.0% WR peak>0 with a POSITIVE median (+10%), against
  //    27.4% / -15% with the gate off.
  // 4. SMART_MONEY is KEPT: best-supported strong class (70% over 7d / 10 resolved;
  //    84.6% over 30d / 26 resolved).
  // 5. FOMO_SMART_MONEY is ADDED as the third: strongest average ROI of the small
  //    classes (+112..155%) though the sample is still thin (4-8 tokens).
  //
  // CAVEAT kept honest: the exit-rule WR (TP +50% / SL -30% / 60m) is only now
  // accumulating samples, so this set is the best defensible choice today, not a
  // settled one. Re-read the class report once the rule has real sample.
  fomoFreeSignalClasses: (process.env.FOMO_FREE_CLASSES || 'MOON_TOKEN,SMART_MONEY,FOMO_SMART_MONEY')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean),

  // MOON_TOKEN floor gate (USD market cap). MOON_TOKEN is by far the highest-volume
  // class and the worst performer, because its "authority buyer" leg filters nothing
  // (49 of the 50 monitored wallets are ELITE/TRUSTED). Buyer count, reputation mix
  // and conviction separated nothing either (24-29%, 27-29%, 15-33%), so market cap
  // is the ONLY knob with a measured effect.
  //
  // Measured 2026-09-15 (7d, BOTH signal paths, production report logic):
  //   floor     MOON n  MOON WR  MOON med   TOTAL  global WR  TP2+50%
  //   $0 (off)     401     27.4%     -15%     754      31.3%      17%
  //   $5k          260     24.2%     -28%     613      30.7%      18%
  //   $10k          85     38.8%     -12%     438      38.9%      23%
  //   $15k          42     47.6%       0%     395      40.4%      24%
  //   $20k          25     60.0%     +10%     378      41.2%      25%   <- peak
  //   $25k          18     55.6%      +2%     371      40.3%      24%
  //   $35k          11     45.5%       0%     364      39.3%      23%
  // $20k is the peak on both metrics AND where the median turns positive. Note $5k
  // is WORSE than leaving it off: the $0-5k band wins 33.6% vs 18.9% at $5k-10k, so
  // a $5k floor only removes the better half.
  //
  // LIVE CORRECTION ($20k -> $10k): that curve is a HISTORICAL ROI SELECTION, and it
  // over-fits. In production MOON_TOKEN is essentially the ONLY class that reaches
  // the channel (SMART_MONEY solos are held by CONVERGENCE_HOLD, FOMO is rare), and
  // the live MC distribution of MOON buys sits at $5k-$17k. A $20k floor therefore
  // did not "tighten" the channel, it turned it off: 37 min with 0 alerts while buys
  // kept being detected. At $10k the flow returns (~1 alert / 4 min, matching the
  // pre-floor rate) and the worst measured band ($5k-10k, 18.9% WR) is still cut.
  // Do NOT read the table above as a live forecast: any floor high enough to move
  // the WR also empties the channel. Reversible with FOMO_MOON_MIN_MC=<usd>.
  //
  // NOTE: this SUPPRESSES the signal (return, like the ceiling gates) instead of
  // relabelling it — relabelling would only move the same losing trades to another
  // class and leave the product unchanged.
  fomoMoonMinMc: Math.max(0, parseInt(process.env.FOMO_MOON_MIN_MC ?? '10000', 10) || 0),

  // Highest transaction version we are willing to ask the RPC for.
  //
  // Why this exists: Solana now produces version-1 transactions. Pinning
  // `maxSupportedTransactionVersion: 0` makes every RPC reject them with
  // "Transaction version (1) is not supported by the requesting client", which
  // (a) burns the whole parse budget (807 "All attempts exhausted" in one log run),
  // (b) quarantines the endpoints and takes the parsing tier down, and (c) makes
  // getParsedTransaction return false, which leaves the wallet watermark behind —
  // so a wallet whose OLDEST unprocessed signature is v1 stalls forever.
  //
  // REQUIRES @solana/web3.js >= 1.99.0 (package.json). web3.js validates the
  // response client-side (superstruct): 1.98.x only accepted `version: 0 |
  // 'legacy'` and rejected every v1 transaction with "At path: version -- ...
  // but received: 1" (4,300+ log lines on 2026-09-18, parsing tier cycling
  // through quarantine, ~80 skipped signatures per 100s). 1.99.0 added `literal(1)`
  // and the v1 `transactionConfig` decoder (SIMD-0385), verified live on
  // 2026-09-19. If the cap is ever raised beyond what the installed web3.js can
  // deserialize, isNonRetryableRpcError() keeps the cursor moving past those
  // signatures instead of burning attempts — but the trades in them are lost.
  solanaMaxTxVersion: Math.max(0, parseInt(process.env.SOLANA_MAX_TX_VERSION ?? '1', 10) || 0),

  // Minimum wallets FomoWalletMonitor must be polling before MonitorScopeHealthCron
  // raises an alert.
  //
  // Why a floor at all: the monitor only watches wallets present BOTH in the FOMO
  // identity index AND in the Kolscan scope. On 2026-09-15 the index was emptied by
  // a destructive test, the intersection went to zero, and the channel went mute with
  // no error — while the Kolscan file was intact and its own watchdog stayed green.
  // Neither check could see it, because both the file and the crawler were healthy.
  //
  // 10 is the same bar KolscanLeaderboardHealthCron uses for the scope file
  // (MIN_REASONABLE_WALLETS), and sits well under the ~50 the rotation yields, so it
  // fires on an empty or collapsed scope rather than on normal rotation.
  fomoMonitorMinScope: Math.max(1, parseInt(process.env.FOMO_MONITOR_MIN_SCOPE ?? '10', 10) || 10),

  // Freshness budget for the identity sweep (IdentitySweepHealthCron). The job is
  // a DAILY PM2 cron at 04:40 UTC and takes ~10 min, so 26h = one day + 2h slack:
  // a single missed day is reported within ~2h, while a legitimately slow run can
  // never fire the alarm.
  fomoIdentitySweepStaleHours: Math.max(1, parseInt(process.env.FOMO_IDENTITY_SWEEP_STALE_HOURS ?? '26', 10) || 26),

  // How long the identity index (FomoIdentity + SmartWallet → FomoTrackedWallet) is
  // reused before it is rebuilt from MongoDB.
  //
  // MEASURED 2026-09-16, this is why it is not 60s anymore: one rebuild reads 1039
  // identities + 1070 smart wallets and allocates 36.6MB (176ms) — of which ~34MB is
  // a NEW copy built while the old index is still referenced. At 60s that is ~35MB of
  // garbage per minute, which pushed pulse-fomo's RSS to 170-192MB (VmHWM 192.1MB) on
  // the same 60s beat, against a `max_memory_restart` of 192MB: PM2 recycled the
  // process every 3-8h for a TRANSIENT, not for growth (heapUsed stayed at 23-26% of
  // the limit and external/arrayBuffers were flat). The churn also ratchets the RSS up
  // through glibc arenas, because freed 35MB blocks are not returned to the OS.
  //
  // RE-MEASURED 2026-09-17, now that rebuildIndex applies projections: the same 1175
  // identities + 1175 smart wallets peak at 9.8MB and 136ms, against 26.7MB and 220ms
  // without them (-63% heap, -38% time). The 2026-09-16 figure reads higher because it
  // was taken without a forced GC, so it carried uncollected garbage; both agree on the
  // direction. The projection is what makes the 5-min beat comfortable instead of
  // merely survivable — SmartWallet alone was 1.6MB of JSON, down to 0.27MB.
  //
  // 5 min is safe because the index's INPUTS change once a day (the identity sweep at
  // 04:40 UTC) and once every 2h (the Kolscan crawler): the worst case is a new trader
  // being watched up to 5 min later, and nothing invalidates this cache after a write
  // (no production code calls FomoWalletIndex.invalidateCache).
  fomoIndexRefreshMs: Math.max(30_000, parseInt(process.env.FOMO_INDEX_REFRESH_MS ?? '300000', 10) || 300_000),

  // Subscription / Monetization System
  masterAdminId: 1100961095,
  subscriptionTreasuryWallet: process.env.SUBSCRIPTION_TREASURY_WALLET || 'AWESheF3kYjjJRWwF7wmNuxoDiDB9jiFPiRif8WiupuY',
  subscriptionPriceProUsd: parseFloat(process.env.SUBSCRIPTION_PRICE_PRO_USD || '99'),
  subscriptionPriceEliteUsd: parseFloat(process.env.SUBSCRIPTION_PRICE_ELITE_USD || '500'),
  subscriptionPriceUsd: parseFloat(process.env.SUBSCRIPTION_PRICE_USD || '99'),
  subscriptionDurationDays: parseInt(process.env.SUBSCRIPTION_DURATION_DAYS || '7', 10),
  trialDurationHours: parseInt(process.env.TRIAL_DURATION_HOURS || '24', 10),
  gracePeriodHours: parseInt(process.env.GRACE_PERIOD_HOURS || '2', 10),
  trialReminder1Hours: parseInt(process.env.TRIAL_REMINDER_1_HOURS || '6', 10),
  trialReminder2Hours: parseInt(process.env.TRIAL_REMINDER_2_HOURS || '1', 10),
  trialReminder3Minutes: parseInt(process.env.TRIAL_REMINDER_3_MINUTES || '30', 10),
  subscriptionRenewalReminderHours: parseInt(process.env.SUBSCRIPTION_RENEWAL_REMINDER_HOURS || '48', 10),
  paymentPriceTolerancePercent: parseFloat(process.env.PAYMENT_PRICE_TOLERANCE_PERCENT || '2'),

  // RPCs — Primary (Helius) + Secondary/Fallback (Alchemy)
  heliusRpcUrl: process.env.HELIUS_RPC_URL_1 || process.env.HELIUS_RPC_URL || '',
  alchemyRpcUrl: process.env.ALCHEMY_RPC_URL || process.env.SOLANA_RPC_URL || '',   // Optional — system degrades gracefully without it
  solanaRpcUrl: process.env.SOLANA_RPC_URL || '',

  // Multi-Provider RPC Pool
  heliusRpcUrls: [
    process.env.HELIUS_RPC_URL_1 || process.env.HELIUS_RPC_URL || '',
    process.env.HELIUS_RPC_URL_2 || '',
    process.env.HELIUS_RPC_URL_3 || '',
  ].filter(Boolean),
  validationCloudRpcUrl: process.env.VALIDATION_CLOUD_RPC_URL || '',
  validationCloudWssUrl: process.env.VALIDATION_CLOUD_WSS_URL || '',
  getblockRpcUrl: process.env.GETBLOCK_RPC_URL || '',
  getblockWssUrl: process.env.GETBLOCK_WSS_URL || '',
  quicknodeRpcUrl: process.env.QUICKNODE_RPC_URL || '',
  quicknodeWssUrl: process.env.QUICKNODE_WSS_URL || '',

  // PumpPortal & PumpDev APIs
  pumpPortalApiKey: process.env.PUMPPORTAL_API_KEY || '',
  pumpPortalWsUrl: process.env.PUMPPORTAL_WS_URL || 'wss://pumpportal.fun/api/data',
  pumpDevApiKey: process.env.PUMPDEV_API_KEY || '',

  // SOL price (USD) used to normalize USDC/USDT quote amounts into a
  // SOL-equivalent for conviction gates and reports. This is only a
  // bootstrap/fallback: src/shared/solPrice.ts refreshes the live price
  // automatically (CoinGecko → Coinbase) every solPriceRefreshMs.
  solUsdPrice: parseFloat(process.env.SOL_USD_PRICE || '145') || 145,
  // How often the live SOL/USD price is re-fetched from the free providers.
  solPriceRefreshMs: parseInt(process.env.SOL_PRICE_REFRESH_MS || (10 * 60 * 1000).toString(), 10),
  
  // FomoScan API
  fomoScanApiKey: process.env.FOMOSCAN_API_KEY || '',
  fomoDiscoveryEnabled: process.env.FOMO_DISCOVERY_ENABLED !== 'false', // Default true
  // FOMO wallet monitor: ms between wallet polls (getSignaturesForAddress round-robin).
  // Lowering this reduces RPC load on rate-limited endpoints (Alchemy/Helius).
  fomoPollIntervalMs: parseInt(process.env.FOMO_POLL_INTERVAL_MS || '500', 10),

  // FOMO wallet monitor: max age (ms) for an on-chain trade to become a signal.
  // Cursor persistence means a restart resumes from the last processed signature
  // and re-processes the downtime gap; a trade from hours ago is no longer
  // actionable (the token already moved) and only costs an enrichment call. The
  // swap still lands in the ledger for ROI/forensics — it just is not signaled.
  // Mirrors FEED_SIGNAL_MAX_AGE_MS, but kept separate: different source (on-chain
  // blockTime), so the two windows are tunable independently.
  fomoMaxSignalAgeMs: parseInt(process.env.FOMO_MAX_SIGNAL_AGE_MS || String(15 * 60 * 1000), 10),

  // FOMO Identity Attribution V2 — the on-chain engine is EVIDENCE, never authority.
  // FomoIdentity = AUTHORITY, IdentityCorrelation = EVIDENCE.
  attributionV2Enabled: process.env.ATTRIBUTION_V2 === 'true', // Default false (opt-in; feed is authority)

  // FOMO on-chain wallet monitor (evidence path). Watches FomoIdentity.wallet
  // (the user's CONNECTED/identity wallet), which is mostly dormant on-chain —
  // the real trades execute via FOMO's relay. The swap FEED is the authoritative
  // realtime signal source, so this monitor is disabled by default in production.
  fomoWalletMonitorEnabled: process.env.FOMO_WALLET_MONITOR === 'true', // Default false (opt-in; feed is authority)

  // FOMO feed-based realtime signal (handle → trade, NO wallet required).
  // The swap FEED is the authoritative realtime activity source: the on-chain
  // wallet monitor watches FomoIdentity.wallet (the user's CONNECTED/identity
  // wallet), which is mostly dormant on-chain — trades execute via FOMO's relay.
  signalProvider: process.env.SIGNAL_PROVIDER || 'kolscan', // 'kolscan' | 'fomo' | 'disabled'
  feedSignalEnabled: process.env.FEED_SIGNAL !== 'false', // Default true
  feedSignalPollIntervalMs: parseInt(process.env.FEED_SIGNAL_POLL_MS || '10000', 10), // 10s
  feedSignalWindowMs: parseInt(process.env.FEED_SIGNAL_WINDOW_MS || '300000', 10), // 5m lookback on boot
  // Frescura máxima para EMITIR señal. Tras un reinicio/corte, el primer poll
  // reenvía el historial reciente de cada handle (trades de horas atrás): esos
  // swaps quedan en la DB para ROI/forense, pero NO deben generar señal (el token
  // ya se movió → los descarta el techo de MC) ni gastar una llamada de
  // enriquecimiento por token. 15 min es seguro: la detección tiene p95 ~6 min.
  feedSignalMaxAgeMs: parseInt(process.env.FEED_SIGNAL_MAX_AGE_MS || String(15 * 60 * 1000), 10),
  // Cadencia del refresco handle→identidad del feed. Era 60s: la misma carga
  // (identidades + SmartWallet) que FomoWalletIndex reconstruye, pero cada
  // minuto y en el mismo proceso, es decir, dos rebuilds compitiendo por el heap
  // de 128MB. Los inputs cambian una vez al día (barrido 04:40 UTC) y cada 2h
  // (Kolscan), así que se alinea con FOMO_INDEX_REFRESH_MS (5 min) — misma
  // justificación medida que hay más arriba en fomoIndexRefreshMs.
  feedSignalIdentityRefreshMs: Math.max(
    30_000,
    parseInt(process.env.FEED_SIGNAL_IDENTITY_REFRESH_MS ?? '300000', 10) || 300_000
  ),

  // ¿Se espera que el scraper esté corriendo? El watchdog de salud del scraper
  // corre siempre (su salud es independiente de quién emita señales), y esta es
  // la ÚNICA forma de silenciarlo: declarándolo apagado a propósito. Ausencia de
  // latido = alarma, salvo que alguien diga explícitamente que no debe latir.
  scraperExpected: (process.env.FOMO_SCRAPER_EXPECTED || 'true').toLowerCase() !== 'false',

  // FOMO ConvergenceDetector aggregation window (spec §REGLA 5). Configurable
  // via env; default 5 minutes. Distinct from the legacy CONVERGENCE_WINDOW_SECONDS.
  fomoConvergenceWindowMs: parseInt(process.env.FOMO_CONVERGENCE_WINDOW_MS || '300000', 10),

  // MOON_TOKEN per-trader rate cap (burst/session filter). Limits how many
  // MOON-class signals a single authority trader (top trader / smart money) can
  // generate in a rolling window, so one trader's trading session can't flood
  // the feed with low-quality "moon" alerts. Signals beyond the cap are demoted
  // to their natural class (SMART_MONEY / CONVERGENCE) — they still alert.
  fomoMoonCapWindowMs: parseInt(process.env.FOMO_MOON_CAP_WINDOW_MS || (24 * 3600 * 1000).toString(), 10),
  fomoMoonMaxPerTrader: parseInt(process.env.FOMO_MOON_MAX_PER_TRADER || '3', 10),

  // Feed-derived reputation window: how far back FomoBuyRecord trades are
  // evaluated for SmartWallet reputation (Route B, zero RPC). Default 30 days.
  fomoReputationWindowMs: parseInt(process.env.FOMO_REPUTATION_WINDOW_MS || (30 * 24 * 60 * 60 * 1000).toString(), 10),
  fomoAttribution: {
    poolCandidates: parseInt(process.env.ATTRIBUTION_POOL_CANDIDATES || '4', 10), // K candidate pools
    timeWindowMs: parseInt(process.env.ATTRIBUTION_TIME_WINDOW_MS || '90000', 10), // 90s
    amountTolerance: parseFloat(process.env.ATTRIBUTION_AMOUNT_TOLERANCE || '0.05'), // 5% per leg
    minMatchScore: parseFloat(process.env.ATTRIBUTION_MIN_MATCH_SCORE || '0.60'),
    matchMargin: parseFloat(process.env.ATTRIBUTION_MATCH_MARGIN || '0.05'), // ambiguity margin
    minCandidateScore: parseFloat(process.env.ATTRIBUTION_MIN_CANDIDATE_SCORE || '0.50'),
    candidateMargin: parseFloat(process.env.ATTRIBUTION_CANDIDATE_MARGIN || '0.05'),
    minEvents: parseInt(process.env.ATTRIBUTION_MIN_EVENTS || '3', 10), // distinct signatures
    minTokens: parseInt(process.env.ATTRIBUTION_MIN_TOKENS || '2', 10), // distinct tokens
    highConfidenceThreshold: parseFloat(process.env.ATTRIBUTION_HIGH_CONFIDENCE || '0.80'),
  },
  // PumpDev Socket.IO v4 WebSocket — free, no API key required
  pumpDevWsUrl: process.env.PUMPDEV_WS_URL || 'wss://frontend-api.pump.fun/socket.io/?EIO=4&transport=websocket',

  // Exact holder count read from the CHAIN (Helius program-account scan).
  //
  // Why it exists: the alert's TOKEN evidence block prints `Holders: <n>`, and
  // every REST source of that number is dead — pump.fun dropped `holder_count`
  // from its coin payload and RugCheck answers `totalHolders: 0` for every mint
  // (both verified live 2026-09-19, fresh pump.fun mints included), so the line
  // read "N/A" for every signal. The chain is the only remaining source.
  //
  // Why it is a flag: this is NOT a free REST lookup. It costs 2 RPC calls per
  // mint (~11 credits on Helius) against a plan whose credits the rest of the
  // process reserves. It is therefore only attempted where the count is
  // displayed (the signal path), never on the ROI tracker's hot path —
  // fetchTokenInfo runs there hundreds of times per 15-min cycle. Reversible
  // with FOMO_HOLDERS_RPC=false, which degrades the field back to N/A.
  fomoHoldersRpc: (process.env.FOMO_HOLDERS_RPC || 'true').toLowerCase() !== 'false',

  // Solana Tracker Data API — Pump.fun bonding curve + risk scores
  // Free tier: 2,500 req/month. Get key at https://www.solanatracker.io/account/data-api
  solanaTrackerApiKey: process.env.SOLANA_TRACKER_API_KEY || '',

  // System Settings
  logLevel: process.env.PULSE_LOG_LEVEL || 'info',

  // Reputation Engine
  minTradesForWatch: parseInt(process.env.MIN_TRADES_FOR_WATCH || '3', 10),
  minTradesForTrusted: parseInt(process.env.MIN_TRADES_FOR_TRUSTED || '5', 10),
  minTradesForElite: parseInt(process.env.MIN_TRADES_FOR_ELITE || '10', 10),

  // Smart Money Convergence
  minSmartWallets: parseInt(process.env.MIN_SMART_WALLETS || '2', 10),
  minEliteWallets: parseInt(process.env.MIN_ELITE_WALLETS || '1', 10),
  minTrustedWallets: parseInt(process.env.MIN_TRUSTED_WALLETS || '2', 10),
  convergenceWindowSeconds: parseInt(process.env.CONVERGENCE_WINDOW_SECONDS || '15', 10),

  // Smart Wallet Intelligence (Quality & Convergence Extensions)
  smartWalletEnabled: process.env.SMART_WALLET_ENABLED !== 'false', // Default true
  smartWalletMinConfidence: parseFloat(process.env.SMART_WALLET_MIN_CONFIDENCE || '0.3'),
  smartWalletMinSampleSize: parseInt(process.env.SMART_WALLET_MIN_SAMPLE_SIZE || '3', 10),
  smartWalletMaxBoost: parseInt(process.env.SMART_WALLET_MAX_BOOST || '25', 10), // Maximum score boost
  smartWalletDecayDays: parseInt(process.env.SMART_WALLET_DECAY_DAYS || '30', 10), // Half-life of recency decay

  // Default scoring weights (legacy — retained for SystemConfig compatibility)
  defaultWeights: {
    walletQuality: 0.30,
    buyVelocity: 0.20,
    liquidityGrowth: 0.15,
    holderDistribution: 0.15,
    momentum: 0.10,
    narrative: 0.05,
    marketConditions: 0.05,
  },

  // Default Alert Thresholds
  defaultAlertSettings: {
    maxRugProbForAlert: 35,
    rugScoreKillThreshold: 70,
    riskGamma: 2.0,
    rugScoreHardKill: 90,
    // ── V3: Differentiated structural decay half-lives ──────────────────────
    walletQualityHalfLifeMs: 3_600_000,  // 60 minutes
    liquidityHalfLifeMs:      900_000,   // 15 minutes
    holderDistHalfLifeMs: 14_400_000,    // 240 minutes
    // ── V3: Sigmoid risk calibration ────────────────────────────────────────
    riskSigmoidSensitivity: 8,    // steepness k
    riskSigmoidCenter: 0.45,      // inflection point x0
    // ── V3.5: Entropy Boost parameters ──────────────────────────────────────
    entropyBoostLambda: 0.15,     // Weight of entropy layer in final score
    entropyMinSurprise: 1.0,      // Minimum surprise threshold (σ units)
    entropyWindowSize: 500,       // Rolling window size for Welford stats
  }
};
