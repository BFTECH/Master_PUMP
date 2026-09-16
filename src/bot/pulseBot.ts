import { Telegraf, Markup, Context } from 'telegraf';
import dotenv from 'dotenv';
import https from 'https';
import { connectDB } from '../utils/db';
import { getRpcErrorsLast60s, startRpcHealthPolling } from '../utils/rpcHealth';
import { RpcPoolManager, RpcEndpoint } from '../providers/RpcPoolManager';
import { registerFomoWatchlistHandlers } from './handlers/fomoWatchlistHandlers';
import { describePm2App, verdictEmoji, formatSweepCounts } from './processStatus';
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
        `🚫 <b>PRIVATE ACCESS REQUIRED</b>\n\n` +
        `Hello Administrator. To use this bot you must be an authorized member.\n\n` +
        `Step 1: Join the private group using the button.\n` +
        `Step 2: Tap the button to validate your access.`,
        {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '🔗 Request Group Access', url: inviteUrl }],
              [{ text: '✅ I already joined, validate access', callback_data: 'validate_access' }]
            ]
          }
        }
      );
    } else {
      await ctx.reply(
        `🚫 *CONFIGURATION ERROR*\n\n` +
        `Could not verify your access to the team group (invalid LOG_GROUP_ID).`,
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
  if (ms === 0) return '⬛⬛⬛⬛⬛ NO DATA';
  if (ms < 200) return '🟩🟩🟩🟩🟩 EXCELLENT';
  if (ms < 600) return '🟩🟩🟩🟨🟨 GOOD';
  if (ms < 1500) return '🟨🟨🟨🟧🟧 FAIR';
  if (ms < 3000) return '🟧🟧🟧🟥🟥 SLOW';
  return '🟥🟥🟥🟥🟥 CRITICAL';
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

export async function getPm2Apps(): Promise<any[]> {
  const data = await getCachedPm2List();
  if (!data) return [];
  try {
    const list = JSON.parse(data);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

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

/**
 * Newest line of the identity sweep's state file, evaluated by the same pure
 * evaluator the Telegram watchdog uses.
 *
 * WHY THE PANEL READS THIS FILE INSTEAD OF PM2
 * -------------------------------------------
 * PM2 can only say "stopped", which is the sweep's state BOTH after a good pass and
 * after a failed one (verified live: exit_code=1 → stopped), and it stores no exit
 * time. The state file carries the three things the operator actually needs: the
 * verdict of the last pass, the real finish time, and the counts PM2 never sees
 * (rotaciones, drift, handles reciclados, tope del work set).
 *
 * Both readers share the path (IDENTITY_SWEEP_STATE_PATH) and the evaluator, so the
 * panel and the alerts can never contradict each other.
 */
export interface HealthLine {
  emoji: string;
  /** One sentence, already phrased for a human. No leading label, no markdown header. */
  text: string;
  /** Counts that need a decision, for callers that want to print them separately. */
  drift?: number;
  handleRecycled?: number;
}

/**
 * The identity sweep's verdict, read from its own state file.
 *
 * Returns null when nothing can be read — a caller must never turn that into a
 * green line ("cannot read" is not "healthy", the lesson of the whole 09-15
 * incident).
 */
export async function getIdentitySweepHealth(): Promise<HealthLine | null> {
  try {
    const fs = require('fs');
    const { IDENTITY_SWEEP_STATE_PATH } = require('../workers/IdentitySweepHealthCron');
    const { parseSweepState, evaluateIdentitySweep } = require('../engines/fomo/IdentitySweepHealth');
    const { config } = require('../shared/config');

    // Missing file and unreadable file are different faults ("never ran" vs "cannot
    // read it"), so ENOENT is the only case reported as missing.
    let state: any;
    let raw: string | null = null;
    try {
      raw = fs.readFileSync(IDENTITY_SWEEP_STATE_PATH, 'utf8');
    } catch (err: any) {
      state =
        err && err.code === 'ENOENT'
          ? { kind: 'missing' }
          : { kind: 'unreadable', parseError: err?.message || 'no se pudo leer' };
    }
    if (raw !== null) {
      state = parseSweepState(raw) || { kind: 'unreadable', parseError: 'JSON inválido o no es un objeto' };
    }

    const verdict = evaluateIdentitySweep(state, Date.now(), config.fomoIdentitySweepStaleHours * 3600 * 1000);
    return {
      emoji: verdictEmoji(verdict.status),
      text: verdict.reason,
      drift: state.drift ?? 0,
      handleRecycled: state.handleRecycled ?? 0,
    };
  } catch (err: any) {
    return null;
  }
}

/**
 * The monitor's REAL scope (identity index ∩ Kolscan), published to Redis by
 * `pulse-fomo` and evaluated with the same pure rules as its watchdog.
 *
 * This replaces a hardcoded `🟢 FOMO Source: ONLINE`: on 2026-09-15 the scope was
 * zero — no signals — while that line was green.
 */
export async function getMonitorScopeHealth(): Promise<HealthLine | null> {
  try {
    const { readScopeReport } = require('../engines/fomo/MonitorScopeState');
    const { evaluateMonitorScope } = require('../workers/MonitorScopeHealthCron');
    const { config } = require('../shared/config');

    const state = await readScopeReport();
    const verdict = evaluateMonitorScope(state, Date.now(), config.fomoMonitorMinScope);
    return { emoji: verdictEmoji(verdict.status === 'unknown' ? 'unknown' : verdict.status), text: verdict.reason };
  } catch (err: any) {
    return null;
  }
}

/**
 * The sweep section of the panel. Kept separate from `getIdentitySweepHealth` so
 * `/status` can print the SAME verdict as a one-liner without copying the layout.
 */
async function buildIdentitySweepSection(): Promise<string> {
  const health = await getIdentitySweepHealth();
  if (!health) {
    return `*🧠 Barrido de identidades*\n  ⚪ no se pudo leer el estado\n\n`;
  }

  let section = `*🧠 Barrido de identidades*\n  ${health.emoji} ${health.text}\n`;
  // The reason already carries the counts the verdict acted on; this extra line
  // exists only for what needs a DECISION and persists (drift and recycled handles
  // are never rotated by the sweep, on purpose). Rotations are left out: the index
  // converging is not a fault.
  if ((health.drift ?? 0) > 0 || (health.handleRecycled ?? 0) > 0) {
    section += `  Detalle: ${formatSweepCounts({ drift: health.drift, handleRecycled: health.handleRecycled })}\n`;
  }
  return section + `\n`;
}

export async function buildDetailedRpcHealthPanel(): Promise<string> {
  const endpoints = RpcPoolManager.getEndpoints();
  const errRpc = await getRpcErrorsLast60s();

  let panel = `🩺 *DETAILED RPC HEALTH*\n${'━'.repeat(28)}\n\n`;

  // Per-endpoint section
  for (const ep of endpoints) {
    const creditsUsed = await RpcPoolManager.getCreditsUsed(ep.name);
    const failPct = Math.round(ep.failureRate * 100);
    const displayName = endpointDisplayName(ep);
    const icon = endpointIcon(ep.type);

    // An endpoint is BORN `HEALTHY` (latencyMs 0, failureRate 0 — see
    // RpcPoolManager), so "HEALTHY" on a never-probed endpoint is not a result, it
    // is a default. Printing 🟢 there puts an unverified endpoint at the same level
    // as a measured one; the state is left alone (the pool uses it to route) and
    // only the LABEL stops claiming health without evidence.
    const probed = ep.latencyMs > 0 || ep.failureRate > 0 || ep.consecutiveFailures > 0;
    panel += `  ${ep.state === 'HEALTHY' && !probed ? '⚪ SIN PROBAR' : `${stateEmoji(ep.state)} ${ep.state}`}`;
    if (ep.latencyMs > 0) {
      panel += ` | ${latencyBar(ep.latencyMs)} (${ep.latencyMs}ms)`;
    } else {
      panel += ` | ${latencyBar(0)}`;
    }
    panel += `\n`;
    panel += `  📊 Credits today: \`${creditsUsed.toLocaleString()}\` / ${ep.budgetLimit.toLocaleString()}\n`;
    panel += `  💔 Failures: ${failPct}%`;
    if (ep.consecutiveFailures > 0) {
      panel += ` (${ep.consecutiveFailures} consecutive)`;
    }
    panel += `\n`;

    // Show quarantine time remaining if quarantined
    if (ep.state === 'QUARANTINED') {
      const elapsed = Date.now() - ep.lastStateTransition;
      const remaining = Math.max(0, 60000 - elapsed);
      if (remaining > 0) {
        panel += `  ⏳ Quarantine: ${Math.ceil(remaining / 1000)}s remaining\n`;
      }
    }

    panel += `\n`;
  }

  // RPC errors summary
  if (errRpc === 0) {
    panel += `*📊 RPC Errors (last minute)*\n  ✅ No aborts or recent errors\n\n`;
  } else {
    const severity = errRpc <= 3 ? '🟨' : errRpc <= 8 ? '🟧' : '🟥';
    panel += `*📊 RPC Errors (last minute)*\n  ${severity} *${errRpc}* network/429 errors\n\n`;
  }

  // Pool summary. The count keeps its old meaning (endpoints not marked bad), and a
  // second line states how much of it is EVIDENCE: "5/5 operational" read as "all
  // verified" is how an unprobed endpoint hides a dead one.
  const healthy = endpoints.filter(e => e.state === 'HEALTHY').length;
  const total = endpoints.length;
  const unprobed = endpoints.filter(
    e => e.state === 'HEALTHY' && e.latencyMs === 0 && e.failureRate === 0 && e.consecutiveFailures === 0
  ).length;
  const poolHealth = healthy === total ? '🟢' : healthy >= total / 2 ? '🟡' : '🔴';
  panel += `*🏊 Global Pool*\n`;
  panel += `  ${poolHealth} ${healthy}/${total} endpoints operational\n`;
  if (unprobed > 0) {
    panel += `  ⚪ ${unprobed}/${total} sin una sola medición (HEALTHY es su estado inicial, no un resultado)\n`;
  }
  panel += `\n`;

  // PM2 process stats.
  // BUG-12 FIX: cached pm2 jlist, so a dashboard refresh never blocks the loop.
  // Each line is judged by the KIND of job (see processStatus.ts): a one-shot cron
  // is judged by its last pass, a long-running app by being online. The old rule
  // (`online ? 🟢 : 🔴`) painted the daily identity sweep red 23 h out of every 24.
  const apps = await getPm2Apps();
  if (apps.length > 0) {
    panel += `*🤖 System Processes (PM2)*\n`;
    for (const app of apps) {
      const { emoji, name, detail } = describePm2App(app, Date.now());
      panel += `  ${emoji} *${name}* | ${detail}\n`;
    }
    panel += `\n`;
  } else {
    panel += `*🤖 System Processes (PM2)*\n  ⚠️ Unavailable\n\n`;
  }

  // The sweep's own verdict, not an inference from PM2 (see the function's doc).
  const sweepSection = await buildIdentitySweepSection();
  if (sweepSection) panel += sweepSection;

  panel += `🕐 _Updated: ${new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'UTC' })} UTC_`;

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
  const text = (ctx as any).message?.text || '';
  const payload = text.split(' ')[1];

  if (payload === 'preview' || payload === 'client' || payload === 'subscriber') {
    await handlePublicStart(ctx);
    return;
  }

  if (isMasterAdmin(ctx.from?.id)) {
    if (ctx.from) {
      await ctx.deleteMessage().catch(() => {});
    }
    // Present Master Admin dashboard with quick preview button
    await ctx.reply(
      `👑 <b>MASTER ADMIN CONSOLE</b>\n\n` +
      `Welcome Administrator (<code>1100961095</code>).\n\n` +
      `Select an option below:`,
      {
        parse_mode: 'HTML',
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback('📊 Admin Dashboard', 'nav:home')],
          [Markup.button.callback('👤 Preview Subscriber Flow', 'sub:preview_client')],
        ]).reply_markup,
      }
    );
  } else {
    await handlePublicStart(ctx);
  }
});

