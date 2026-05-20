require('dotenv').config({ path: '/var/www/master_pump/.env' });

module.exports = {
  apps: [
    {
      name: 'tg-bot',
      script: './dist/bot/index.js',
      watch: false,
      env_production: {
        NODE_ENV: 'production',
        TELEGRAM_TOKEN: process.env.TELEGRAM_TOKEN,
        ADMIN_ID: process.env.ADMIN_ID,
        ADMIN_IDS: process.env.ADMIN_IDS || process.env.ADMIN_ID,
        MONGO_URI: process.env.MONGO_URI,
        SOLANA_RPC_URL: process.env.SOLANA_RPC_URL,
        HELIUS_RPC_URL: process.env.HELIUS_RPC_URL,
        DB_ENCRYPTION_KEY: process.env.DB_ENCRYPTION_KEY,
        LOG_GROUP_ID: process.env.LOG_GROUP_ID,
      },
    },
    {
      name: 'token-worker',
      script: './dist/worker/index.js',
      watch: false,
      env_production: {
        NODE_ENV: 'production',
        TELEGRAM_TOKEN: process.env.TELEGRAM_TOKEN,
        ADMIN_ID: process.env.ADMIN_ID,
        ADMIN_IDS: process.env.ADMIN_IDS || process.env.ADMIN_ID,
        MONGO_URI: process.env.MONGO_URI,
        SOLANA_RPC_URL: process.env.SOLANA_RPC_URL,
        HELIUS_RPC_URL: process.env.HELIUS_RPC_URL,
        DB_ENCRYPTION_KEY: process.env.DB_ENCRYPTION_KEY,
        LOG_GROUP_ID: process.env.LOG_GROUP_ID,
      },
    },
  ],
};
