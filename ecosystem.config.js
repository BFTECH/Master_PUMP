module.exports = {
  apps: [
    {
      name: 'tg-bot',
      script: './dist/bot/index.js',
      watch: false,
      env_file: '/var/www/master_pump/.env',
      env_production: {
        NODE_ENV: 'production',
      },
    },
    {
      name: 'token-worker',
      script: './dist/worker/index.js',
      watch: false,
      env_file: '/var/www/master_pump/.env',
      env_production: {
        NODE_ENV: 'production',
      },
    },
  ],
};
