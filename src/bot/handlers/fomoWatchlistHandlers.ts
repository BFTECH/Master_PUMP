import { Context, Markup, Telegraf } from 'telegraf';
import { fomoWatchlistService } from '../../engines/fomo/FomoWatchlistService';
import { signalSourceModeService } from '../../engines/fomo/SignalSourceModeService';
import { fomoAlertService } from '../../engines/fomo/FomoAlertService';
import { fomoSignalControlService } from '../../engines/fomo/FomoSignalControlService';
import { FomoWalletIndex } from '../../engines/fomo/FomoWalletIndex';

// Only handles verified by an INDEPENDENT AUTHORITY source are shown in the bot.
// 'unknown' (no source) and 'manual' are NOT independent authority verification,
// so they are excluded from Top Traders / search / stats.
const AUTHORITY_VERIFICATION_SOURCES = ['fomoscan_extension', 'fomoscan_api'];

// ─── Scraper health + live monitoring helpers ────────────────────────────────
/**
 * The scraper's state, as the WATCHDOG sees it.
 *
 * The `FOMO_SCRAPER_EXPECTED=false` declaration is checked first because that is the
 * only supported way to park the scraper: without this branch the screen showed
 * `🔴 no pass in 3000m` while the watchdog considered it declared off — the screen
 * contradicting the alert channel is how a real red stops being read as a red.
 */
async function getScraperHealthLine(): Promise<string> {
  try {
    const { config } = require('../../shared/config');
    if (!config.scraperExpected) {
      return `🤖 Scraper: 🟡 declarado apagado (FOMO_SCRAPER_EXPECTED=false)`;
    }

    const mongoose = require('mongoose');
    const doc = await mongoose.connection.db.collection('fomo_scraper_health').findOne({ _id: 'scraper' });
    if (!doc || !doc.lastPassAt) return `🤖 Scraper: ⚠️ no heartbeat`;
    const ageMin = Math.round((Date.now() - doc.lastPassAt) / 60000);
    if (doc.tokenExp && doc.tokenExp * 1000 < Date.now()) return `🤖 Scraper: 🔴 session expired`;
    if (ageMin > 10) return `🤖 Scraper: 🔴 no pass in ${ageMin}m`;
    return `🤖 Scraper: 🟢 active (${ageMin}m ago · ${doc.handlesCount ?? '?'} handles)`;
  } catch {
    return `🤖 Scraper: ⚠️ unknown`;
  }
}

/**
 * Feed buys of the last 24 h, or null when the query FAILED.
 *
 * It used to `return 0` on error, which reads on screen exactly like "a quiet day"
 * — a broken database connection displayed as a healthy zero. `null` lets the
 * caller say "unknown" instead of inventing a number.
 */
async function getRecentFeedBuys(): Promise<number | null> {
  try {
    const FomoBuyRecord = require('../../models/FomoBuyRecord').default;
    return await FomoBuyRecord.countDocuments({
      source: 'fomo_feed_signal',
      detectedAt: { $gte: new Date(Date.now() - 24 * 3600 * 1000) },
    });
  } catch {
    return null;
  }
}

/**
 * The `SYSTEM STATUS` block of `/status`.
 *
 * Every line here used to be a hardcoded `🟢 ... ONLINE / HEALTHY`, including
 * `FOMO Index: HEALTHY` — which was green on 2026-09-15 while the index was empty
 * and the channel mute, and `FOMO Source: ONLINE` while the monitor's scope was
 * zero. Each line now comes from the same source its own watchdog uses:
 *
 *   Bot / FOMO Resolver → PM2 (by kind of job, see processStatus.ts)
 *   FOMO Source         → the monitor's published scope (Redis), same evaluator
 *   FOMO Index          → the sweep section of the panel, from its state file
 */
async function buildSystemStatusLines(): Promise<string> {
  const { getPm2Apps, getMonitorScopeHealth } = require('../pulseBot');
  const { describePm2App } = require('../processStatus');

  const apps = await getPm2Apps();
  const appLine = (name: string, label: string): string => {
    const app = apps.find((a: any) => a.name === name);
    if (!app) return `⚪ ${label}: no está en PM2`;
    const { emoji, detail } = describePm2App(app, Date.now());
    return `${emoji} ${label}: ${detail}`;
  };

  const scope = await getMonitorScopeHealth();
  const scopeLine = scope
    ? `${scope.emoji} FOMO Source: ${scope.text}`
    : '⚪ FOMO Source: sin informe del monitor (Redis o el proceso `pulse-fomo`)';

  // FOMO Index is deliberately NOT repeated here: the panel below carries the sweep
  // section, read from the same state file, with the counts that need a decision.
  return [appLine('pulse-bot', 'Bot'), scopeLine, appLine('fomo-resolver-api', 'FOMO Resolver')].join('\n') + '\n';
}

