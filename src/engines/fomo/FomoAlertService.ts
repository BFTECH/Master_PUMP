import { Telegraf, Markup } from 'telegraf';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { FomoBuyEvent } from './types';
import { ConvergenceBufferItem, FomoSignalClass } from '../smartMoney/ConvergenceDetector';
import { fomoSignalControlService } from './FomoSignalControlService';
import { fomoChartService } from './FomoChartService';
import { QueueManager } from '../../queue/QueueManager';
import { escapeHtml } from '../../shared/telegramHtml';

/**
 * Channel send counters, keyed per UTC day.
 *
 * The channel's ACTUAL output is the only thing a signal-volume change can
 * break, and it is not reconstructible from Mongo: alerts are sent, not stored.
 * Counting them as they happen is what makes the volume baseline and its later
 * comparison possible at all. Only NEW messages are counted — edits (the
 * same-signal update path) are not channel volume.
 */
export const CHANNEL_COUNTER_TTL_SEC = 45 * 24 * 60 * 60;

export function channelCounterKey(channel: 'free' | 'pro', nowMs: number = Date.now()): string {
  return `pulse:channel:sent:${channel}:${new Date(nowMs).toISOString().slice(0, 10)}`;
}

/**
 * First day counting was live.
 *
 * Without it there is NO way to tell "counted and genuinely posted nothing" from
 * "was not being counted yet": both leave the counter key absent. Writing the
 * second case as 0 sends would invent a dead channel and poison the baseline
 * every comparison is measured against.
 */
export const CHANNEL_COUNTERS_SINCE_KEY = 'pulse:channel:counters_since';

/**
 * Telegram stops accepting edits 48h after a message is sent.
 *
 * It is the ceiling of usefulness for anything we remember about a published
 * message: older than this, the stored hint can no longer update anything, so it
 * bounds Redis growth without ever discarding something still usable.
 */
export const TELEGRAM_EDIT_WINDOW_SEC = 48 * 60 * 60;

export const FREE_MESSAGE_ID_TTL_SEC = TELEGRAM_EDIT_WINDOW_SEC;

export function freeMessageIdKey(mint: string): string {
  return `pulse:fomo:free_msg:${mint}`;
}

/** How a PRO message was delivered: photo with caption, or plain text. */
export type ProMediaType = 'photo' | 'text';

export const PRO_MEDIA_TYPE_TTL_SEC = TELEGRAM_EDIT_WINDOW_SEC;

export function proMediaTypeKey(messageId: number): string {
  return `pulse:fomo:pro_media:${messageId}`;
}

/**
 * Whether an edit failure PROVES the message has no caption (i.e. it was sent as
 * plain text). Telegram answers this exact wording when a caption edit targets a
 * text message.
 *
 * The distinction is the whole point: every other failure (a network blip, a 429,
 * a timeout) says nothing about the message, and treating it as "it was text"
 * marked the message as text FOREVER — the retry then failed on a photo, the
 * update was lost, and every later update of that token took the same broken
 * path. Matching narrowly is what keeps one transient error from becoming
 * permanent.
 */
export function isNoCaptionError(err: any): boolean {
  const description = String(err?.description || err?.message || '').toLowerCase();
  return description.includes('no caption in the message');
}

/**
 * Whether a signal class is delivered to the public FREE channel.
 *
 * The free channel is the funnel's showcase: it carries the highest-conviction
 * classes so a non-paying user sees the system working, while the rest stay
 * VIP-only. The set lives in config (FOMO_FREE_CLASSES) precisely because it is a
 * POLICY, not a constant: it must be re-tunable in one line once the per-class
 * win rate is measured, and today's selection is conviction-based, not measured.
 */
export function isFreeChannelClass(signalClass?: FomoSignalClass): boolean {
  if (!signalClass) return false;
  return config.fomoFreeSignalClasses.includes(signalClass);
}

