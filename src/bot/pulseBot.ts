import { Telegraf, Markup, Context } from 'telegraf';
import dotenv from 'dotenv';
import https from 'https';
import { connectDB } from '../utils/db';
import { getRpcErrorsLast60s, startRpcHealthPolling } from '../utils/rpcHealth';
import { RpcPoolManager, RpcEndpoint } from '../providers/RpcPoolManager';
import { registerFomoWatchlistHandlers } from './handlers/fomoWatchlistHandlers';
import {
  handlePublicStart,
  handlePublicStatus,
  handlePayOptions,
  handlePublicHelp,
  handleIncomingTxText,
  registerSubscriptionHandlers,
} from './handlers/subscriptionHandlers';

dotenv.config();

const bot = new Telegraf(process.env.TELEGRAM_TOKEN || '', {
  telegram: { agent: new https.Agent({ family: 4 }) }
});
// BUG-13 FIX: Removed debug console.log that leaked token metadata

// ─── AUTH: STRICT MASTER ADMIN (1100961095) ──────────────────────────────────
export const MASTER_ADMIN_ID = 1100961095;

export const isMasterAdmin = (userId?: number): boolean => {
  return userId === MASTER_ADMIN_ID;
};

const inviteLinkCache = new Map<number, { url: string, expiry: number }>();
const authorizationCache = new Map<number, { authorized: boolean; cachedAt: number }>();
const AUTH_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// ─── AUTH MIDDLEWARE ──────────────────────────────────────────────────────────
bot.use(async (ctx, next) => {
  if (!ctx.from) return next();
  const userId = ctx.from.id;

  const isAdminUser = isMasterAdmin(userId);

  // 1. Usuarios NO administradores: bifurcar hacia módulo de suscripciones
  if (!isAdminUser) {
    // Si intenta ejecutar cualquier callback query administrativo, bloquear de inmediato
    if (ctx.callbackQuery) {
      const data = (ctx.callbackQuery as any).data || '';
      if (
        data.startsWith('nav:') ||
        data.startsWith('status:') ||
        data.startsWith('fomo:') ||
        data.startsWith('toggle:') ||
        data.startsWith('settings:') ||
        data === 'validate_access'
      ) {
        await ctx.answerCbQuery('🚫 Acceso Denegado.', { show_alert: true }).catch(() => {});
        return;
      }
    }
    // Permitir acceso a los comandos y callbacks de suscripción
    return next();
  }

  let isAuthorized = false;
  const logGroupId = process.env.LOG_GROUP_ID;

  if (logGroupId) {
    const isValidateCb = ctx.callbackQuery && (ctx.callbackQuery as any).data === 'validate_access';
    const cached = authorizationCache.get(userId);
    if (!isValidateCb && cached && (Date.now() - cached.cachedAt) < AUTH_CACHE_TTL_MS) {
      isAuthorized = cached.authorized;
    } else {
      try {
        const member = await ctx.telegram.getChatMember(logGroupId, userId);
        isAuthorized = ['member', 'administrator', 'creator', 'restricted'].includes(member.status);
      } catch (err) {
        isAuthorized = false;
      }
      authorizationCache.set(userId, { authorized: isAuthorized, cachedAt: Date.now() });
    }
  } else {
    isAuthorized = true;
  }

  if (!isAuthorized) {
    if (ctx.callbackQuery && (ctx.callbackQuery as any).data === 'validate_access') {
      await ctx.answerCbQuery('⏳ Aún no has sido aprobado en el grupo o no te has unido.', { show_alert: true }).catch(() => {});
      return;
    }
    if (ctx.callbackQuery) {
      await ctx.answerCbQuery().catch(() => {});
    }

    let inviteUrl = '';
    if (logGroupId) {
      const cached = inviteLinkCache.get(userId);
      if (cached && cached.expiry > Date.now()) {
        inviteUrl = cached.url;
      } else {
        try {
          const invite = await ctx.telegram.createChatInviteLink(logGroupId, {
            creates_join_request: true,
            name: `Auth: ${ctx.from.first_name}`
          });
          inviteUrl = invite.invite_link;
          inviteLinkCache.set(userId, { url: inviteUrl, expiry: Date.now() + 1000 * 60 * 60 * 24 });
        } catch (e) {
          // Fallback if bot lacks permissions
        }
      }
    }

    if (inviteUrl) {
      await ctx.reply(
        `🚫 <b>ACCESO PRIVADO REQUERIDO</b>\n\n` +
        `Hola Administrador. Para usar el bot debes pertenecer al grupo de socios.\n\n` +
        `Paso 1: Únete al grupo privado usando el botón.\n` +
        `Paso 2: Toca el botón para validar tu acceso.`,
        {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '🔗 Solicitar acceso al Grupo', url: inviteUrl }],
              [{ text: '✅ Ya me uní, validar mi acceso', callback_data: 'validate_access' }]
            ]
          }
        }
      );
    } else {
      await ctx.reply(
        `🚫 *ERROR DE CONFIGURACIÓN*\n\n` +
        `No se pudo verificar tu acceso al grupo de socios (LOG_GROUP_ID inválido).`,
        { parse_mode: 'Markdown' }
      );
    }
    return;
  }
  return next();
});