/**
 * The three headline dots of the dashboard, every one DERIVED.
 *
 * They used to be literal strings (`🟢 System: ONLINE`, `🟢 FOMO Source: ONLINE`,
 * `🟢 RPC: HEALTHY`): a dashboard that cannot go red is not a dashboard. Each one
 * now reads the same source its watchdog does — PM2 for the processes, the monitor's
 * published scope for the signal source, the endpoint pool for RPC.
 */
async function buildDashboardHeadlineLines(): Promise<string> {
  const { getPm2Apps, getMonitorScopeHealth } = require('../pulseBot');

  const apps = await getPm2Apps();
  const core = ['pulse-bot', 'pulse-fomo', 'pulse-crons'];
  const down = core.filter((name) => {
    const app = apps.find((a: any) => a.name === name);
    return !app || app.pm2_env?.status !== 'online';
  });
  const systemLine =
    apps.length === 0
      ? '⚪ System: PM2 ilegible'
      : down.length === 0
        ? `🟢 System: ${core.length} procesos online`
        : `🔴 System: caído ${down.join(', ')}`;

  const scope = await getMonitorScopeHealth();
  const sourceLine = scope ? `${scope.emoji} FOMO Source: ${scope.text}` : '⚪ FOMO Source: sin informe del monitor';

  const { RpcPoolManager } = require('../../providers/RpcPoolManager');
  const endpoints = RpcPoolManager.getEndpoints();
  const total = endpoints.length;
  const healthy = endpoints.filter((e: any) => e.state === 'HEALTHY').length;
  const rpcEmoji = total === 0 ? '⚪' : healthy === total ? '🟢' : healthy >= total / 2 ? '🟡' : '🔴';
  const rpcLine = total === 0 ? `${rpcEmoji} RPC: pool no inicializado` : `${rpcEmoji} RPC: ${healthy}/${total} endpoints`;

  return `${systemLine}\n${sourceLine}\n${rpcLine}\n`;
}

export async function buildDashboardMenu(): Promise<{ text: string; keyboard: any }> {
  const stats = await fomoWatchlistService.getStats();
  const topTraders = await signalSourceModeService.getTopTraders();
  const blacklist = await signalSourceModeService.getBlacklist();
  const paused = await fomoSignalControlService.isPaused();
  const headline = await buildDashboardHeadlineLines();
  const time = new Date().toISOString().substring(11, 19) + ' UTC';

  const text = `🔥 *FOMO RADAR*\n\n` +
    headline +
    `🔔 Signals: ${paused ? '🔴 PAUSED' : '🟢 ACTIVE'}\n\n` +
    `👛 FOMO Wallets: ${stats.wallets}\n` +
    `👤 FOMO Handles: ${stats.handles}\n` +
    `👑 Top Traders: ${topTraders.length}/20\n` +
    `🚫 Blacklist: ${blacklist.length}\n\n` +
    `🕐 Last update: ${time}`;

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('🪙 Tokens', 'nav:tokens'), Markup.button.callback('👑 Top Traders', 'nav:top')],
    [Markup.button.callback('📈 Track Record', 'nav:trackrecord'), Markup.button.callback('📊 Status', 'nav:status')],
    [Markup.button.callback('🚫 Blacklist', 'nav:blacklist'), Markup.button.callback('⚙️ Settings', 'nav:settings')],
    [Markup.button.callback('👤 Preview Subscriber Flow', 'sub:preview_client')]
  ]);

  return { text, keyboard };
}