class FomoAlertService {
  private bot: Telegraf | null = null;
  public recentSignals: Array<{ title: string, confidence: number, timestamp: number, buyers: string[] }> = [];
  // messageId → whether it was sent as a chart photo or plain text (so updates
  // use the matching edit method). In-memory cache in front of Redis.
  private mediaTypeByMessageId = new Map<number, ProMediaType>();
  // Bounded in-memory cache in front of Redis (see loadFreeMessageId).
  private freeMessageIdByMint = new Map<string, number>();

  private setBounded<K, V>(map: Map<K, V>, key: K, value: V, max = 500): void {
    if (map.size >= max) {
      const firstKey = map.keys().next().value;
      if (firstKey !== undefined) map.delete(firstKey);
    }
    map.set(key, value);
  }

  /**
   * Message id published in the FREE channel for a mint, if any.
   *
   * In-memory alone was NOT enough. The free channel is the funnel's showcase,
   * and its id lived only in a bounded Map: every restart (deploy, or the memory
   * recycle) forgot which message belonged to which token, so the next buyer of a
   * token still alive posted a SECOND free message — while PRO, whose id is
   * persisted with the convergence, kept updating the one already published.
   *
   * Reads through an in-memory cache, then Redis. Never throws: a missing id
   * costs a duplicate message, not a lost alert.
   */
  private async loadFreeMessageId(mint: string): Promise<number | undefined> {
    const cached = this.freeMessageIdByMint.get(mint);
    if (cached) return cached;
    try {
      const redis = QueueManager.getRedisConnection();
      if (!redis) return undefined;
      const raw = await redis.get(freeMessageIdKey(mint));
      const id = raw ? Number(raw) : NaN;
      if (!Number.isFinite(id) || id <= 0) return undefined;
      this.setBounded(this.freeMessageIdByMint, mint, id);
      return id;
    } catch (err: any) {
      logger.debug(`[FOMO_ALERT] free message id lookup failed for ${mint}: ${err.message}`);
      return undefined;
    }
  }

  /**
   * Remembers the FREE channel's message id for a mint (memory + Redis).
   * Awaited before the send returns, so an immediate recycle of the process —
   * the exact moment that used to lose it — cannot lose it again.
   */
  private async rememberFreeMessageId(mint: string, messageId: number): Promise<void> {
    this.setBounded(this.freeMessageIdByMint, mint, messageId);
    try {
      const redis = QueueManager.getRedisConnection();
      if (!redis) return;
      await redis.set(freeMessageIdKey(mint), String(messageId), 'EX', FREE_MESSAGE_ID_TTL_SEC);
    } catch (err: any) {
      logger.debug(`[FOMO_ALERT] free message id persist failed for ${mint}: ${err.message}`);
    }
  }

  /**
   * How a PRO message was delivered, if known (memory → Redis).
   *
   * Guessing after a restart is not free: the guess is 'photo', so a message
   * originally sent as text pays a failed caption edit before falling back. With
   * the type remembered, the first update after a restart edits it correctly.
   */
  private async loadMediaType(messageId: number): Promise<ProMediaType | undefined> {
    const cached = this.mediaTypeByMessageId.get(messageId);
    if (cached) return cached;
    try {
      const redis = QueueManager.getRedisConnection();
      if (!redis) return undefined;
      const raw = await redis.get(proMediaTypeKey(messageId));
      if (raw !== 'photo' && raw !== 'text') return undefined;
      this.setBounded(this.mediaTypeByMessageId, messageId, raw);
      return raw;
    } catch (err: any) {
      logger.debug(`[FOMO_ALERT] media type lookup failed for ${messageId}: ${err.message}`);
      return undefined;
    }
  }

