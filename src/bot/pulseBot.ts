import { Telegraf, Markup, Context } from 'telegraf';
import { connectDB } from '../utils/db';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { authMiddleware, clearAuthCache } from './middleware/auth';
import { getMainMenuKeyboard } from './menus/mainMenu';
import { renderAlphaMenu } from './menus/alphaMenu';
import { renderMomentumMenu } from './menus/momentumMenu';
import { renderSmartMoneyMenu } from './menus/smartMoneyMenu';
import { renderSafeEarlyMenu } from './menus/safeEarlyMenu';
import { renderHighRiskMenu } from './menus/highRiskMenu';
import { renderTrendingMenu } from './menus/trendingMenu';
import { renderWatchlistMenu } from './menus/watchlistMenu';
import Token from '../models/Token';
import SystemConfigModel, { getSystemConfig } from '../models/SystemConfig';
import { MetricsCollector } from '../shared/metrics';

if (!config.telegramToken) {
  logger.error('TELEGRAM_TOKEN is missing from environment. Bot cannot start.');
  process.exit(1);
}

const bot = new Telegraf(config.telegramToken);

// Apply authorization middleware
bot.use(authMiddleware);

// Main start command
bot.command('start', async (ctx) => {
  const welcome = `
🚀 <b>SOLSWAP PULSE AI — INTEL TERMINAL v1.0</b>

Bienvenido al panel inteligente de detección de alpha para Solana microcaps.

Selecciona una opción del menú inferior para explorar:
  `;
  await ctx.reply(welcome.trim(), {
    parse_mode: 'HTML',
    reply_markup: getMainMenuKeyboard().reply_markup
  });
});

// Callback route: Validate Access (from auth middleware)
bot.action('validate_access', async (ctx) => {
  clearAuthCache(ctx.from!.id);
  await ctx.deleteMessage().catch(() => {});
  const welcome = `
🚀 <b>SOLSWAP PULSE AI — INTEL TERMINAL v1.0</b>

Tu acceso ha sido verificado correctamente. Selecciona una opción del menú inferior:
  `;
  await ctx.reply(welcome.trim(), {
    parse_mode: 'HTML',
    reply_markup: getMainMenuKeyboard().reply_markup
  });
});

// Callback route: Main Menu
bot.action('menu:main', async (ctx) => {
  const welcome = `
🚀 <b>SOLSWAP PULSE AI — INTEL TERMINAL v1.0</b>

Selecciona una opción del menú inferior para explorar:
  `;
  try {
    await ctx.editMessageText(welcome.trim(), {
      parse_mode: 'HTML',
      reply_markup: getMainMenuKeyboard().reply_markup
    });
  } catch (err) {
    // If text is same, edit message will fail, fallback to reply
    await ctx.reply(welcome.trim(), {
      parse_mode: 'HTML',
      reply_markup: getMainMenuKeyboard().reply_markup
    });
  }
});

// Helper for rendering token detail view
async function renderTokenDetails(mint: string) {
  const token = await Token.findOne({ mint });
  if (!token) {
    return {
      text: `❌ Token no encontrado: <code>${mint}</code>`,
      keyboard: Markup.inlineKeyboard([[Markup.button.callback('🏠 Menú Principal', 'menu:main')]])
    };
  }

  const sysConfig = await getSystemConfig();
  const isWatchlisted = (sysConfig.watchlistTokens || []).includes(mint);

  const watchButton = isWatchlisted
    ? Markup.button.callback('➖ Quitar de Watchlist', `token:watchlist_remove:${mint}`)
    : Markup.button.callback('➕ Seguir en Watchlist', `token:watchlist_add:${mint}`);

  const keyboard = Markup.inlineKeyboard([
    [watchButton],
    [Markup.button.callback('🏠 Menú Principal', 'menu:main')]
  ]);

  const ageMs = Date.now() - token.firstSeenAt.getTime();
  const minutes = Math.floor(ageMs / 60000);
  const seconds = Math.floor((ageMs % 60000) / 1000);
  const ageStr = minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;

  const detailsText = `
💎 <b>TOKEN SPEC SHEET</b>

<b>Token:</b> ${token.name} (${token.symbol.toUpperCase()})
<b>Mint:</b> <code>${token.mint}</code>
<b>Creador:</b> <code>${token.creator}</code>

<b>Edad:</b> ${ageStr}
<b>Market Cap:</b> $${(token.marketcap / 1000).toFixed(1)}k
<b>Liquidez:</b> $${(token.liquidity / 1000).toFixed(1)}k
<b>Holders:</b> ${token.holders}

<b>Alpha Score:</b> <b>${token.alphaScore}/100</b>
<b>Risk Score:</b> <b>${token.riskScore}%</b>

<b>Métricas de Velocidad:</b>
- Compras (60s): +${token.buyVelocity}
- Aceleración: ${token.momentum > 0 ? '+' : ''}${token.momentum}
- Estado del token: ${token.status.toUpperCase()}
  `;

  return { text: detailsText.trim(), keyboard };
}