export async function renderStatus(ctx: Context, isEdit: boolean = true) {
  const stats = await fomoWatchlistService.getStats();
  const topTraders = await signalSourceModeService.getTopTraders();
  const blacklist = await signalSourceModeService.getBlacklist();
  const scraperLine = await getScraperHealthLine();
  const recentFeedBuys = await getRecentFeedBuys();
  const paused = await fomoSignalControlService.isPaused();
  const { buildDetailedRpcHealthPanel } = require('../pulseBot');
  const systemLines = await buildSystemStatusLines();
  let text = await buildDetailedRpcHealthPanel();

  const fomoStatus = `*FOMO SYSTEM*\n` +
    `🔔 Signals: ${paused ? '🔴 PAUSED' : '🟢 ACTIVE'}\n` +
    `👛 Wallets: ${stats.wallets}\n` +
    `👤 Handles: ${stats.handles}\n` +
    `👑 Top Traders: ${topTraders.length}/20\n` +
    `🚫 Blacklist: ${blacklist.length}\n` +
    // A failed query must not look like a quiet day: `null` is printed as unknown.
    `🔥 Feed BUYs (24h): ${recentFeedBuys === null ? '⚠️ unknown' : recentFeedBuys}\n` +
    `${scraperLine}\n\n`;

  const statusHeader = `📊 *SYSTEM STATUS*\n\n${systemLines}\n${fomoStatus}`;
  text = text.replace('🩺 *DETAILED RPC HEALTH*', `${statusHeader}🩺 *DETAILED RPC HEALTH*`);
  text = text.replace('🩺 *SALUD DETALLADA DE RPCs*', `${statusHeader}🩺 *DETAILED RPC HEALTH*`);

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('🔄 Refresh', 'status:refresh'), Markup.button.callback('🏠 Home', 'nav:home')]
  ]);

  try {
    if (isEdit && ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
    } else {
      await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
    }
  } catch (err: any) { }
}

async function renderTokens(ctx: Context) {
  const stats = await fomoWatchlistService.getStats();
  let text = `🪙 *FOMO TOKENS*\n\n`;

  if (fomoAlertService.recentSignals.length === 0) {
    text += `No recent FOMO activity.\n\n`;
  } else {
    for (const sig of fomoAlertService.recentSignals) {
      const timeStr = Math.floor((Date.now() - sig.timestamp) / 60000) + 'm ago';
      text += `🔥 *$${sig.title}*\n`;
      text += `👥 ${sig.buyers.map(b => '@' + b).join(' · ')}\n`;
      text += `🎯 Confidence: ${sig.confidence}%\n`;
      text += `🕐 ${timeStr}\n\n`;
    }
  }

  text += `🟢 Monitoring ${stats.wallets} active FOMO wallets...`;

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('🔄 Refresh', 'nav:tokens'), Markup.button.callback('🏠 Home', 'nav:home')]
  ]);

  try {
    await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
  } catch (err: any) { }
}

async function renderTopTraders(ctx: Context, page: number = 1) {
  const topTraders = await signalSourceModeService.getTopTraders();
  const blacklist = await signalSourceModeService.getBlacklist();
  // G0: Top Traders must consume the AUTHORITY source (FomoIdentity verified + active),
  // never the on-chain evidence collection (IdentityCorrelation).
  const FomoIdentity = require('../../models/FomoIdentity').default;
  const verifiedIdentities = await FomoIdentity.find({
    verified: true,
    isActive: true,
    verificationSource: { $in: AUTHORITY_VERIFICATION_SOURCES },
  }).lean();
  const uniqueHandles: string[] = Array.from(new Set<string>(verifiedIdentities.map((c: any) => c.handle.toLowerCase()))).sort();

  const ITEMS_PER_PAGE = 10;
  const totalPages = Math.max(1, Math.ceil(uniqueHandles.length / ITEMS_PER_PAGE));
  const actualPage = Math.max(1, Math.min(page, totalPages));

  let text = `👑 <b>TOP TRADERS</b>\n\nSelected: ${topTraders.length}/20\n\n`;
  
  if (topTraders.length > 0) {
    text += `⭐ ` + topTraders.map(t => `@${t}`).join('\n⭐ ') + `\n\n`;
  }

  const startIdx = (actualPage - 1) * ITEMS_PER_PAGE;
  const endIdx = startIdx + ITEMS_PER_PAGE;
  const pageItems = uniqueHandles.slice(startIdx, endIdx);

  text += `Page ${actualPage}/${totalPages}\n\n`;

  const buttons: any[][] = [];
  for (let i = 0; i < pageItems.length; i += 2) {
    const row = [];
    for (let j = 0; j < 2; j++) {
      if (i + j < pageItems.length) {
        const handle = pageItems[i + j];
        if (blacklist.includes(handle)) {
          // Blacklisted handles can't be Top Traders — clicking unblocks them.
          row.push(Markup.button.callback(`🚫 @${handle}`, `bl:rem:${handle}`));
        } else {
          const isSelected = topTraders.includes(handle);
          const mark = isSelected ? '⭐' : '⬜';
          const action = isSelected ? `tt:rem:${handle}` : `tt:add:${handle}`;
          row.push(Markup.button.callback(`${mark} @${handle}`, action));
        }
      }
    }
    buttons.push(row);
  }

  const navRow = [];
  if (actualPage > 1) navRow.push(Markup.button.callback('◀️ Prev', `tt:page:${actualPage - 1}`));
  if (actualPage < totalPages) navRow.push(Markup.button.callback('Next ▶️', `tt:page:${actualPage + 1}`));
  if (navRow.length > 0) buttons.push(navRow);

  buttons.push([Markup.button.callback('🔎 Search', 'tt:search'), Markup.button.callback('🗑 Clear Selection', 'tt:clear')]);
  buttons.push([Markup.button.callback('🚫 Blacklist', 'nav:blacklist'), Markup.button.callback('🏠 Home', 'nav:home')]);

  try {
    if (ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) });
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) });
    }
  } catch (err: any) { 
    require('../../shared/logger').logger.error(`[TopTraders] Error rendering menu: ${err.message}`);
  }
}