  /** Remembers how a PRO message was delivered (memory + Redis). */
  private async rememberMediaType(messageId: number, mediaType: ProMediaType): Promise<void> {
    this.setBounded(this.mediaTypeByMessageId, messageId, mediaType);
    try {
      const redis = QueueManager.getRedisConnection();
      if (!redis) return;
      await redis.set(proMediaTypeKey(messageId), mediaType, 'EX', PRO_MEDIA_TYPE_TTL_SEC);
    } catch (err: any) {
      logger.debug(`[FOMO_ALERT] media type persist failed for ${messageId}: ${err.message}`);
    }
  }

  /** Best-effort daily counter. Never allowed to affect delivery. */
  private async countChannelSend(channel: 'free' | 'pro'): Promise<void> {
    try {
      const redis = QueueManager.getRedisConnection();
      if (!redis) return;
      const key = channelCounterKey(channel);
      await redis.incr(key);
      await redis.expire(key, CHANNEL_COUNTER_TTL_SEC);
      // Mark the first day counting became live (idempotent).
      await redis.setnx(CHANNEL_COUNTERS_SINCE_KEY, key.split(':').pop() as string);
    } catch (err: any) {
      logger.debug(`[FOMO_ALERT] channel counter failed: ${err.message}`);
    }
  }

  public init(): void {
    if (!config.telegramToken) {
      logger.warn('[FOMO_ALERT] No TELEGRAM_TOKEN configured. Alerts disabled.');
      return;
    }
    this.bot = new Telegraf(config.telegramToken);
    logger.info('[FOMO_ALERT] Telegram bot initialized for FOMO alerts');
  }

