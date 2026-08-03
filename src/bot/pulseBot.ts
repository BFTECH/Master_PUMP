import { Telegraf, Markup, Context } from 'telegraf';
import { exec } from 'child_process';
import * as fs from 'fs';
import { connectDB } from '../utils/db';

// ─── PROCESS-LEVEL CRASH GUARDS ──────────────────────────────────────────────
process.on('unhandledRejection', (reason: any) => {
  const logger = require('../shared/logger').logger;
  logger.error('[PULSE_BOT] Unhandled Promise Rejection:', reason?.message || reason);
});
process.on('uncaughtException', (error: Error) => {
  const logger = require('../shared/logger').logger;
  logger.error('[PULSE_BOT] Uncaught Exception:', error.message, error.stack);
  setTimeout(() => process.exit(1), 1000);
});
// ─────────────────────────────────────────────────────────────────────────────
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { authMiddleware, clearAuthCache } from './middleware/auth';
import { getMainMenuKeyboard } from './menus/mainMenu';
import { renderAlphaMenu } from './menus/alphaMenu';
import { renderTopMoversMenu } from './menus/topMoversMenu';
import { renderSmartMoneyMenu } from './menus/smartMoneyMenu';
import { renderSafeEarlyMenu } from './menus/safeEarlyMenu';
import { renderHighRiskMenu } from './menus/highRiskMenu';
import { renderWatchlistMenu } from './menus/watchlistMenu';
import { renderRendimientoMenu } from './menus/rendimientoMenu';
import Token from '../models/Token';
import Alert from '../models/Alert';
import SmartWallet from '../models/SmartWallet';
import SystemConfigModel, { getSystemConfig } from '../models/SystemConfig';
import { MetricsCollector } from '../shared/metrics';
import { getPublicRpcStatus, getHeliusRpcStatus, getGetblockRpcStatus, getValidationCloudRpcStatus, getErrors429Last60s, startRpcHealthPolling } from '../utils/rpcHealth';
import { HealthMonitor } from '../shared/HealthMonitor';
import { startMemoryMonitoring } from '../shared/memMonitor';

if (!config.telegramToken) {
  logger.error('TELEGRAM_TOKEN is missing from environment. Bot cannot start.');
  process.exit(1);
}

const bot = new Telegraf(config.telegramToken);

// Diagnostic logger middleware
bot.use(async (ctx, next) => {
  logger.info(`[TG_UPDATE] Type: ${ctx.updateType} | User: ${ctx.from?.id} | Data: ${ctx.callbackQuery && 'data' in ctx.callbackQuery ? ctx.callbackQuery.data : 'N/A'}`);
  try {
    return await next();
  } catch (err: any) {
    logger.error(`[TG_ERROR] Error handling update: ${err.message}`, err);
    throw err;
  }
});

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
  await ctx.answerCbQuery().catch(() => {});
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
  await ctx.answerCbQuery().catch(() => {});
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

  const riskWarning = token.riskScore > 70
    ? ' ☠️ <b>[CRÍTICO — EVITAR]</b>'
    : '';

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
<b>Risk Score:</b> <b>${token.riskScore}%</b>${riskWarning}