async function renderSearchResults(ctx: Context, query: string, isEdit: boolean = false) {
  const topTraders = await signalSourceModeService.getTopTraders();
  // G0: search must also list the AUTHORITY source (FomoIdentity verified + active).
  const FomoIdentity = require('../../models/FomoIdentity').default;
  const verifiedIdentities = await FomoIdentity.find({
    verified: true,
    isActive: true,
    verificationSource: { $in: AUTHORITY_VERIFICATION_SOURCES },
  }).lean();
  const uniqueHandles: string[] = Array.from(new Set<string>(verifiedIdentities.map((c: any) => c.handle.toLowerCase()))).sort();

  const results = uniqueHandles.filter(h => h.includes(query)).slice(0, 10);

  let text = `🔎 Results for: <code>${query}</code>\n\nSelected: ${topTraders.length}/20\n\n`;
  if (results.length === 0) text += `No matches found.\n`;

  const buttons: any[][] = [];
  for (let i = 0; i < results.length; i += 2) {
    const row = [];
    for (let j = 0; j < 2; j++) {
      if (i + j < results.length) {
        const handle = results[i + j];
        const isSelected = topTraders.includes(handle);
        const mark = isSelected ? '⭐' : '⬜';
        const action = isSelected ? `tt:rem:${handle}` : `tt:add:${handle}`;
        row.push(Markup.button.callback(`${mark} @${handle}`, action));
      }
    }
    buttons.push(row);
  }

  buttons.push([Markup.button.callback('🏠 Back', 'nav:top')]);

  try {
    if (isEdit && ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) });
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) });
    }
  } catch (err: any) { 
    require('../../shared/logger').logger.error(`[TopTraders] Error rendering search: ${err.message}`);
  }
}