  /**
   * Send or update a FOMO Convergence Canonical Alert.
   */
  public async sendOrUpdateCanonicalAlert(
    item: ConvergenceBufferItem,
    signalType: 'FOMO_TOP_TRADER' | 'FOMO_TOKEN',
    latestEvent: FomoBuyEvent,
    intelligence: {
      rawScore: number,
      calibratedProb: number,
      signalClass?: FomoSignalClass,
      smartMoneyWallets?: number,
      fomoVerifiedWallets?: number,
    }
  ): Promise<number | undefined> {
    // Global pause/resume switch (toggled from the Telegram bot). When paused,
    // suppress Telegram delivery entirely — the ledger/ROI observability still
    // records in the background, so no data is lost while muted.
    if (await fomoSignalControlService.isPaused()) {
      logger.info(`[FOMO_ALERT] signals PAUSED — suppressing alert for ${item.mint}`);
      return undefined;
    }

    const chatId = config.pulseAlertChatId;
    if (!chatId) {
      logger.warn('[FOMO_ALERT] No PULSE_ALERT_CHAT_ID configured.');
      return;
    }

    const message = this.formatCanonicalAlert(item, signalType, intelligence);
    // Open the DexScreener chart DIRECTLY (pair page), not the token search page.
    const dexUrl = await this.resolveDexUrl(item.mint);
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.url('👻 BUY', `https://phantom.app/ul/v1/swap/?buy=solana%3A101%2Faddress%3A${item.mint}`)],
      [Markup.button.url('📊 DexScreener', dexUrl)],
    ]);

    try {
      if (this.bot) {
        if (item.messageId) {
          // Update existing message (keep the original chart snapshot).
          const mediaType = (await this.loadMediaType(item.messageId)) || 'photo';
          if (mediaType === 'photo') {
            try {
              await this.bot.telegram.editMessageCaption(chatId, item.messageId, undefined, message, {
                parse_mode: 'HTML',
                reply_markup: keyboard.reply_markup,
              });
            } catch (e: any) {
              // ONLY a "no caption" answer proves the message was sent as text.
              // Any other failure (blip, 429, timeout) says nothing about the
              // message, so it must NOT re-label it: doing that turned one
              // transient error into a permanent one (text edits on a photo
              // message fail forever, losing every later update).
              if (!isNoCaptionError(e)) throw e;
              await this.rememberMediaType(item.messageId, 'text');
              await this.bot.telegram.editMessageText(chatId, item.messageId, undefined, message, {
                parse_mode: 'HTML',
                link_preview_options: { is_disabled: false },
                reply_markup: keyboard.reply_markup,
              });
            }
          } else {
            await this.bot.telegram.editMessageText(chatId, item.messageId, undefined, message, {
              parse_mode: 'HTML',
              link_preview_options: { is_disabled: false },
              reply_markup: keyboard.reply_markup,
            });
          }
          logger.info(`[FOMO_ALERT] Updated Canonical Signal for ${item.mint}`);
        } else {
          // New signal: send the chart thumbnail as a photo with the signal as
          // caption (clicking the photo opens it full-screen in Telegram). If
          // the thumbnail can't be generated in time, fall back to plain text.
          const chartBuf = await this.generateChart(item.mint, item);
          if (chartBuf) {
            const sent = await this.bot.telegram.sendPhoto(chatId, { source: chartBuf }, {
              caption: message,
              parse_mode: 'HTML',
              reply_markup: keyboard.reply_markup,
            });
            item.messageId = sent.message_id;
            await this.rememberMediaType(sent.message_id, 'photo');
            this.countChannelSend('pro').catch(() => {});
            logger.info(`[FOMO_ALERT] Sent NEW Canonical Signal (with chart) for ${item.mint} (msgId: ${sent.message_id})`);
          } else {
            const sent = await this.bot.telegram.sendMessage(chatId, message, {
              parse_mode: 'HTML',
              link_preview_options: { is_disabled: false },
              reply_markup: keyboard.reply_markup,
            });
            item.messageId = sent.message_id;
            await this.rememberMediaType(sent.message_id, 'text');
            this.countChannelSend('pro').catch(() => {});
            logger.info(`[FOMO_ALERT] Sent NEW Canonical Signal (text fallback) for ${item.mint} (msgId: ${sent.message_id})`);
          }
        }

        // Dual Channel Routing. PRO (pulseAlertChatId) receives EVERY class
        // UNCONDITIONALLY above — the free send is an ADDITIONAL copy, never a
        // substitute. So PRO is always a SUPERSET of FREE: a paying member keeps
        // the showcase classes too. Never make the PRO send conditional on class.
        const isFreeEligible = isFreeChannelClass(intelligence.signalClass);
        const freeChatId = config.fomoFreeChatId;
        if (this.bot && freeChatId && isFreeEligible) {
          this.sendOrUpdateFreeAlert(item, signalType, intelligence, freeChatId, keyboard).catch(err => {
            logger.warn(`[FOMO_ALERT] Error sending to free channel: ${err.message}`);
          });
        }

        // --- Cache for UI Dashboard (Bounded: max 5) ---
        const existingIdx = this.recentSignals.findIndex(s => s.title === item.tokenSymbol);
        const newSig = {
          title: item.tokenSymbol || '???',
          confidence: intelligence.rawScore,
          timestamp: Date.now(),
          buyers: Array.from(item.uniqueBuyers.values()).map(b => b.handle),
        };
        if (existingIdx !== -1) {
          this.recentSignals[existingIdx] = newSig;
        } else {
          this.recentSignals.unshift(newSig);
          if (this.recentSignals.length > 5) this.recentSignals.pop();
        }
        // ------------------------------------------------

        return item.messageId;
      } else {
        logger.info(`[FOMO_ALERT] (no bot) Canonical Signal: ${item.mint} [${signalType}]`);
        return 12345; // dummy id
      }
    } catch (err: any) {
      logger.error(`[FOMO_ALERT] Failed to send/update canonical alert: ${err.message}`);
    }
    return undefined;
  }

  /**
   * Sends or edits a canonical alert for the public Free Channel (Fomo Radar Free).
   * Appends a high-conversion call-to-action to upgrade to VIP (PRO $99/wk · ELITE $500/wk).
   */
  private async sendOrUpdateFreeAlert(
    item: ConvergenceBufferItem,
    signalType: 'FOMO_TOP_TRADER' | 'FOMO_TOKEN',
    intelligence: any,
    freeChatId: string,
    keyboard: any
  ): Promise<void> {
    if (!this.bot) return;
    const baseMessage = this.formatCanonicalAlert(item, signalType, intelligence);
    const freeMessage =
      baseMessage +
      `\n\n━━━━━━━━━━━━━━━━━━━━\n` +
      `🔒 <b>UNLOCK THE COMPLETE FEED</b>\n` +
      `This channel shows the alphas. VIP members receive EVERY signal class in real time — FOMO Radar, Convergence and the Smart-Money bridges included — as they fire (PRO $99/wk · ELITE $500/wk).\n` +
      `👉 <b>Upgrade to VIP:</b> @Pump22_bot`;

    const freeKeyboard = Markup.inlineKeyboard([
      ...keyboard.reply_markup.inline_keyboard,
      [Markup.button.url('⭐ Join VIP (From $99/wk)', 'https://t.me/Pump22_bot')]
    ]);

    // Survives a restart: the id is read back from Redis on a cold cache.
    const existingMsgId = await this.loadFreeMessageId(item.mint);
    if (existingMsgId) {
      try {
        await this.bot.telegram.editMessageText(freeChatId, existingMsgId, undefined, freeMessage, {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: false },
          reply_markup: freeKeyboard.reply_markup,
        });
        return;
      } catch (e: any) {
        // Edit might fail if message is too old or unmodified; continue to fallback
      }
    }

    try {
      const sent = await this.bot.telegram.sendMessage(freeChatId, freeMessage, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: false },
        reply_markup: freeKeyboard.reply_markup,
      });
      await this.rememberFreeMessageId(item.mint, sent.message_id);
      this.countChannelSend('free').catch(() => {});
      logger.info(`[FOMO_ALERT] Sent alert to FREE channel ${freeChatId} for ${item.mint} [${intelligence.signalClass}] (msgId: ${sent.message_id})`);
    } catch (err: any) {
      logger.warn(`[FOMO_ALERT] Failed to send to free channel: ${err.message}`);
    }
  }

  /**
   * Resolves the DexScreener embed URL (chart-only view, opens the chart
   * directly on mobile too). Falls back to the token URL when the pair can't
   * be resolved (e.g. brand-new token).
   */
  private async resolveDexUrl(mint: string): Promise<string> {
    const embed = 'embed=1&theme=dark&info=0';
    try {
      const pair = await fomoChartService.getPairAddress(mint);
      if (pair) return `https://dexscreener.com/solana/${pair}?${embed}`;
    } catch (e: any) {
      logger.debug(`[FOMO_ALERT] dex pair resolve failed for ${mint}: ${e.message}`);
    }
    return `https://dexscreener.com/solana/${mint}?${embed}`;
  }

  /**
   * Generates the chart thumbnail with a hard time cap so a slow DexScreener
   * call never stalls the signal. Returns null → caller falls back to text.
   */
  private async generateChart(mint: string, item?: ConvergenceBufferItem): Promise<Buffer | null> {
    try {
      const context = item ? {
        mint,
        name: item.tokenName || item.tokenIntelligence?.name,
        symbol: item.tokenSymbol || item.tokenIntelligence?.symbol,
        marketCap: item.marketCapAtTrigger || item.tokenIntelligence?.marketCap,
        liquidityUsd: item.tokenIntelligence?.liquidityUsd,
        volume24h: item.tokenIntelligence?.volume24h,
        source: item.tokenIntelligence?.source,
        buysCount: item.tokenIntelligence?.txns24h?.buys,
        sellsCount: item.tokenIntelligence?.txns24h?.sells,
      } : undefined;

      return await Promise.race([
        fomoChartService.getChartThumbnail(mint, context),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
      ]);
    } catch (e: any) {
      logger.debug(`[FOMO_ALERT] chart generation failed for ${mint}: ${e.message}`);
      return null;
    }
  }

  private formatCanonicalAlert(
    item: ConvergenceBufferItem,
    signalType: 'FOMO_TOP_TRADER' | 'FOMO_TOKEN',
    intelligence: {
      rawScore: number,
      calibratedProb: number,
      signalClass?: FomoSignalClass,
      smartMoneyWallets?: number,
      fomoVerifiedWallets?: number,
    }
  ): string {
    const dexToken = `https://dexscreener.com/solana/${item.mint}`;
    const mcStr = item.marketCapAtTrigger
      ? item.marketCapAtTrigger >= 1_000_000
        ? `$${(item.marketCapAtTrigger / 1_000_000).toFixed(1)}M`
        : `$${(item.marketCapAtTrigger / 1_000).toFixed(1)}K`
      : 'N/A';

    let title = '🔥 <b>FOMO TOKEN SIGNAL</b>';
    if (intelligence.signalClass === 'SUPER_MOON') {
      title = '🚨💎 <b>SUPER MOON SIGNAL (10x+ POTENTIAL)</b>';
    } else if (intelligence.signalClass === 'MOON_TOKEN') {
      title = signalType === 'FOMO_TOP_TRADER'
        ? '🚀🌙 <b>MOON TOKEN (ALPHA TOP TRADER)</b>'
        : '🚀🌙 <b>MOON TOKEN SIGNAL (10x+ POTENTIAL)</b>';
    } else if (signalType === 'FOMO_TOP_TRADER') {
      title = '👑 <b>FOMO TOP TRADER SIGNAL</b>';
    }

    // List buyers (handle, exact quote spent)
    const buyers = Array.from(item.uniqueBuyers.values());
    // Todo valor externo (handles del feed, nombre/símbolo del token) se escapa:
    // un solo `&` o `<` sin escapar invalida el mensaje entero en Telegram.
    const buyersList = buyers.map(b => {
      const cleanHandle = b.handle.replace(/^@/, '');
      const safeHandle = escapeHtml(cleanHandle);
      const isSmart = b.smartWalletReputation === 'ELITE' || b.smartWalletReputation === 'TRUSTED'
        ? ' 🧠'
        : '';
      const sym = b.quoteSymbol || 'SOL';
      const amt = b.quoteSpent !== undefined ? b.quoteSpent : b.solSpent;
      const amountStr = sym === 'USDC' || sym === 'USDT'
        ? `$${amt.toFixed(2)} ${sym}`
        : `${amt.toFixed(2)} SOL`;
      return `• <a href="https://fomo.family/profile/${encodeURIComponent(cleanHandle)}">@${safeHandle}</a> (${amountStr})${isSmart}`;
    }).join('\n');

    // Total Inflow breakdown
    let totalSol = 0;
    let totalUsdc = 0;
    let totalUsdt = 0;
    for (const b of buyers) {
      const sym = b.quoteSymbol || 'SOL';
      const amt = b.quoteSpent !== undefined ? b.quoteSpent : b.solSpent;
      if (sym === 'USDC') {
        totalUsdc += amt;
      } else if (sym === 'USDT') {
        totalUsdt += amt;
      } else {
        totalSol += amt;
      }
    }
    const inflowParts: string[] = [];
    if (totalSol > 0) inflowParts.push(`${totalSol.toFixed(2)} SOL`);
    if (totalUsdc > 0) inflowParts.push(`$${totalUsdc.toFixed(2)} USDC`);
    if (totalUsdt > 0) inflowParts.push(`$${totalUsdt.toFixed(2)} USDT`);
    const totalInflowStr = inflowParts.length > 0 ? inflowParts.join(' + ') : '0.00 SOL';

    // Evidence-based classification (spec §CLASIFICACIÓN DE SEÑALES).
    const uniqueWallets = buyers.length;
    const smCount = intelligence.smartMoneyWallets ?? 0;
    const verifiedCount = intelligence.fomoVerifiedWallets ?? 0;
    const classBadge = intelligence.signalClass === 'SUPER_MOON'
      ? '🚨 <b><u>SUPER_MOON</u></b> 💎'
      : intelligence.signalClass === 'MOON_TOKEN'
      ? '🚀 MOON_TOKEN 🌙'
      : intelligence.signalClass;
    const classLine = intelligence.signalClass
      ? `\n<b>CLASS:</b> <b>${classBadge}</b>`
      : '';

    // Check if there is a Top 10 Alpha Trader as Buyer #1 (Pre-Super Moon alert)
    const firstBuyer = buyers[0];
    const isSoloAlphaBuyer = uniqueWallets === 1 && signalType === 'FOMO_TOP_TRADER' && intelligence.signalClass !== 'SUPER_MOON';
    const alphaTag = isSoloAlphaBuyer && firstBuyer
      ? `\n\n🎯 <b>ALPHA 1:</b> @${escapeHtml(firstBuyer.handle.replace(/^@/, ''))} <i>(Top 10 Alpha - Possible SUPER MOON in development)</i>`
      : '';

    // Convergence duration (entry freshness, §REGLA 7).
    const convergenceMs = Math.max(0, item.lastBuyAt - item.firstBuyAt);
    const convStr = convergenceMs < 60000
      ? `${Math.round(convergenceMs / 1000)}s`
      : `${(convergenceMs / 60000).toFixed(1)}m`;

    // Token Intelligence evidence block (UNKNOWN-safe — never fabricated).
    const ti = item.tokenIntelligence;
    const fmtUsd = (v?: number) =>
      v === undefined || v <= 0 ? 'N/A' : v >= 1_000_000 ? `$${(v / 1_000_000).toFixed(1)}M` : `$${(v / 1_000).toFixed(1)}K`;
    const tokenLine = ti
      ? `Liq: ${fmtUsd(ti.liquidityUsd)} · Vol24h: ${fmtUsd(ti.volume24h)} · Holders: ${ti.holders ?? 'N/A'}`
      : 'N/A';

    // First Buy in Universal UTC time.
    const utcTime = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(item.firstBuyAt));

    // Pipeline latency: how old the FIRST BUY already is when the signal goes
    // out (FOMO feed + scraper crawl + feed poll). Shown honestly so the user
    // can judge whether they're catching the entry or chasing the top.
    const latencyMs = Math.max(0, Date.now() - item.firstBuyAt);
    const latencyStr = latencyMs >= 60000
      ? `${Math.round(latencyMs / 60000)}m ago`
      : `${Math.round(latencyMs / 1000)}s ago`;

    const tokenNameStr = escapeHtml(item.tokenName || item.tokenIntelligence?.name || '');
    const tokenSymbolStr = escapeHtml(item.tokenSymbol || item.tokenIntelligence?.symbol || '???');
    const tokenDisplay = tokenNameStr
      ? `${tokenNameStr} ($${tokenSymbolStr})`
      : `$${tokenSymbolStr}`;

    return `
${title}

🟢 <b>BUY</b>
Token: <a href="${dexToken}">${tokenDisplay}</a>
MC: ${mcStr}
Score: ${intelligence.rawScore}/100
Confidence: ${(intelligence.calibratedProb * 100).toFixed(1)}%
${classLine}${alphaTag}

👥 <b>FOMO Buyers (${uniqueWallets})</b>
${buyersList}

SMART MONEY: ${smCount}/${uniqueWallets}
FOMO VERIFIED: ${verifiedCount}/${uniqueWallets}
CONVERGENCE: ${uniqueWallets} wallet${uniqueWallets === 1 ? '' : 's'} / ${convStr}

TOKEN: ${tokenLine}

💰 <b>Total Inflow:</b> ${totalInflowStr}
⏱ <b>First Buy:</b> ${utcTime} UTC (${latencyStr})
`.trim();
  }
}

export const fomoAlertService = new FomoAlertService();