bot.action('validate_access', async (ctx) => {
  await ctx.answerCbQuery('✅ Acceso validado').catch(() => {});
  authorizationCache.delete(ctx.from!.id);
  await ctx.deleteMessage().catch(() => { });
  await sendOrEditDashboard(ctx, false);
});

// ─── SINGLE-BUTTON MENU ─────────────────────────────────────────────────────
// Removed legacy static menu

// ─── CONNECT DB & START HEALTH POLLING ───────────────────────────────────────
connectDB();
startRpcHealthPolling(undefined, 60000);

const botDescription = `🚀 Master Pump Bot v4.0\n\nBot privado de monitoreo de infraestructura RPC para Solana.\n\n🩺 Panel de Salud RPC: Estado detallado de cada endpoint, latencias, circuit breakers y créditos.`;

// ─── RPC HEALTH PANEL HELPERS ────────────────────────────────────────────────
function stateEmoji(state: string): string {
  switch (state) {
    case 'HEALTHY': return '🟢';
    case 'DEGRADED': return '🟡';
    case 'PROBATION': return '🟠';
    case 'QUARANTINED': return '🔴';
    default: return '⚪';
  }
}

function latencyBar(ms: number): string {
  if (ms === 0) return '⬛⬛⬛⬛⬛ SIN DATOS';
  if (ms < 200) return '🟩🟩🟩🟩🟩 EXCELENTE';
  if (ms < 600) return '🟩🟩🟩🟨🟨 BUENA';
  if (ms < 1500) return '🟨🟨🟨🟧🟧 ACEPTABLE';
  if (ms < 3000) return '🟧🟧🟧🟥🟥 LENTA';
  return '🟥🟥🟥🟥🟥 CRÍTICA';
}

function endpointIcon(type: string): string {
  switch (type) {
    case 'validationcloud': return '🌐';
    case 'quicknode': return '⚡';
    case 'alchemy': return '🔵';
    case 'getblock': return '🟠';
    case 'helius': return '🔑';
    default: return '⚪';
  }
}

function endpointDisplayName(ep: RpcEndpoint): string {
  if (ep.type === 'validationcloud') return 'ValidationCloud';
  if (ep.type === 'quicknode') return 'QuickNode';
  if (ep.type === 'alchemy') return 'Alchemy';
  if (ep.type === 'getblock') return 'Shyft / GetBlock';
  if (ep.type === 'helius') return `Helius (${ep.name})`;
  return ep.name.charAt(0).toUpperCase() + ep.name.slice(1);
}

// BUG-12 FIX: Cached async PM2 list to avoid blocking the event loop
let pm2Cache: { data: string | null; cachedAt: number } = { data: null, cachedAt: 0 };
const PM2_CACHE_TTL_MS = 15000; // 15 seconds

async function getCachedPm2List(): Promise<string | null> {
  if (Date.now() - pm2Cache.cachedAt < PM2_CACHE_TTL_MS && pm2Cache.data !== null) {
    return pm2Cache.data;
  }
  try {
    const { exec } = require('child_process');
    const customPath = `${process.env.PATH || ''}:/usr/local/bin:/usr/bin:/bin:/root/.nvm/versions/node/v20.0.0/bin`;
    const output = await new Promise<string>((resolve, reject) => {
      exec('pm2 jlist || npx --no-install pm2 jlist', { encoding: 'utf8', timeout: 5000, env: { ...process.env, PATH: customPath } }, (err: any, stdout: string) => {
        if (err || !stdout || !stdout.trim().startsWith('[')) {
          reject(err || new Error('Invalid PM2 output'));
        } else {
          resolve(stdout.trim());
        }
      });
    });
    pm2Cache = { data: output, cachedAt: Date.now() };
    return output;
  } catch (e: any) {
    return pm2Cache.data; // Return stale cache on failure
  }
}