<b>Métricas de Velocidad:</b>
- Compras (60s): +${token.buyVelocity}
- Aceleración: ${token.momentum > 0 ? '+' : ''}${token.momentum}
- Estado del token: ${token.status.toUpperCase()}
  `;

  return { text: detailsText.trim(), keyboard };
}

// Callback route: Token details card
bot.action(/^token:([a-zA-Z0-9]{32,44})$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  const mint = ctx.match[1];
  const { text, keyboard } = await renderTokenDetails(mint);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

// Callback route: Add to Watchlist
bot.action(/^token:watchlist_add:([a-zA-Z0-9]{32,44})$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  const mint = ctx.match[1];
  await SystemConfigModel.findOneAndUpdate(
    { key: 'pulse_config' },
    { $addToSet: { watchlistTokens: mint } },
    { upsert: true }
  );
  const { text, keyboard } = await renderTokenDetails(mint);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

// Callback route: Remove from Watchlist
bot.action(/^token:watchlist_remove:([a-zA-Z0-9]{32,44})$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  const mint = ctx.match[1];
  await SystemConfigModel.findOneAndUpdate(
    { key: 'pulse_config' },
    { $pull: { watchlistTokens: mint } }
  );
  const { text, keyboard } = await renderTokenDetails(mint);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

// Callback routes for menus with pagination
bot.action(/^menu:alpha:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  const page = parseInt(ctx.match[1], 10);
  const { text, keyboard } = await renderAlphaMenu(page);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

bot.action(/^menu:top_movers:(\d+):(velocity|growth)$/, async (ctx) => {
  const startTotal = Date.now();
  await ctx.answerCbQuery().catch(() => {});
  const page = parseInt(ctx.match[1], 10);
  const mode = ctx.match[2] as 'velocity' | 'growth';
  try {
    const perf: { mongoQueryTime?: number; formattingTime?: number } = {};
    const { text, keyboard } = await renderTopMoversMenu(page, mode, perf);

    const perfText = `\n\n⏱️ <code>Perf: PM2 check: N/A | DB: ${perf.mongoQueryTime ?? 0}ms | Format: ${perf.formattingTime ?? 0}ms</code>`;

    const startTelegram = Date.now();
    await ctx.editMessageText(text + perfText, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
    const telegramTime = Date.now() - startTelegram;

    logger.info(
      `[PERF] [menu:top_movers] PM2 check: N/A | Mongo query: ${perf.mongoQueryTime ?? 0}ms | Formatting: ${perf.formattingTime ?? 0}ms | Telegram editMessage: ${telegramTime}ms | Total: ${Date.now() - startTotal}ms`
    );
  } catch (err: any) {
    if (err.message && err.message.includes('message is not modified')) {
      // Ignored
    } else {
      logger.error('[PULSE_BOT] Error rendering Top Movers panel:', err.message);
    }
  }
});

// Fallback: top_movers without mode defaults to velocity
bot.action(/^menu:top_movers:(\d+)$/, async (ctx) => {
  const startTotal = Date.now();
  await ctx.answerCbQuery().catch(() => {});
  const page = parseInt(ctx.match[1], 10);
  try {
    const perf: { mongoQueryTime?: number; formattingTime?: number } = {};
    const { text, keyboard } = await renderTopMoversMenu(page, 'velocity', perf);

    const perfText = `\n\n⏱️ <code>Perf: PM2 check: N/A | DB: ${perf.mongoQueryTime ?? 0}ms | Format: ${perf.formattingTime ?? 0}ms</code>`;

    const startTelegram = Date.now();
    await ctx.editMessageText(text + perfText, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
    const telegramTime = Date.now() - startTelegram;

    logger.info(
      `[PERF] [menu:top_movers_fallback] PM2 check: N/A | Mongo query: ${perf.mongoQueryTime ?? 0}ms | Formatting: ${perf.formattingTime ?? 0}ms | Telegram editMessage: ${telegramTime}ms | Total: ${Date.now() - startTotal}ms`
    );
  } catch (err: any) {
    if (err.message && err.message.includes('message is not modified')) {
      // Ignored
    } else {
      logger.error('[PULSE_BOT] Error rendering Top Movers panel:', err.message);
    }
  }
});

bot.action(/^menu:smart_money:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  const page = parseInt(ctx.match[1], 10);
  const { text, keyboard } = await renderSmartMoneyMenu(page);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

bot.action(/^menu:safe_early:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  const page = parseInt(ctx.match[1], 10);
  const { text, keyboard } = await renderSafeEarlyMenu(page);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

bot.action(/^menu:high_risk:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  const page = parseInt(ctx.match[1], 10);
  const { text, keyboard } = await renderHighRiskMenu(page);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

bot.action(/^menu:watchlist:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  const page = parseInt(ctx.match[1], 10);
  const { text, keyboard } = await renderWatchlistMenu(page);
  await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
});

bot.action('menu:rendimiento', async (ctx) => {
  const startTotal = Date.now();
  await ctx.answerCbQuery().catch(() => {});
  try {
    const perf: { mongoQueryTime?: number; formattingTime?: number } = {};
    const { text, keyboard } = await renderRendimientoMenu(perf);

    const perfText = `\n\n⏱️ <code>Perf: PM2 check: N/A | DB: ${perf.mongoQueryTime ?? 0}ms | Format: ${perf.formattingTime ?? 0}ms</code>`;

    const startTelegram = Date.now();
    await ctx.editMessageText(text + perfText, { parse_mode: 'HTML', reply_markup: keyboard.reply_markup });
    const telegramTime = Date.now() - startTelegram;

    logger.info(
      `[PERF] [menu:rendimiento] PM2 check: N/A | Mongo query: ${perf.mongoQueryTime ?? 0}ms | Formatting: ${perf.formattingTime ?? 0}ms | Telegram editMessage: ${telegramTime}ms | Total: ${Date.now() - startTotal}ms`
    );
  } catch (err: any) {
    if (err.message && err.message.includes('message is not modified')) {
      // Ignored
    } else {
      logger.error('[PULSE_BOT] Error rendering Rendimiento panel:', err.message);
    }
  }
});

bot.action('watchlist:add_prompt', async (ctx) => {
  await ctx.reply('Envía el Mint/Contrato del token que deseas añadir a la Watchlist:');
  await ctx.answerCbQuery();
});

bot.action('noop', async (ctx) => {
  await ctx.answerCbQuery();
});

bot.action('menu:help', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  const helpText = `
❓ <b>CENTRO DE AYUDA — TERMINAL PULSE AI</b>