bot.action('sub:preview_client', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  await handlePublicStart(ctx);
});

bot.command(['preview', 'client', 'free', 'suscriptor'], async (ctx) => {
  await handlePublicStart(ctx);
});

bot.command('id', (ctx) => {
  ctx.reply(`🆔 *Chat Information*\n\n` +
    `👤 *User ID:* \`${ctx.from?.id}\`\n` +
    `📍 *This Chat/Group:* \`${ctx.chat?.id}\``,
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

// Public subscription commands (English + Spanish aliases)
bot.command(['my_account', 'mi_cuenta'], async (ctx) => {
  await handlePublicStatus(ctx);
});

bot.command(['pay', 'pagar'], async (ctx) => {
  await handlePayOptions(ctx);
});

bot.command(['help', 'ayuda', 'soporte'], async (ctx) => {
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
    await ctx.reply(`⚠️ Error generating track record: ${err.message}`);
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
  .then(async () => {
    console.log('🚀 Telegram Bot operational');
    try {
      await bot.telegram.setMyDescription(
`🔥 FOMO RADAR | SMART MONEY MONITOR

We track 700+ verified Elite Solana traders and Smart Money wallets in real time.

When they buy, you get instant high-conviction signals:

🎯 Trader Identity & Track Record
💰 Token, Entry Price & Inflow
📊 Market Cap & Live Liquidity
💎 Signal Classification (Moon & Super Moon)
⚡ Sub-second on-chain alerts

📢 Free community channel: @fomoradar_free
💎 VIP passes from $99/week`
      );
      await bot.telegram.setMyShortDescription(
        'Real-time Solana Smart Money & FOMO signals. Free channel: @fomoradar_free'
      );
    } catch (e) {}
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