async function renderBlacklist(ctx: Context, page: number = 1) {
  const blacklist = await signalSourceModeService.getBlacklist();
  // Same AUTHORITY-source pool as Top Traders: only verified + active handles.
  const FomoIdentity = require('../../models/FomoIdentity').default;
  const verifiedIdentities = await FomoIdentity.find({
    verified: true,
    isActive: true,
    verificationSource: { $in: AUTHORITY_VERIFICATION_SOURCES },
  }).lean();
  const uniqueHandles: string[] = Array.from(new Set<string>(verifiedIdentities.map((c: any) => c.handle.toLowerCase()))).sort();

  const ITEMS_PER_PAGE = 10;
  const totalPages = Math.max(1, Math.ceil(uniqueHandles.length / ITEMS_PER_PAGE));
  const actualPage = Math.max(1, Math.min(page, totalPages));

  let text = `🚫 <b>BLACKLIST</b>\n\nBlocked: ${blacklist.length}\n\n`;

  if (blacklist.length > 0) {
    text += `🚫 ` + blacklist.map(t => `@${t}`).join('\n🚫 ') + `\n\n`;
  } else {
    text += `No traders blocked.\n\n`;
  }

  const startIdx = (actualPage - 1) * ITEMS_PER_PAGE;
  const endIdx = startIdx + ITEMS_PER_PAGE;
  const pageItems = uniqueHandles.slice(startIdx, endIdx);

  text += `Page ${actualPage}/${totalPages}\n\n`;

  const buttons: any[][] = [];
  for (let i = 0; i < pageItems.length; i += 2) {
    const row = [];
    for (let j = 0; j < 2; j++) {
      if (i + j < pageItems.length) {
        const handle = pageItems[i + j];
        const isBlocked = blacklist.includes(handle);
        const mark = isBlocked ? '🚫' : '⬜';
        const action = isBlocked ? `bl:rem:${handle}` : `bl:add:${handle}`;
        row.push(Markup.button.callback(`${mark} @${handle}`, action));
      }
    }
    buttons.push(row);
  }

  const navRow = [];
  if (actualPage > 1) navRow.push(Markup.button.callback('◀️ Prev', `bl:page:${actualPage - 1}`));
  if (actualPage < totalPages) navRow.push(Markup.button.callback('Next ▶️', `bl:page:${actualPage + 1}`));
  if (navRow.length > 0) buttons.push(navRow);

  buttons.push([Markup.button.callback('🔎 Search', 'bl:search'), Markup.button.callback('🗑 Clear Blocklist', 'bl:clear')]);
  buttons.push([Markup.button.callback('👑 Top Traders', 'nav:top'), Markup.button.callback('🏠 Home', 'nav:home')]);

  try {
    if (ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) });
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) });
    }
  } catch (err: any) {
    require('../../shared/logger').logger.error(`[Blacklist] Error rendering menu: ${err.message}`);
  }
}

async function renderBlacklistSearchResults(ctx: Context, query: string, isEdit: boolean = false) {
  const blacklist = await signalSourceModeService.getBlacklist();
  const FomoIdentity = require('../../models/FomoIdentity').default;
  const verifiedIdentities = await FomoIdentity.find({
    verified: true,
    isActive: true,
    verificationSource: { $in: AUTHORITY_VERIFICATION_SOURCES },
  }).lean();
  const uniqueHandles: string[] = Array.from(new Set<string>(verifiedIdentities.map((c: any) => c.handle.toLowerCase()))).sort();

  const results = uniqueHandles.filter(h => h.includes(query)).slice(0, 10);

  let text = `🔎 Results for: <code>${query}</code>\n\nBlocked: ${blacklist.length}\n\n`;
  if (results.length === 0) text += `No matches found.\n`;

  const buttons: any[][] = [];
  for (let i = 0; i < results.length; i += 2) {
    const row = [];
    for (let j = 0; j < 2; j++) {
      if (i + j < results.length) {
        const handle = results[i + j];
        const isBlocked = blacklist.includes(handle);
        const mark = isBlocked ? '🚫' : '⬜';
        const action = isBlocked ? `bl:rem:${handle}` : `bl:add:${handle}`;
        row.push(Markup.button.callback(`${mark} @${handle}`, action));
      }
    }
    buttons.push(row);
  }

  buttons.push([Markup.button.callback('🏠 Back', 'nav:blacklist')]);

  try {
    if (isEdit && ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) });
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) });
    }
  } catch (err: any) {
    require('../../shared/logger').logger.error(`[Blacklist] Error rendering search: ${err.message}`);
  }
}

/**
 * Re-render the correct view after a blacklist add/remove. A blacklist toggle
 * can originate from three screens (Top Traders list, Blacklist list, or
 * Blacklist search results), so we infer the source from the message text.
 */
