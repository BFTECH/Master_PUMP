module.exports = {
  apps: [
    {
      name: 'tg-bot',
      script: './dist/bot/index.js', // Ajustado a la nueva estructura src/bot/
      watch: false,
      env_production: {
        NODE_ENV: 'production',
      },
    },
    {
      name: 'token-worker',
      script: './dist/worker/index.js', // Ajustado a la nueva estructura src/worker/
      watch: false,
      env_production: {
        NODE_ENV: 'production',
      },
    },
  ],
};
