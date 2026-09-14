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
  feedSignalIdentityRefreshMs: parseInt(process.env.FEED_SIGNAL_IDENTITY_REFRESH_MS || '60000', 10), // 60s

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