Aquí tienes una explicación detallada de cada sección del bot:

🚀 <b>New Alpha:</b>
Detección en tiempo real de tokens con alta puntuación. Filtra tokens con Alpha Score ≥ 70 y ordena por orden de llegada. Su motor evalúa 7 factores ponderados (calidad de carteras, velocidad, liquidez, etc.).

🔥 <b>Top Movers:</b>
Unifica las antiguas secciones de Momentum y Trending. Te permite ordenar los tokens más activos por:
  • <b>Velocidad de Compra</b> (transacciones en los últimos 60 segundos).
  • <b>Crecimiento de Market Cap</b> (% de crecimiento desde su primer registro).

🧠 <b>Smart Money:</b>
Monitorea compras realizadas por wallets inteligentes (Winrate real alto, rentabilidad alta e historial limpio sin rug pulls). Detecta compras coordinadas on-chain en tiempo real.

🛡️ <b>Safe Early:</b>
Lista tokens extremadamente nuevos (menores a 30 minutos de edad) que tienen un nivel de riesgo muy bajo (Risk Score &lt; 30%) y buen calentamiento de score (Alpha Score &gt; 50).

👀 <b>Watchlist:</b>
Tu panel de seguimiento personalizado. Muestra los tokens que agregas manualmente, enseñando su variación de precio/Market Cap y edad actual.

📊 <b>Rendimiento:</b>
Un dashboard ROI de alertas en tiempo real. Muestra las estadísticas de las alertas del día y el rendimiento promedio obtenido a +1h, +6h y +24h en los últimos 7 días.

🩺 <b>Sistema:</b>
Muestra la salud operativa del bot: PM2 ingestion, latencias de RPCs (Alchemy y Helius), errores de límite (429) y métricas generales del flujo de datos.

📖 <b>GLOSARIO DE TÉRMINOS CLAVE:</b>