// Callback route: Token details card
bot.action(/^token:([a-zA-Z0-9]{32,44})$/, async (ctx) => {
  const mint = ctx.match[1];
  const { text, keyboard } = await renderTokenDetails(mint);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

// Callback route: Add to Watchlist
bot.action(/^token:watchlist_add:([a-zA-Z0-9]{32,44})$/, async (ctx) => {
  const mint = ctx.match[1];
  await SystemConfigModel.findOneAndUpdate(
    { key: 'pulse_config' },
    { $addToSet: { watchlistTokens: mint } },
    { upsert: true }
  );
  await ctx.answerCbQuery('Añadido a watchlist con éxito!');
  const { text, keyboard } = await renderTokenDetails(mint);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

// Callback route: Remove from Watchlist
bot.action(/^token:watchlist_remove:([a-zA-Z0-9]{32,44})$/, async (ctx) => {
  const mint = ctx.match[1];
  await SystemConfigModel.findOneAndUpdate(
    { key: 'pulse_config' },
    { $pull: { watchlistTokens: mint } }
  );
  await ctx.answerCbQuery('Eliminado de watchlist.');
  const { text, keyboard } = await renderTokenDetails(mint);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

// Callback routes for menus with pagination
bot.action(/^menu:alpha:(\d+)$/, async (ctx) => {
  const page = parseInt(ctx.match[1], 10);
  const { text, keyboard } = await renderAlphaMenu(page);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

bot.action(/^menu:momentum:(\d+)$/, async (ctx) => {
  const page = parseInt(ctx.match[1], 10);
  const { text, keyboard } = await renderMomentumMenu(page);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

bot.action(/^menu:smart_money:(\d+)$/, async (ctx) => {
  const page = parseInt(ctx.match[1], 10);
  const { text, keyboard } = await renderSmartMoneyMenu(page);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

bot.action(/^menu:safe_early:(\d+)$/, async (ctx) => {
  const page = parseInt(ctx.match[1], 10);
  const { text, keyboard } = await renderSafeEarlyMenu(page);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

bot.action(/^menu:high_risk:(\d+)$/, async (ctx) => {
  const page = parseInt(ctx.match[1], 10);
  const { text, keyboard } = await renderHighRiskMenu(page);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

bot.action(/^menu:trending:(\d+)$/, async (ctx) => {
  const page = parseInt(ctx.match[1], 10);
  const { text, keyboard } = await renderTrendingMenu(page);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

bot.action(/^menu:watchlist:(\d+)$/, async (ctx) => {
  const page = parseInt(ctx.match[1], 10);
  const { text, keyboard } = await renderWatchlistMenu(page);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

bot.action('watchlist:add_prompt', async (ctx) => {
  await ctx.reply('Envía el Mint/Contrato del token que deseas añadir a la Watchlist:');
  await ctx.answerCbQuery();
});

// Callback route: System Health status page
bot.action('menu:system', async (ctx) => {
  const snapshot = await MetricsCollector.getSnapshot();

  // Lazy-load queues to avoid crashing bot on startup if Redis is not ready
  let queueStats = 'N/A (Redis no disponible)';
  try {
    const {
      newTokensQueue,
      tokenTradesQueue,
      accountTradesQueue,
      riskAnalysisQueue,
      alphaScoringQueue,
      alertsQueue
    } = await import('../queue/queues');
    const counts = await Promise.all([
      newTokensQueue.getWaitingCount(),
      tokenTradesQueue.getWaitingCount(),
      accountTradesQueue.getWaitingCount(),
      riskAnalysisQueue.getWaitingCount(),
      alphaScoringQueue.getWaitingCount(),
      alertsQueue.getWaitingCount()
    ]);
    queueStats =
      `- pulse-new-tokens: ${counts[0]} jobs\n` +
      `- pulse-token-trades: ${counts[1]} jobs\n` +
      `- pulse-account-trades: ${counts[2]} jobs\n` +
      `- pulse-risk-analysis: ${counts[3]} jobs\n` +
      `- pulse-alpha-scoring: ${counts[4]} jobs\n` +
      `- pulse-alerts: ${counts[5]} jobs`;
  } catch (e) {
    // Redis might not be available — non-fatal for the bot
  }

  const healthText = `
🩺 <b>ESTADO DEL SISTEMA PULSE AI</b>

<b>Métricas del Servidor:</b>
- Tokens analizados: ${snapshot.tokensAnalyzed}
- Tokens descartados: ${snapshot.tokensDiscarded}
- Latencia promedio: ${snapshot.avgPipelineLatencyMs.toFixed(1)}ms
- Errores registrados: ${JSON.stringify(snapshot.errorsByModule)}

<b>Backlog de Colas (BullMQ):</b>
${queueStats}

<i>Pulse AI Terminal operando con normalidad.</i>
  `;

  await ctx.editMessageText(healthText.trim(), {
    parse_mode: 'HTML',
    reply_markup: Markup.inlineKeyboard([[Markup.button.callback('🏠 Menú Principal', 'menu:main')]]).reply_markup
  });
});

// Text listener for adding to watchlist
bot.on('text', async (ctx) => {
  const text = ctx.message.text.trim();
  
  // Simple Solana address regex format validation
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) {
    await SystemConfigModel.findOneAndUpdate(
      { key: 'pulse_config' },
      { $addToSet: { watchlistTokens: text } },
      { upsert: true }
    );
    await ctx.reply(`✅ Token <code>${text}</code> añadido a la watchlist.`, {
      parse_mode: 'HTML',
      reply_markup: getMainMenuKeyboard().reply_markup
    });
  } else {
    await ctx.reply('⚠️ Formato de mint de Solana inválido. Introduce una dirección correcta.');
  }
});

// Entry Point
async function startBot() {
  logger.info('Connecting to Database for Pulse Bot...');
  await connectDB();
  
  logger.info('Launching SolSwap Pulse AI Telegram Bot...');
  bot.launch();
  
  logger.info('Pulse Telegram Bot running.');
  
  // Graceful shutdown
  const shutdown = (signal: string) => {
    logger.info(`Received ${signal}. Stopping Pulse Telegram Bot...`);
    bot.stop(signal);
    process.exit(0);
  };
  
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startBot().catch((error) => {
  logger.error('Fatal error launching Pulse Telegram Bot:', error);
  process.exit(1);
});
