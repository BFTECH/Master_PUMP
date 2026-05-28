import dotenv from 'dotenv';
dotenv.config();

export const config = {
  // Database & Redis
  mongoUri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump',
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',

  // Telegram
  telegramToken: process.env.TELEGRAM_TOKEN || '',
  adminIds: (process.env.ADMIN_IDS || process.env.ADMIN_ID || '')
    .split(',')
    .map(id => id.trim())
    .filter(Boolean)
    .map(id => parseInt(id, 10)),
  pulseAlertChatId: process.env.PULSE_ALERT_CHAT_ID || process.env.LOG_GROUP_ID || '',

  // RPCs
  heliusRpcUrl: process.env.HELIUS_RPC_URL || '',
  solanaRpcUrl: process.env.SOLANA_RPC_URL || '',

  // PumpPortal & PumpDev APIs
  pumpPortalApiKey: process.env.PUMPPORTAL_API_KEY || '',
  pumpPortalWsUrl: process.env.PUMPPORTAL_WS_URL || 'wss://pumpportal.fun/api/data',
  pumpDevApiKey: process.env.PUMPDEV_API_KEY || '',

  // System Settings
  logLevel: process.env.PULSE_LOG_LEVEL || 'info',

  // Defaults for Alpha Score Engine (if not set in SystemConfig DB)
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
    minAlphaScoreForAlert: 71,
    maxRugProbForAlert: 35,
    rugScoreKillThreshold: 70,
    emergencyAlphaThreshold: 86,
  }
};