async function reRenderAfterBlacklistToggle(ctx: Context) {
  const cq = ctx.callbackQuery;
  const msgText = cq?.message && 'text' in cq.message ? cq.message.text : '';
  if (msgText.includes('TOP TRADERS')) {
    const pageMatch = msgText.match(/Page (\d+)\//);
    return renderTopTraders(ctx, pageMatch ? parseInt(pageMatch[1], 10) : 1);
  }
  if (msgText.includes('Results for:')) {
    const match = msgText.match(/Results for:\s*([^\n]+)/);
    if (match) return renderBlacklistSearchResults(ctx, match[1], true);
    return renderBlacklist(ctx, 1);
  }
  const pageMatch = msgText.match(/Page (\d+)\//);
  return renderBlacklist(ctx, pageMatch ? parseInt(pageMatch[1], 10) : 1);
}

async function renderSettings(ctx: Context) {
  const paused = await fomoSignalControlService.isPaused();
  const SystemConfig = require('../../models/SystemConfig').default;
  const workSetDoc = await SystemConfig.findOne({ key: 'pulse_config' }).lean();
  const workSetLimit = [50, 80, 100].includes(workSetDoc?.fomoWorkSetLimit) ? workSetDoc.fomoWorkSetLimit : null;

  const text = `⚙️ *SETTINGS*\n\n` +
    `🔔 Señales: ${paused ? '🔴 PAUSADAS' : '🟢 ACTIVAS'}\n\n` +
    `🎯 *Work Set del scraper*\n` +
    `  Modo: ${workSetLimit ? 'Top-' + workSetLimit + ' (leaderboard 24h)' : 'Lista completa (legacy)'}\n` +
    `  ${workSetLimit ? 'Se refresca cada hora automáticamente.' : 'Crawlea todos los handles del archivo estático.'}\n\n` +
    (paused
      ? `El envío de alertas a Telegram está pausado. Los eventos siguen registrándose en la BD (ledger + ROI).`
      : `Las alertas se envían a Telegram en tiempo real al detectar un BUY.`);

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback(paused ? '▶️ Reanudar señales' : '⏸ Pausar señales', 'signals:toggle')],
    [Markup.button.callback('🎯 50', 'workset:50'), Markup.button.callback('🎯 80', 'workset:80'), Markup.button.callback('🎯 100', 'workset:100')],
    [Markup.button.callback('⬛ Lista completa', 'workset:off')],
    [Markup.button.callback('🏠 Home', 'nav:home')]
  ]);
  try {
    if (ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
    } else {
      await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
    }
  } catch (err: any) { }
}

const searchStates = new Map<number, { active: boolean, expires: number }>();
const blacklistSearchStates = new Map<number, { active: boolean, expires: number }>();