export async function buildDetailedRpcHealthPanel(): Promise<string> {
  const endpoints = RpcPoolManager.getEndpoints();
  const errRpc = await getRpcErrorsLast60s();

  let panel = `🩺 *SALUD DETALLADA DE RPCs*\n${'━'.repeat(28)}\n\n`;

  // Per-endpoint section
  for (const ep of endpoints) {
    const creditsUsed = await RpcPoolManager.getCreditsUsed(ep.name);
    const failPct = Math.round(ep.failureRate * 100);
    const displayName = endpointDisplayName(ep);
    const icon = endpointIcon(ep.type);

    panel += `${icon} *${displayName}*\n`;
    panel += `  ${stateEmoji(ep.state)} ${ep.state}`;
    if (ep.latencyMs > 0) {
      panel += ` | ${latencyBar(ep.latencyMs)} (${ep.latencyMs}ms)`;
    } else {
      panel += ` | ${latencyBar(0)}`;
    }
    panel += `\n`;
    panel += `  📊 Créditos hoy: \`${creditsUsed.toLocaleString()}\` / ${ep.budgetLimit.toLocaleString()}\n`;
    panel += `  💔 Fallos: ${failPct}%`;
    if (ep.consecutiveFailures > 0) {
      panel += ` (${ep.consecutiveFailures} consecutivos)`;
    }
    panel += `\n`;

    // Show quarantine time remaining if quarantined
    if (ep.state === 'QUARANTINED') {
      const elapsed = Date.now() - ep.lastStateTransition;
      const remaining = Math.max(0, 60000 - elapsed);
      if (remaining > 0) {
        panel += `  ⏳ Cuarentena: ${Math.ceil(remaining / 1000)}s restantes\n`;
      }
    }

    panel += `\n`;
  }

  // RPC errors summary
  if (errRpc === 0) {
    panel += `*📊 Errores RPC (último minuto)*\n  ✅ Sin abortos ni errores recientes\n\n`;
  } else {
    const severity = errRpc <= 3 ? '🟨' : errRpc <= 8 ? '🟧' : '🟥';
    panel += `*📊 Errores RPC (último minuto)*\n  ${severity} *${errRpc}* errores de red/429\n\n`;
  }

  // Pool summary
  const healthy = endpoints.filter(e => e.state === 'HEALTHY').length;
  const total = endpoints.length;
  const poolHealth = healthy === total ? '🟢' : healthy >= total / 2 ? '🟡' : '🔴';
  panel += `*🏊 Pool General*\n`;
  panel += `  ${poolHealth} ${healthy}/${total} endpoints operativos\n\n`;

  // PM2 Process Stats (Uptime and Restart Count)
  // BUG-12 FIX: Use cached pm2 jlist to avoid blocking the event loop on every dashboard request
  try {
    const pm2Data = await getCachedPm2List();
    if (pm2Data) {
      const list = JSON.parse(pm2Data);
      panel += `*🤖 Procesos del Sistema (PM2)*\n`;
      for (const app of list) {
        const name = app.name;
        const statusEmoji = app.pm2_env.status === 'online' ? '🟢' : '🔴';
        const restarts = app.pm2_env.restart_time;
        const uptimeMs = Date.now() - app.pm2_env.pm_uptime;
        
        let uptimeStr = '';
        const uptimeSec = Math.floor(uptimeMs / 1000);
        if (uptimeSec < 60) {
          uptimeStr = `${uptimeSec}s`;
        } else if (uptimeSec < 3600) {
          uptimeStr = `${Math.floor(uptimeSec / 60)}m`;
        } else {
          const hrs = Math.floor(uptimeSec / 3600);
          const mins = Math.floor((uptimeSec % 3600) / 60);
          uptimeStr = `${hrs}h ${mins}m`;
        }
        panel += `  ${statusEmoji} *${name}* | Uptime: \`${uptimeStr}\` | Reinicios: \`${restarts}\`\n`;
      }
      panel += `\n`;
    } else {
      panel += `*🤖 Procesos del Sistema (PM2)*\n  ⚠️ No disponible\n\n`;
    }
  } catch (err) {
    panel += `*🤖 Procesos del Sistema (PM2)*\n  ⚠️ No disponible\n\n`;
  }

  panel += `🕐 _Actualizado: ${new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' })} UTC_`;

  return panel;
}

// ─── COMMANDS ────────────────────────────────────────────────────────────────