• <b>Puntuación Alpha (Alpha Score):</b> Puntuación matemática (0-100) que mide el potencial alcista de un token. Evalúa la calidad de smart money, velocidad de compras, balance de volumen (OIP), distribución de holders (Entropía) y momentum, penalizado de forma bayesiana según el nivel de riesgo de rug.
• <b>Momentum (Aceleración):</b> Mide el cambio de velocidad en las compras. Compara las compras del último minuto frente al minuto anterior. Un valor mayor a 0 indica que la presión de compra está acelerando.
• <b>RADAR (Monitorear de cerca):</b> Alerta inicial emitida para tokens que alcanzan un Alpha Score entre <b>40 y 47</b>, señalando indicios iniciales de interés o anomalías estadísticas (Entropy Boost).
• <b>SEÑAL TEMPRANA DETECTADA (Early Alpha):</b> Alerta de prioridad media para tokens con Alpha Score entre <b>48 y 54</b>. Indica un crecimiento estable con buena presión de compra.
• <b>ALTA CONVICCIÓN (High Conviction):</b> Alerta de prioridad máxima para tokens con Alpha Score <b>≥ 55</b>. Representa tokens con fuerte presión de compra, excelente distribución de holders, participación de Smart Money y riesgo mínimo.
  `;

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('🏠 Menú Principal', 'menu:main')]
  ]);

  try {
    await ctx.editMessageText(helpText.trim(), {
      parse_mode: 'HTML',
      reply_markup: keyboard.reply_markup
    });
  } catch (err: any) {
    if (err.message && err.message.includes('message is not modified')) {
      // Ignored
    } else {
      await ctx.reply(helpText.trim(), { parse_mode: 'HTML', reply_markup: keyboard.reply_markup }).catch(() => {});
    }
  }
});

// ─── PM2 PROCESS CONTROL HELPERS ─────────────────────────────────────────────

/** Run a shell command and return stdout+stderr as a promise */
function pm2Exec(cmd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    exec(cmd, { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout + stderr);
    });
  });
}

/** Checks if the pulse-ingestion or pulse-workers processes are currently running */
async function getProcessesRunning(): Promise<boolean> {
  const pidsDir = '/root/.pm2/pids';
  const targets = [
    { name: 'pulse-ingestion', file: `${pidsDir}/pulse-ingestion-0.pid` },
    { name: 'pulse-workers', file: `${pidsDir}/pulse-workers-1.pid` }
  ];

  let checkSucceeded = false;
  let running = false;

  for (const target of targets) {
    try {
      if (fs.existsSync(target.file)) {
        const pidStr = fs.readFileSync(target.file, 'utf8').trim();
        const pid = parseInt(pidStr, 10);
        if (!isNaN(pid)) {
          // Check if process exists by sending signal 0 (does not kill process)
          process.kill(pid, 0);
          running = true; // If at least one target is running
          checkSucceeded = true;
        }
      }
    } catch (err: any) {
      if (err.code === 'EPERM') {
        running = true;
        checkSucceeded = true;
      } else if (err.code === 'ESRCH') {
        checkSucceeded = true;
      }
    }
  }

  if (checkSucceeded) {
    return running;
  }

  try {
    const out = await pm2Exec('pm2 jlist');
    const list: any[] = JSON.parse(out);
    const pm2Targets = list.filter(p =>
      ['pulse-ingestion', 'pulse-workers'].includes(p.name)
    );
    return pm2Targets.some(p => p.pm2_env?.status === 'online');
  } catch {
    return false;
  }
}

interface SistemaPanelResult {
  healthText: string;
  keyboard: any;
  perf: {
    pm2CheckTime: number;
    mongoQueryTime: number;
    formattingTime: number;
  };
  timestamp: number;
}

let cachedSistemaPanel: SistemaPanelResult | null = null;
const SISTEMA_CACHE_TTL_MS = 30000; // 30 seconds

/** Build the Sistema panel text + keyboard */
async function buildSistemaPanel(perf?: { pm2CheckTime?: number; mongoQueryTime?: number; formattingTime?: number; cached?: boolean }) {
  const now = Date.now();
  if (cachedSistemaPanel && (now - cachedSistemaPanel.timestamp) < SISTEMA_CACHE_TTL_MS) {
    if (perf) {
      perf.pm2CheckTime = cachedSistemaPanel.perf.pm2CheckTime;
      perf.mongoQueryTime = cachedSistemaPanel.perf.mongoQueryTime;
      perf.formattingTime = cachedSistemaPanel.perf.formattingTime;
      perf.cached = true;
    }
    return {
      healthText: cachedSistemaPanel.healthText,
      keyboard: cachedSistemaPanel.keyboard
    };
  }

  const startQueries = Date.now();
  const snapshot = await MetricsCollector.getSnapshot();
  
  const startPm2 = Date.now();
  const isRunning = await getProcessesRunning();
  if (perf) perf.pm2CheckTime = Date.now() - startPm2;

  // ── RPC Health ──────────────────────────────────────────────────────────
  const pubRpc = getPublicRpcStatus();
  const getblockRpc = getGetblockRpcStatus();
  const vcRpc = getValidationCloudRpcStatus();
  const helRpc = getHeliusRpcStatus();
  const errors429 = await getErrors429Last60s();

  function rpcLine(rpc: ReturnType<typeof getPublicRpcStatus>): string {
    const icon = rpc.status === 'ok' ? '🟢' : rpc.status === 'slow' ? '🟡' : '🔴';
    const lat = rpc.latencyMs !== null ? `${rpc.latencyMs}ms` : 'N/A';
    return `${icon} ${rpc.name}: ${lat}`;
  }

  // ── Alert stats (today) ─────────────────────────────────────────────────
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [alertsHoy, smartWalletsCount] = await Promise.all([
    Alert.countDocuments({ telegramSent: true, createdAt: { $gte: oneDayAgo } }),
    SmartWallet.countDocuments(),
  ]);

  // ── Queue stats ─────────────────────────────────────────────────────────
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
      `• pulse-new-tokens: ${counts[0]} jobs\n` +
      `• pulse-token-trades: ${counts[1]} jobs\n` +
      `• pulse-account-trades: ${counts[2]} jobs\n` +
      `• pulse-risk-analysis: ${counts[3]} jobs\n` +
      `• pulse-alpha-scoring: ${counts[4]} jobs\n` +
      `• pulse-alerts: ${counts[5]} jobs`;
  } catch { /* Redis not available — non-fatal */ }

  const processStatus = isRunning
    ? '🟢 <b>Ingestion + Workers: ACTIVOS</b>'
    : '🔴 <b>Ingestion + Workers: PAUSADOS</b> (ahorrando AWS free tier)';

  // ── Helius / Alchemy / GetBlock / ValidationCloud provider health ──────
  await HealthMonitor.loadFromRedis();
  const reqCounts = await HealthMonitor.loadRequestCounts();

  const heliusHealth = HealthMonitor.getHealth('helius');
  const alchemyHealth = HealthMonitor.getHealth('alchemy');
  const getblockHealth = HealthMonitor.getHealth('getblock');
  const vcHealth = HealthMonitor.getHealth('validationcloud');
  function providerLine(name: string, key: 'helius' | 'alchemy' | 'validationcloud' | 'getblock', h: ReturnType<typeof HealthMonitor.getHealth>): string {
    const icon = h.isUp ? '🟢' : '🔴';
    const lat = h.latencyMs > 0 ? `${Math.round(h.latencyMs)}ms` : 'N/A';
    const fr = `${(h.failureRate * 100).toFixed(0)}% fail`;
    const count = reqCounts[key] ?? 0;
    const prsVal = Math.round((1.0 - h.failureRate) * 100);
    return `${icon} ${name}: ${lat} | ${fr} | PRS: <b>${prsVal}%</b> (reqs: ${count})`;
  }

  const errorsList = Object.entries(snapshot.errorsByModule)
    .map(([mod, errs]) => `    • ${mod}: <b>${errs}</b>`)
    .join('\n');

  const sysConfig = await getSystemConfig();
  const thresholdVal = sysConfig.minAlphaScoreForAlert || 40;
  const dist = await MetricsCollector.getAlphaDistributionSnapshot(24, thresholdVal);
  if (perf) perf.mongoQueryTime = Date.now() - startQueries - (perf.pm2CheckTime || 0);

  const startFormatting = Date.now();
  const distText = dist
    ? [
        `• Evaluados (total): <b>${dist.totalEvaluated}</b>`,
        `• Significativos (Alpha ≥ 10): <b>${dist.significantCount}</b>`,
        `• Promedio (Alpha ≥ 10): <b>${dist.avg}/100</b>`,
        `• Mediana: <b>${dist.median}/100</b>`,
        `• P90: <b>${dist.p90}/100</b>`,
        `• P95: <b>${dist.p95}/100</b>`,
        `• Máximo observado: <b>${dist.max}/100</b>`,
        '',
        `• Alpha ≥ 40: <b>${dist.countGte40}</b>`,
        `• Alpha ≥ 48: <b>${dist.countGte48}</b>`,
        `• Alpha ≥ 55: <b>${dist.countGte55}</b>`,
        `• Alpha ≥ ${thresholdVal} (threshold): <b>${dist.countGteThreshold}</b>`,
      ].join('\n')
    : '    <i>Sin datos</i>';

  const healthText = [
    '🩺 <b>ESTADO DEL SISTEMA PULSE AI</b>',
    '',
    '<b>⚙️ Procesos:</b>',
    processStatus,
    '',
    '<b>📡 RPC Health:</b>',
    rpcLine(pubRpc),
    rpcLine(getblockRpc),
    rpcLine(vcRpc),
    rpcLine(helRpc),
    `🔥 Errores 429 (último min): ${errors429}`,
    '',
    '<b>🔌 Providers (Ingestion):</b>',
    providerLine('Helius', 'helius', heliusHealth),
    providerLine('Alchemy', 'alchemy', alchemyHealth),
    providerLine(config.getblockRpcUrl.includes('shyft') ? 'Shyft' : 'GetBlock', 'getblock', getblockHealth),
    providerLine(config.validationCloudRpcUrl.includes('erpc') ? 'eRPC' : config.validationCloudRpcUrl.includes('quiknode') ? 'QuickNode' : 'ValidationCloud', 'validationcloud', vcHealth),
    '',
    '<b>📊 Capa de Operación & Pipeline:</b>',
    `• Tokens Analizados: <b>${snapshot.tokensAnalyzed}</b>`,
    `• Tokens Descartados: <b>${snapshot.tokensDiscarded}</b>`,
    `• Alertas Enviadas Hoy: <b>${alertsHoy}</b>`,
    `• Smart Wallets Perfiladas: <b>${smartWalletsCount}</b>`,
    `• Régimen Activo (MRL): <b>${(snapshot as any).regime === 'MANIPULATION_CHOP' ? 'MANIPULATION-CHOP HYBRID' : ((snapshot as any).regime || 'CHOP')}</b>`,
    `  ↳ Candidates: <b>${snapshot.funnel?.candidatesCount ?? 0}</b> | Promising: <b>${snapshot.funnel?.promisingCount ?? 0}</b> | High Conviction: <b>${snapshot.funnel?.highConvictionCandidatesCount ?? 0}</b>`,
    '• Errores por Módulo:\n' + (errorsList || '    <i>Ninguno</i>'),
    '',
    '<b>🛡️ 1. Execution Truth Layer (ETL):</b>',
    `• Realized Alert PnL (24h ROI mean): <b>${((snapshot as any).avgRealizedPnL >= 0 ? '+' : '')}${((snapshot as any).avgRealizedPnL ?? 0.0).toFixed(1)}%</b>`,
    `• Realized Exec PnL (24h mean): <b>${((snapshot as any).avgExecPnL >= 0 ? '+' : '')}${((snapshot as any).avgExecPnL ?? 0.0).toFixed(1)}%</b>`,
    `• High Conviction Survival Rate: <b>${((snapshot as any).hcSurvivalRate ?? 100.0).toFixed(1)}%</b>`,
    `• Active Portfolio Exposure: <b>${((snapshot as any).totalExposure ?? 0.0).toFixed(2)} SOL</b>`,
    `• Pipeline Latency / Execution Time: <b>${snapshot.avgPipelineLatencyMs.toFixed(1)}ms</b>`,
    '',
    '<b>🧠 2. Model Evaluation Layer (MEL):</b>',
    `• Realized RA-EMCR: <b>${((snapshot as any).emcr ?? 0.0).toFixed(1)}%</b>`,
    `• Execution Efficiency (EER): <b>${((snapshot as any).avgEer ?? 1.0).toFixed(2)}</b>`,
    `• Risk-Adjusted EER (raEER): <b>${((snapshot as any).avgRaEer ?? 1.0).toFixed(2)}</b>`,
    `• Counterfactual Efficiency Gain (EG): <b>${((snapshot as any).avgEg ?? 0.0).toFixed(2)}%</b>`,
    `• Miss-Weighted Opportunity Miss Rate (OMR): <b>${((snapshot as any).omr ?? 0.0).toFixed(1)}%</b>`,
    `• Time-Weighted FPR (Early): <b>${(snapshot as any).earlyFpr.toFixed(1)}%</b> (rFPR: <b>${((snapshot as any).earlyRFpr ?? 0).toFixed(1)}%</b>) (f: ${(snapshot as any).fEarly} / t: ${(snapshot as any).pEarly})`,
    `• Time-Weighted FPR (Late): <b>${(snapshot as any).lateFpr.toFixed(1)}%</b> (rFPR: <b>${((snapshot as any).lateRFpr ?? 0).toFixed(1)}%</b>) (f: ${(snapshot as any).fLate} / t: ${(snapshot as any).pLate})`,
    '',
    '<b>🕸️ 3. Deterministic Routing Mesh (DMPEM):</b>',
    `• Canonical Agreement Rate (CAR): <b>${((snapshot as any).dmpem?.car ?? 100.0).toFixed(1)}%</b>`,
    `• Drift Exposure Index (DEI): <b>${((snapshot as any).dmpem?.dei ?? 0.0).toFixed(2)} slots</b>`,
    `• Routing Entropy (RE): <b>${((snapshot as any).dmpem?.routingEntropy ?? 0.0).toFixed(3)}</b>`,
    '',
    '<b>🔬 Distribución Alpha (Últimas 24h):</b>',
    distText,
    '',
    '<b>⚡ Eficiencia de Consultas RPC:</b>',
    `• RPC por Alerta: <b>${snapshot.rpcPerSignal.toFixed(2)}</b>`,
    `• RPC por High Conviction: <b>${(snapshot as any).rpcPerHighConviction.toFixed(2)}</b>`,
    `• RPC Evitadas (Deduplicación): <b>${(snapshot as any).rpcAvoidedDedup}</b>`,
    `• RPC Evitadas (Firma Guardada): <b>${(snapshot as any).rpcAvoidedSigCheck}</b>`,
    `• Tokens Descartados (Dead Early): <b>${(snapshot as any).tokensDeadEarly}</b>`,
    '',
    '<b>📬 Backlog de Colas (BullMQ):</b>',
    queueStats,
  ].join('\n');

  const toggleButton = isRunning
    ? Markup.button.callback('⏸️ Pausar Ingestion+Workers', 'sistema:pause')
    : Markup.button.callback('▶️ Activar Ingestion+Workers', 'sistema:resume');

  const keyboard = Markup.inlineKeyboard([
    [toggleButton],
    [Markup.button.callback('🔄 Actualizar', 'menu:system')],
    [Markup.button.callback('🏠 Menú Principal', 'menu:main')],
  ]);

  if (perf) perf.formattingTime = Date.now() - startFormatting;

  cachedSistemaPanel = {
    healthText,
    keyboard,
    perf: {
      pm2CheckTime: perf?.pm2CheckTime ?? 0,
      mongoQueryTime: perf?.mongoQueryTime ?? 0,
      formattingTime: perf?.formattingTime ?? 0
    },
    timestamp: now
  };

  return { healthText, keyboard };
}

// Callback route: System Health status page
bot.action('menu:system', async (ctx) => {
  const startTotal = Date.now();
  await ctx.answerCbQuery().catch(() => {});
  try {
    const perf: { pm2CheckTime?: number; mongoQueryTime?: number; formattingTime?: number; cached?: boolean } = {};
    const { healthText, keyboard } = await buildSistemaPanel(perf);

    const cacheIndicator = perf.cached ? ' (cache)' : '';
    const perfText = `\n\n⏱️ <code>Perf: PM2 check: ${perf.pm2CheckTime ?? 0}ms${cacheIndicator} | DB: ${perf.mongoQueryTime ?? 0}ms${cacheIndicator} | Format: ${perf.formattingTime ?? 0}ms${cacheIndicator}</code>`;

    const startTelegram = Date.now();
    await ctx.editMessageText(healthText.trim() + perfText, {
      parse_mode: 'HTML',
      reply_markup: keyboard.reply_markup
    });
    const telegramTime = Date.now() - startTelegram;

    logger.info(
      `[PERF] [menu:system] PM2 check: ${perf.pm2CheckTime ?? 0}ms | Mongo query: ${perf.mongoQueryTime ?? 0}ms | Formatting: ${perf.formattingTime ?? 0}ms | Telegram editMessage: ${telegramTime}ms | Total: ${Date.now() - startTotal}ms | Cache: ${!!perf.cached}`
    );
  } catch (err: any) {
    if (err.message && err.message.includes('message is not modified')) {
      // Ignored
    } else {
      logger.error('[PULSE_BOT] Error rendering Sistema panel:', err.message);
    }
  }
});

// Callback route: Pause ingestion + workers
bot.action('sistema:pause', async (ctx) => {
  await ctx.answerCbQuery('⏸️ Pausando procesos...');
  try {
    await pm2Exec('pm2 stop pulse-ingestion pulse-workers');
    logger.info('[PULSE_BOT] [ADMIN] pulse-ingestion and pulse-workers STOPPED by admin.');
    cachedSistemaPanel = null; // Invalidate cache to show new status immediately
    const { healthText, keyboard } = await buildSistemaPanel();
    await ctx.editMessageText(healthText.trim(), {
      parse_mode: 'HTML',
      reply_markup: keyboard.reply_markup
    });
  } catch (err: any) {
    logger.error('[PULSE_BOT] Failed to stop PM2 processes:', err.message);
    await ctx.reply(`❌ Error al pausar: <code>${err.message}</code>`, { parse_mode: 'HTML' });
  }
});

// Callback route: Resume ingestion + workers
bot.action('sistema:resume', async (ctx) => {
  await ctx.answerCbQuery('▶️ Activando procesos...');
  try {
    await pm2Exec('pm2 start pulse-ingestion pulse-workers');
    logger.info('[PULSE_BOT] [ADMIN] pulse-ingestion and pulse-workers STARTED by admin.');
    cachedSistemaPanel = null; // Invalidate cache to show new status immediately
    const { healthText, keyboard } = await buildSistemaPanel();
    await ctx.editMessageText(healthText.trim(), {
      parse_mode: 'HTML',
      reply_markup: keyboard.reply_markup
    });
  } catch (err: any) {
    logger.error('[PULSE_BOT] Failed to start PM2 processes:', err.message);
    await ctx.reply(`❌ Error al activar: <code>${err.message}</code>`, { parse_mode: 'HTML' });
  }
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
  startMemoryMonitoring('pulse-bot');
  logger.info('Connecting to Database for Pulse Bot...');
  await connectDB();
  
  // Start background RPC health checking (60s loop)
  logger.info('Starting background RPC health polling...');
  startRpcHealthPolling(undefined, 60000);
  
  // Set Spanish Translated Descriptions dynamically (under 512 characters to avoid Telegram validation errors)
  const botDescription = `🚀 SOLSWAP PULSE AI — INTEL TERMINAL v1.0

Detección de alpha en Solana microcaps en tiempo real:

🚀 New Alpha: Tokens con puntuación >= 70.
🔥 Top Movers: Velocidad de compra y MC.
🧠 Smart Money: Análisis de wallets inteligentes y winrate.
🛡️ Safe Early: Bajo riesgo y edad < 30 min.
👀 Watchlist: Monitoreo personalizado en vivo.
📊 Rendimiento: Historial de ROI (+1h, +6h, +24h).
🩺 Sistema: Latencias y colas en tiempo real.`;

  await bot.telegram.setMyDescription(botDescription).catch(err => logger.error('Error setMyDescription:', err));
  await bot.telegram.setMyShortDescription('Terminal inteligente de detección de alpha en Solana.').catch(err => logger.error('Error setMyShortDescription:', err));

  logger.info('Launching SolSwap Pulse AI Telegram Bot...');
  bot.launch({ dropPendingUpdates: true });
  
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
