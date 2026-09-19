require('dotenv').config({ path: '/var/www/master_pump/.env' });

module.exports = {
  apps: [

    // ─── PULSE AI ─────────────────────────────────────────────────────────────
    {
      name: 'pulse-crons',
      script: './dist/crons/index.js',
      node_args: '--max-old-space-size=128',
      max_memory_restart: '192M',
      watch: false,
      exp_backoff_restart_delay: 100,
      max_restarts: 10,
      min_uptime: '30s',
      env_production: {
        NODE_ENV: 'production',
        TELEGRAM_TOKEN: process.env.TELEGRAM_TOKEN,
        ADMIN_ID: process.env.ADMIN_ID,
        ADMIN_IDS: process.env.ADMIN_IDS || process.env.ADMIN_ID,
        MONGO_URI: process.env.MONGO_URI,
        SOLANA_RPC_URL: process.env.SOLANA_RPC_URL,
        HELIUS_RPC_URL: process.env.HELIUS_RPC_URL,
        ALCHEMY_RPC_URL: process.env.ALCHEMY_RPC_URL,
        HELIUS_RPC_URL_1: process.env.HELIUS_RPC_URL_1,
        HELIUS_RPC_URL_2: process.env.HELIUS_RPC_URL_2,
        HELIUS_RPC_URL_3: process.env.HELIUS_RPC_URL_3,
        VALIDATION_CLOUD_RPC_URL: process.env.VALIDATION_CLOUD_RPC_URL,
        VALIDATION_CLOUD_WSS_URL: process.env.VALIDATION_CLOUD_WSS_URL,
        GETBLOCK_RPC_URL: process.env.GETBLOCK_RPC_URL,
        GETBLOCK_WSS_URL: process.env.GETBLOCK_WSS_URL,
        DB_ENCRYPTION_KEY: process.env.DB_ENCRYPTION_KEY,
        LOG_GROUP_ID: process.env.LOG_GROUP_ID,
        PUMPPORTAL_API_KEY: process.env.PUMPPORTAL_API_KEY,
        PUMPPORTAL_WS_URL: process.env.PUMPPORTAL_WS_URL,
        PUMPDEV_API_KEY: process.env.PUMPDEV_API_KEY,
        PUMPDEV_WS_URL: process.env.PUMPDEV_WS_URL,
        REDIS_URL: process.env.REDIS_URL,
        PULSE_ALERT_CHAT_ID: process.env.PULSE_ALERT_CHAT_ID || process.env.LOG_GROUP_ID,
        FOMO_FREE_CHAT_ID: process.env.FOMO_FREE_CHAT_ID,
        PULSE_LOG_LEVEL: process.env.PULSE_LOG_LEVEL,
        JUPITER_API_KEY: process.env.JUPITER_API_KEY,
        QUICKNODE_RPC_URL: process.env.QUICKNODE_RPC_URL,
        SOLANA_TRACKER_API_KEY: process.env.SOLANA_TRACKER_API_KEY,
        SUBSCRIPTION_TREASURY_WALLET: process.env.SUBSCRIPTION_TREASURY_WALLET,
        SUBSCRIPTION_PRICE_USD: process.env.SUBSCRIPTION_PRICE_USD,
        SUBSCRIPTION_DURATION_DAYS: process.env.SUBSCRIPTION_DURATION_DAYS,
        TRIAL_DURATION_HOURS: process.env.TRIAL_DURATION_HOURS,
        GRACE_PERIOD_HOURS: process.env.GRACE_PERIOD_HOURS,
        TRIAL_REMINDER_1_HOURS: process.env.TRIAL_REMINDER_1_HOURS,
        TRIAL_REMINDER_2_HOURS: process.env.TRIAL_REMINDER_2_HOURS,
        TRIAL_REMINDER_3_MINUTES: process.env.TRIAL_REMINDER_3_MINUTES,
        SUBSCRIPTION_RENEWAL_REMINDER_HOURS: process.env.SUBSCRIPTION_RENEWAL_REMINDER_HOURS,
        PAYMENT_PRICE_TOLERANCE_PERCENT: process.env.PAYMENT_PRICE_TOLERANCE_PERCENT,
        // Read by MonitorScopeHealthCron, which runs in THIS process (not pulse-fomo).
        FOMO_MONITOR_MIN_SCOPE: process.env.FOMO_MONITOR_MIN_SCOPE || '10',
        // TopTradersAutoCalibrationCron runs in THIS process. Minimum LIVE sample
        // (evaluatedBuys) a wallet needs before it can be a Top Trader / TRUSTED.
        // Measured 2026-09-19: of the 12 undefeated wallets (>=4 live wins, 0
        // losses) with an active identity, 5 had PERFECT coverage (100%, 0
        // unresolved) and exactly 4 evaluated buys — one short of the default 5,
        // so the strict guard left a single qualified trader (@imwoulder). 4
        // admits those five without touching the rest of the criterion (still
        // requires 0 live losses and >=30% coverage).
        MIN_TRADES_FOR_TRUSTED: process.env.MIN_TRADES_FOR_TRUSTED || '4',
        // ── ScraperHealthCron: corre en ESTE proceso (no pulse-fomo) ──────────
        // El watchdog de salud del scraper arranca SIEMPRE (su salud no depende de
        // quién emita señales), así que esta variable es la ÚNICA forma de
        // silenciarlo. OJO con el sitio: puesta en el bloque de pulse-fomo no
        // llega aquí — el cron lee su propio entorno (ya nos pasó).
        //
        // DECISIÓN (2026-09-16): 'false' — el scraper queda declarado APAGADO. El
        // feed de swaps que alimenta es redundante con el camino on-chain (los BUY
        // que inyecta los descarta FomoFirstBuy como IGNORE_REPEAT) y las
        // identidades ya las cubre el barrido diario, así que mantenerlo 24/7
        // costaba ~24.000 requests/día a FOMO — el régimen que restringió la
        // cuenta el 10-sep (403 + dos días de silencio). Se sigue usando a mano
        // cuando haga falta (node scripts/fomo-headless-scraper.js --once).
        // Al darle un runner programado, poner 'true' para que avise.
        FOMO_SCRAPER_EXPECTED: process.env.FOMO_SCRAPER_EXPECTED || 'false',
      },
    },
    {
      name: 'pulse-fomo',
      script: './dist/engines/fomo/index.js',
      node_args: '--max-old-space-size=128',
      max_memory_restart: '192M',
      watch: false,
      // ── Controles de reinicio para evitar crash loops rápidos ──
      exp_backoff_restart_delay: 100, // Incremento exponencial de delay (100ms a 15s)
      max_restarts: 10,               // Detener si falla 10 veces...
      min_uptime: '30s',              // ...antes de alcanzar 30s de uptime
      env_production: {
        NODE_ENV: 'production',
        TELEGRAM_TOKEN: process.env.TELEGRAM_TOKEN,
        ADMIN_ID: process.env.ADMIN_ID,
        ADMIN_IDS: process.env.ADMIN_IDS || process.env.ADMIN_ID,
        MONGO_URI: process.env.MONGO_URI,
        SOLANA_RPC_URL: process.env.SOLANA_RPC_URL,
        HELIUS_RPC_URL: process.env.HELIUS_RPC_URL,
        ALCHEMY_RPC_URL: process.env.ALCHEMY_RPC_URL,
        HELIUS_RPC_URL_1: process.env.HELIUS_RPC_URL_1,
        HELIUS_RPC_URL_2: process.env.HELIUS_RPC_URL_2,
        HELIUS_RPC_URL_3: process.env.HELIUS_RPC_URL_3,
        VALIDATION_CLOUD_RPC_URL: process.env.VALIDATION_CLOUD_RPC_URL,
        VALIDATION_CLOUD_WSS_URL: process.env.VALIDATION_CLOUD_WSS_URL,
        GETBLOCK_RPC_URL: process.env.GETBLOCK_RPC_URL,
        GETBLOCK_WSS_URL: process.env.GETBLOCK_WSS_URL,
        DB_ENCRYPTION_KEY: process.env.DB_ENCRYPTION_KEY,
        LOG_GROUP_ID: process.env.LOG_GROUP_ID,
        PUMPPORTAL_API_KEY: process.env.PUMPPORTAL_API_KEY,
        PUMPPORTAL_WS_URL: process.env.PUMPPORTAL_WS_URL,
        PUMPDEV_API_KEY: process.env.PUMPDEV_API_KEY,
        PUMPDEV_WS_URL: process.env.PUMPDEV_WS_URL,
        REDIS_URL: process.env.REDIS_URL,
        PULSE_ALERT_CHAT_ID: process.env.PULSE_ALERT_CHAT_ID || process.env.LOG_GROUP_ID,
        FOMO_FREE_CHAT_ID: process.env.FOMO_FREE_CHAT_ID,
        PULSE_LOG_LEVEL: process.env.PULSE_LOG_LEVEL,
        JUPITER_API_KEY: process.env.JUPITER_API_KEY,
        QUICKNODE_RPC_URL: process.env.QUICKNODE_RPC_URL,
        SOLANA_TRACKER_API_KEY: process.env.SOLANA_TRACKER_API_KEY,
        FOMOSCAN_API_KEY: process.env.FOMOSCAN_API_KEY || '',
        FOMO_POLL_INTERVAL_MS: process.env.FOMO_POLL_INTERVAL_MS || '500',
        // Max age for an on-chain trade to become a signal (default 15 min).
        // Persisted cursors make a restart replay the downtime gap; this drops
        // the trades that are too old to be actionable.
        FOMO_MAX_SIGNAL_AGE_MS: process.env.FOMO_MAX_SIGNAL_AGE_MS || '900000',
        // Classes showcased in the public FREE channel (the funnel's showcase).
        // Decided on measured data 2026-09-15 — see the full note in config.ts.
        // SUPER_MOON removed (0 signals / 30d), FOMO rejected (highest volume,
        // unstable ranking), FOMO_SMART_MONEY added. PRO stays a superset.
        FOMO_FREE_CLASSES: process.env.FOMO_FREE_CLASSES || 'MOON_TOKEN,SMART_MONEY,FOMO_SMART_MONEY',
        // MOON_TOKEN market-cap floor in USD (0 disables). Suppresses MOON_TOKEN
        // below the floor — see the note in config.ts for the measured bands.
        FOMO_MOON_MIN_MC: process.env.FOMO_MOON_MIN_MC || '10000',
        SOLANA_MAX_TX_VERSION: process.env.SOLANA_MAX_TX_VERSION || '1',
        // glibc reads this at process start. Measured 2026-09-16: the identity-index
        // rebuild (see FOMO_INDEX_REFRESH_MS below) allocates ~36MB per cycle as
        // throwaway garbage; freed blocks land in per-thread malloc arenas that are
        // NOT returned to the OS, so RSS ratcheted upwards until a transient crossed
        // max_memory_restart (192M) and PM2 recycled the monitor every 3-8h. Capping
        // the arenas is the standard mitigation for that ratchet in Node.
        MALLOC_ARENA_MAX: process.env.MALLOC_ARENA_MAX || '2',
        // Identity-index rebuild cadence. Was 60s, which meant ~35MB/min of garbage
        // and a self-inflicted RSS spike on the same one-minute beat. The index's
        // inputs change once a day (identity sweep, 04:40 UTC) and once every 2h
        // (Kolscan crawler), so 5 min loses nothing. Full measurement in config.ts.
        FOMO_INDEX_REFRESH_MS: process.env.FOMO_INDEX_REFRESH_MS || '300000',
        // On-chain monitor is the authoritative realtime source now: the Kolscan
        // trade ingestor it replaced was refused by PumpPortal (unfunded API key)
        // and delivered 0 trades. The monitor watches ONLY the Kolscan trader
        // scope (kolscan_active_wallets.json), not all 1047 dormant identities.
        FOMO_WALLET_MONITOR: 'true',
        FEED_SIGNAL: 'true',
        SIGNAL_PROVIDER: process.env.SIGNAL_PROVIDER || 'kolscan',
        // On-chain attribution engine (GeckoTerminal + getParsedTransaction) is
        // no longer needed — handles are resolved directly from the FOMO API by
        // the scraper. Disabled to stop its RPC consumption.
        ATTRIBUTION_V2: 'false',
      },
    },
    {
      name: 'pulse-bot',
      script: './dist/bot/pulseBot.js',
      node_args: '--max-old-space-size=96',
      max_memory_restart: '160M',
      watch: false,
      exp_backoff_restart_delay: 100,
      max_restarts: 10,
      min_uptime: '30s',
      env_production: {
        NODE_ENV: 'production',
        TELEGRAM_TOKEN: process.env.TELEGRAM_TOKEN,
        ADMIN_ID: process.env.ADMIN_ID,
        ADMIN_IDS: process.env.ADMIN_IDS || process.env.ADMIN_ID,
        MONGO_URI: process.env.MONGO_URI,
        SOLANA_RPC_URL: process.env.SOLANA_RPC_URL,
        HELIUS_RPC_URL: process.env.HELIUS_RPC_URL,
        ALCHEMY_RPC_URL: process.env.ALCHEMY_RPC_URL,
        HELIUS_RPC_URL_1: process.env.HELIUS_RPC_URL_1,
        HELIUS_RPC_URL_2: process.env.HELIUS_RPC_URL_2,
        HELIUS_RPC_URL_3: process.env.HELIUS_RPC_URL_3,
        VALIDATION_CLOUD_RPC_URL: process.env.VALIDATION_CLOUD_RPC_URL,
        VALIDATION_CLOUD_WSS_URL: process.env.VALIDATION_CLOUD_WSS_URL,
        GETBLOCK_RPC_URL: process.env.GETBLOCK_RPC_URL,
        GETBLOCK_WSS_URL: process.env.GETBLOCK_WSS_URL,
        DB_ENCRYPTION_KEY: process.env.DB_ENCRYPTION_KEY,
        LOG_GROUP_ID: process.env.LOG_GROUP_ID,
        PUMPPORTAL_API_KEY: process.env.PUMPPORTAL_API_KEY,
        PUMPPORTAL_WS_URL: process.env.PUMPPORTAL_WS_URL,
        PUMPDEV_API_KEY: process.env.PUMPDEV_API_KEY,
        PUMPDEV_WS_URL: process.env.PUMPDEV_WS_URL,
        REDIS_URL: process.env.REDIS_URL,
        PULSE_ALERT_CHAT_ID: process.env.PULSE_ALERT_CHAT_ID || process.env.LOG_GROUP_ID,
        FOMO_FREE_CHAT_ID: process.env.FOMO_FREE_CHAT_ID,
        PULSE_LOG_LEVEL: process.env.PULSE_LOG_LEVEL,
        JUPITER_API_KEY: process.env.JUPITER_API_KEY,
        QUICKNODE_RPC_URL: process.env.QUICKNODE_RPC_URL,
        SOLANA_TRACKER_API_KEY: process.env.SOLANA_TRACKER_API_KEY,
        SUBSCRIPTION_TREASURY_WALLET: process.env.SUBSCRIPTION_TREASURY_WALLET,
        SUBSCRIPTION_PRICE_USD: process.env.SUBSCRIPTION_PRICE_USD,
        SUBSCRIPTION_DURATION_DAYS: process.env.SUBSCRIPTION_DURATION_DAYS,
        TRIAL_DURATION_HOURS: process.env.TRIAL_DURATION_HOURS,
        GRACE_PERIOD_HOURS: process.env.GRACE_PERIOD_HOURS,
        TRIAL_REMINDER_1_HOURS: process.env.TRIAL_REMINDER_1_HOURS,
        TRIAL_REMINDER_2_HOURS: process.env.TRIAL_REMINDER_2_HOURS,
        TRIAL_REMINDER_3_MINUTES: process.env.TRIAL_REMINDER_3_MINUTES,
        SUBSCRIPTION_RENEWAL_REMINDER_HOURS: process.env.SUBSCRIPTION_RENEWAL_REMINDER_HOURS,
        PAYMENT_PRICE_TOLERANCE_PERCENT: process.env.PAYMENT_PRICE_TOLERANCE_PERCENT,
      },
    },
    {
      name: 'fomo-resolver-api',
      script: './standalone_fomo_api.js',
      node_args: '--max-old-space-size=128',
      max_memory_restart: '160M',
      watch: false,
      exp_backoff_restart_delay: 100,
      max_restarts: 10,
      min_uptime: '30s',
      env_production: {
        NODE_ENV: 'production',
        MONGO_URI: process.env.MONGO_URI,
      },
    },
    // NOTE: the `kolscan-trades` app (scripts/kolscan-trades.js) was RETIRED.
    // It relayed PumpPortal's trade WebSocket, which refuses subscribeAccountTrade
    // for API keys whose wallet is not funded with >=0.02 SOL, so it read recv=0
    // for its whole life while looking ONLINE. FomoWalletMonitor now supplies the
    // same realtime BUY events for free via accountSubscribe on our own RPC.
    // The script is kept (not deleted) in case we ever fund PumpPortal, but it is
    // intentionally no longer started. Re-adding it here will bring it back.
    {
      name: 'kolscan-leaderboard',
      script: './scripts/kolscan-leaderboard.js',
      node_args: '--max-old-space-size=96',
      max_memory_restart: '160M',
      watch: false,
      exp_backoff_restart_delay: 100,
      max_restarts: 10,
      min_uptime: '30s',
      env_production: {
        NODE_ENV: 'production',
        MONGO_URI: process.env.MONGO_URI,
      },
    },

    // ─── Barrido diario de identidades FOMO ─────────────────────────────────
    // Descubre handles nuevos en el leaderboard 24h y revalida las identidades
    // activas que llevan días sin verificarse: resuelve handle → address con la
    // API autenticada de FOMO y las da de alta en el índice (vía el resolver
    // local, único escritor). Es la red de seguridad del índice FomoIdentity,
    // que sin el scraper o la extensión no se refresca solo.
    //
    // Job de UNA pasada: `cron_restart` lo arranca cada día y `autorestart:
    // false` lo deja detenido hasta la marca siguiente (con autorestart PM2 lo
    // relanzaría en bucle al terminar, y relanzar el barrido en bucle es
    // justo el patrón que quema la cuenta de FOMO).
    //
    // OJO con el fallo: un exit code != 0 NO deja el proceso en `errored`, lo
    // deja en `stopped` igual que una corrida correcta (verificado en vivo
    // 2026-09-15: exit_code=1 → status=stopped). La única diferencia es el
    // campo `exit_code` de `pm2 jlist` y la línea `[SWEEP] fatal:` del log.
    // Un fallo aquí es por tanto SILENCIOSO salvo que se mire a propósito.
    {
      name: 'fomo-identity-sweep',
      script: './scripts/fomo-identity-sweep-run.sh',
      interpreter: '/bin/bash',
      cron_restart: '40 4 * * *',
      autorestart: false,
      max_memory_restart: '512M',
      watch: false,
      env_production: {
        NODE_ENV: 'production',
        MONGO_URI: process.env.MONGO_URI,
        FOMO_LOCAL_API: process.env.FOMO_LOCAL_API || 'http://127.0.0.1:3005',
        FOMO_IDENTITY_SWEEP_LIMIT: process.env.FOMO_IDENTITY_SWEEP_LIMIT || '200',
        FOMO_IDENTITY_SWEEP_MAX: process.env.FOMO_IDENTITY_SWEEP_MAX || '500',
        FOMO_IDENTITY_REVALIDATE_DAYS: process.env.FOMO_IDENTITY_REVALIDATE_DAYS || '7',
        FOMO_IDENTITY_REVALIDATE_MAX: process.env.FOMO_IDENTITY_REVALIDATE_MAX || '150',
        // Tope del work set del scraper (handles distintos en fomo_scraper_handles.txt).
        // El job ya usa este valor por defecto; la clave está aquí para que sea
        // visible cuando IdentitySweepHealthCron avise de que el work set está lleno.
        FOMO_SCRAPER_HANDLES_MAX: process.env.FOMO_SCRAPER_HANDLES_MAX || '500',
      },
    },
  ],
};