// Helper for the new dashboard
export async function sendOrEditDashboard(ctx: Context, isEdit: boolean = true) {
  const { buildDashboardMenu } = require('./handlers/fomoWatchlistHandlers');
  const { text, keyboard } = await buildDashboardMenu();
  try {
    if (isEdit && ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
    } else {
      await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
    }
  } catch (err: any) {
    if (err.message && !err.message.includes('message is not modified')) {
      await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
    }
  }
}

bot.start(async (ctx) => {
  if (isMasterAdmin(ctx.from?.id)) {
    if (ctx.from) {
      await ctx.deleteMessage().catch(() => {});
    }
    await sendOrEditDashboard(ctx, false);
  } else {
    await handlePublicStart(ctx);
  }
});

bot.command('id', (ctx) => {
  ctx.reply(`🆔 *Información del Chat*\n\n` +
    `👤 *Usuario:* \`${ctx.from?.id}\`\n` +
    `📍 *Este Chat/Grupo:* \`${ctx.chat?.id}\``,
    { parse_mode: 'Markdown' });
});

bot.command('menu', async (ctx) => {
  if (isMasterAdmin(ctx.from?.id)) {
    await ctx.deleteMessage().catch(() => {});
    await sendOrEditDashboard(ctx, false);
  } else {
    await handlePublicStart(ctx);
  }
});

bot.command('status', async (ctx) => {
  if (isMasterAdmin(ctx.from?.id)) {
    await ctx.deleteMessage().catch(() => {});
    const { renderStatus } = require('./handlers/fomoWatchlistHandlers');
    await renderStatus(ctx, false);
  } else {
    await handlePublicStatus(ctx);
  }
});

// Comandos públicos del módulo de suscripción
bot.command('mi_cuenta', async (ctx) => {
  await handlePublicStatus(ctx);
});

bot.command('pagar', async (ctx) => {
  await handlePayOptions(ctx);
});

bot.command(['ayuda', 'soporte'], async (ctx) => {
  await handlePublicHelp(ctx);
});

bot.command(['trackrecord', 'stats'], async (ctx) => {
  if (!isMasterAdmin(ctx.from?.id)) {
    await handlePublicStatus(ctx);
    return;
  }
  await ctx.deleteMessage().catch(() => {});
  try {
    const { WeeklyClassReportCron } = require('../workers/WeeklyClassReportCron');
    const cronInstance = new WeeklyClassReportCron();
    const text = await cronInstance.generateReportText(7);
    await ctx.reply(text, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
  } catch (err: any) {
    await ctx.reply(`⚠️ Error al generar el track record: ${err.message}`);
  }
});

// Listener de mensajes de texto para captura y verificación automática de firmas de pago Solana
bot.on('text', async (ctx, next) => {
  const handled = await handleIncomingTxText(ctx);
  if (!handled) {
    return next();
  }
});

// ─── SUBSCRIPTION HANDLERS (PUBLIC) ─────────────────────────────────────────
registerSubscriptionHandlers(bot);

// ─── FOMO WATCHLIST HANDLERS (ADMIN ONLY) ───────────────────────────────────
registerFomoWatchlistHandlers(bot);

// ─── GLOBAL ERROR HANDLER ───────────────────────────────────────────────────
// By default Telegraf re-throws handler errors, which rejects the polling loop
// (`bot.launch().catch(...)`) and STOPS long-polling entirely — leaving the bot
// alive but deaf. Override it so a stale callback query (e.g. "query is too
// old") is logged instead of killing the poller.
bot.catch((err, ctx) => {
  const upd = (ctx.update || {}) as any;
  const cq = upd?.callback_query;
  console.error(
    `[bot.catch] ${(err as any)?.message || err}`,
    cq ? `(callback data=${cq.data})` : ''
  );
});

// ─── LAUNCH ──────────────────────────────────────────────────────────────────
bot.launch({ dropPendingUpdates: true })
  .then(() => {
    console.log('🚀 Bot de Telegram operativo (modo monitoreo RPC)');
  })
  .catch(err => {
    console.error('❌ FATAL ERROR on bot.launch:', err);
  });

// ─── GRACEFUL SHUTDOWN ───────────────────────────────────────────────────────
const gracefulStop = (signal: string): void => {
  console.log(`⏹️ Señal ${signal} recibida. Cerrando bot limpiamente...`);
  authorizationCache.clear();
  bot.stop(signal);
};

process.once('SIGINT', () => gracefulStop('SIGINT'));
process.once('SIGTERM', () => gracefulStop('SIGTERM'));