export function registerFomoWatchlistHandlers(bot: Telegraf): void {
  // Notifies the FOMO signals group when the scraper work-set config changes.
  async function notifyGroup(message: string) {
    try {
      const { config } = require('../../shared/config');
      const { getSystemConfig } = require('../../models/SystemConfig');
      const sys = await getSystemConfig();
      const chatId = sys.alertChannelId || config.pulseAlertChatId;
      if (!chatId) return;
      await bot.telegram.sendMessage(chatId, message, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
    } catch (e: any) {
      require('../../shared/logger').logger.error(`[WorkSet] group notify failed: ${e.message}`);
    }
  }
  // Navigation
  bot.action('nav:home', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const { sendOrEditDashboard } = require('../pulseBot');
    await sendOrEditDashboard(ctx, true);
  });

  bot.action('nav:tokens', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    await renderTokens(ctx);
  });

  bot.action('nav:top', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    await renderTopTraders(ctx, 1);
  });

  bot.action('nav:blacklist', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    await renderBlacklist(ctx, 1);
  });

  bot.action('nav:status', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    await renderStatus(ctx, true);
  });

  bot.action('nav:trackrecord', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    try {
      const { WeeklyClassReportCron } = require('../../workers/WeeklyClassReportCron');
      const cronInstance = new WeeklyClassReportCron();
      const text = await cronInstance.generateReportText(7);
      const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Refresh', 'nav:trackrecord'), Markup.button.callback('🏠 Home', 'nav:home')]
      ]);
      await ctx.editMessageText(text, { parse_mode: 'HTML', ...keyboard });
    } catch (err: any) {
      await ctx.editMessageText(`⚠️ Error al generar el track record: ${err.message}`, {
        ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Home', 'nav:home')]])
      });
    }
  });

  bot.action('status:refresh', async (ctx) => {
    await ctx.answerCbQuery('🔄 Refreshing...').catch(() => {});
    await renderStatus(ctx, true);
  });

  bot.action('nav:settings', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    await renderSettings(ctx);
  });

  bot.action('signals:toggle', async (ctx) => {
    const paused = await fomoSignalControlService.isPaused();
    const username = ctx.from?.username || String(ctx.from!.id);
    // Answer first so the callback query never expires, then persist.
    await ctx.answerCbQuery(paused ? '▶️ Señales reanudadas' : '⏸ Señales pausadas', { show_alert: true }).catch(() => {});
    await fomoSignalControlService.setPaused(!paused, username);
    await renderSettings(ctx);
  });

  // Work Set configuration — bot-configurable scraper leaderboard top-N.
  // Persists to SystemConfig, notifies the group, and re-renders the menu.
  bot.action(/^workset:(\d+|off)$/, async (ctx) => {
    const val = ctx.match[1];
    const limit = val === 'off' ? null : parseInt(val, 10);
    const username = ctx.from?.username || String(ctx.from!.id);
    const { getSystemConfig } = require('../../models/SystemConfig');
    const doc = await getSystemConfig();
    doc.fomoWorkSetLimit = limit;
    await doc.save();
    await ctx.answerCbQuery(limit ? `✅ Work Set → Top-${limit}` : '✅ Work Set → Lista completa', { show_alert: true }).catch(() => {});
    await notifyGroup(
      `⚙️ <b>Configuración del scraper actualizada</b> (por @${username})\n\n` +
      `🎯 Work Set: <b>${limit ? 'Top-' + limit + ' (leaderboard 24h)' : 'Lista completa'}</b>\n` +
      `🔄 El scraper lo aplicará en la próxima pasada y refrescará el leaderboard cada hora.`
    );
    await renderSettings(ctx);
  });

  // Top Traders Navigation
  bot.action(/^tt:page:(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const page = parseInt(ctx.match[1], 10);
    await renderTopTraders(ctx, page);
  });

  bot.action('tt:clear', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const text = `🗑 <b>Clear all selected Top Traders?</b>`;
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.callback('❌ Cancel', 'nav:top'), Markup.button.callback('✅ Confirm', 'tt:confirm_clear')]
    ]);
    await ctx.editMessageText(text, { parse_mode: 'HTML', ...keyboard }).catch(() => { });
  });

  bot.action('tt:confirm_clear', async (ctx) => {
    const username = ctx.from?.username || String(ctx.from!.id);
    await signalSourceModeService.setTopTraders([], username);
    await ctx.answerCbQuery('🗑 Selection cleared', { show_alert: true }).catch(() => {});
    await renderTopTraders(ctx, 1);
  });

  bot.action('tt:search', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    searchStates.set(userId, { active: true, expires: Date.now() + 60000 });

    const text = `🔎 <b>SEARCH FOMO TRADER</b>\n\nEnter a handle or partial handle:`;
    const keyboard = Markup.inlineKeyboard([[Markup.button.callback('🏠 Back', 'nav:top')]]);

    await ctx.editMessageText(text, { parse_mode: 'HTML', ...keyboard }).catch(() => { });
  });

  // Add / Remove Handlers
  bot.action(/^tt:add:(.+)$/, async (ctx) => {
    const handle = ctx.match[1];
    const topTraders = await signalSourceModeService.getTopTraders();
    if (topTraders.length >= 20) {
      await ctx.answerCbQuery('⚠️ Maximum 20 Top Traders allowed.', { show_alert: true }).catch(() => {});
      return;
    }
    if (!topTraders.includes(handle)) {
      const newTraders = [...topTraders, handle];
      const username = ctx.from?.username || String(ctx.from!.id);
      await signalSourceModeService.setTopTraders(newTraders, username);
    }
    await ctx.answerCbQuery().catch(() => {});

    const msgText = ctx.callbackQuery.message && 'text' in ctx.callbackQuery.message ? ctx.callbackQuery.message.text : '';
    if (msgText.includes('Results for:')) {
      // renderSearchResults renders the query with HTML <code>…</code>; the
      // callback message text arrives with tags stripped (no backticks), so match
      // the rendered plain text instead of Markdown backticks (audit point 5).
      const match = msgText.match(/Results for:\s*([^\n]+)/);
      if (match) await renderSearchResults(ctx, match[1], true);
      else await renderTopTraders(ctx, 1);
    } else {
      const pageMatch = msgText.match(/Page (\d+)\//);
      const page = pageMatch ? parseInt(pageMatch[1], 10) : 1;
      await renderTopTraders(ctx, page);
    }
  });

  bot.action(/^tt:rem:(.+)$/, async (ctx) => {
    const handle = ctx.match[1];
    const topTraders = await signalSourceModeService.getTopTraders();
    if (topTraders.includes(handle)) {
      const newTraders = topTraders.filter(t => t !== handle);
      const username = ctx.from?.username || String(ctx.from!.id);
      await signalSourceModeService.setTopTraders(newTraders, username);
    }
    await ctx.answerCbQuery().catch(() => {});

    const msgText = ctx.callbackQuery.message && 'text' in ctx.callbackQuery.message ? ctx.callbackQuery.message.text : '';
    if (msgText.includes('Results for:')) {
      // renderSearchResults renders the query with HTML <code>…</code>; the
      // callback message text arrives with tags stripped (no backticks), so match
      // the rendered plain text instead of Markdown backticks (audit point 5).
      const match = msgText.match(/Results for:\s*([^\n]+)/);
      if (match) await renderSearchResults(ctx, match[1], true);
      else await renderTopTraders(ctx, 1);
    } else {
      const pageMatch = msgText.match(/Page (\d+)\//);
      const page = pageMatch ? parseInt(pageMatch[1], 10) : 1;
      await renderTopTraders(ctx, page);
    }
  });

  // ── Blacklist handlers ────────────────────────────────────────────────────
  bot.action(/^bl:page:(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const page = parseInt(ctx.match[1], 10);
    await renderBlacklist(ctx, page);
  });

  bot.action('bl:clear', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const text = `🗑 <b>Clear the entire blacklist?</b>`;
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.callback('❌ Cancel', 'nav:blacklist'), Markup.button.callback('✅ Confirm', 'bl:confirm_clear')]
    ]);
    await ctx.editMessageText(text, { parse_mode: 'HTML', ...keyboard }).catch(() => { });
  });

  bot.action('bl:confirm_clear', async (ctx) => {
    const username = ctx.from?.username || String(ctx.from!.id);
    await signalSourceModeService.setBlacklist([], username);
    await ctx.answerCbQuery('🗑 Blacklist cleared', { show_alert: true }).catch(() => {});
    await renderBlacklist(ctx, 1);
  });

  bot.action('bl:search', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from!.id;
    blacklistSearchStates.set(userId, { active: true, expires: Date.now() + 60000 });

    const text = `🔎 <b>SEARCH FOMO TRADER</b>\n\nEnter a handle to blacklist:`;
    const keyboard = Markup.inlineKeyboard([[Markup.button.callback('🏠 Back', 'nav:blacklist')]]);

    await ctx.editMessageText(text, { parse_mode: 'HTML', ...keyboard }).catch(() => { });
  });

  bot.action(/^bl:add:(.+)$/, async (ctx) => {
    const handle = ctx.match[1];
    const blacklist = await signalSourceModeService.getBlacklist();
    if (!blacklist.includes(handle)) {
      const newList = [...blacklist, handle];
      const username = ctx.from?.username || String(ctx.from!.id);
      await signalSourceModeService.setBlacklist(newList, username);
    }
    await ctx.answerCbQuery().catch(() => {});
    await reRenderAfterBlacklistToggle(ctx);
  });

  bot.action(/^bl:rem:(.+)$/, async (ctx) => {
    const handle = ctx.match[1];
    const blacklist = await signalSourceModeService.getBlacklist();
    if (blacklist.includes(handle)) {
      const newList = blacklist.filter(t => t !== handle);
      const username = ctx.from?.username || String(ctx.from!.id);
      await signalSourceModeService.setBlacklist(newList, username);
    }
    await ctx.answerCbQuery().catch(() => {});
    await reRenderAfterBlacklistToggle(ctx);
  });

  // Text message handler for search
  bot.on('text', async (ctx, next) => {
    const userId = ctx.from!.id;
    const state = searchStates.get(userId);
    if (!state || !state.active || state.expires < Date.now()) return next();

    searchStates.delete(userId); // consume state

    const textInput = ctx.message && 'text' in ctx.message ? ctx.message.text : '';
    const query = textInput.toLowerCase().replace('@', '').trim();
    
    // Delete user's message to keep the chat clean
    await ctx.deleteMessage().catch(() => {});
    
    await renderSearchResults(ctx, query, false);
  });

  // Text message handler for blacklist search
  bot.on('text', async (ctx, next) => {
    const userId = ctx.from!.id;
    const state = blacklistSearchStates.get(userId);
    if (!state || !state.active || state.expires < Date.now()) return next();

    blacklistSearchStates.delete(userId); // consume state

    const textInput = ctx.message && 'text' in ctx.message ? ctx.message.text : '';
    const query = textInput.toLowerCase().replace('@', '').trim();

    // Delete user's message to keep the chat clean
    await ctx.deleteMessage().catch(() => {});

    await renderBlacklistSearchResults(ctx, query, false);
  });
}
