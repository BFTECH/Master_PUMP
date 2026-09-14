import { Telegraf, Markup } from 'telegraf';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { FomoBuyEvent } from './types';
import { ConvergenceBufferItem, FomoSignalClass } from '../smartMoney/ConvergenceDetector';
import { fomoSignalControlService } from './FomoSignalControlService';
import { fomoChartService } from './FomoChartService';

class FomoAlertService {
  private bot: Telegraf | null = null;
  public recentSignals: Array<{ title: string, confidence: number, timestamp: number, buyers: string[] }> = [];
  // messageId → whether it was sent as a chart photo or plain text (so updates
  // use the matching edit method). Rebuilt lazily after a restart.
  private mediaTypeByMessageId = new Map<number, 'photo' | 'text'>();
  private freeMessageIdByMint = new Map<string, number>();

  private setBounded<K, V>(map: Map<K, V>, key: K, value: V, max = 500): void {
    if (map.size >= max) {
      const firstKey = map.keys().next().value;
      if (firstKey !== undefined) map.delete(firstKey);
    }
    map.set(key, value);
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
          const mediaType = this.mediaTypeByMessageId.get(item.messageId) || 'photo';
          if (mediaType === 'photo') {
            try {
              await this.bot.telegram.editMessageCaption(chatId, item.messageId, undefined, message, {
                parse_mode: 'HTML',
                reply_markup: keyboard.reply_markup,
              });
            } catch (e: any) {
              // The original was likely a text fallback (no photo) — retry as text.
              this.setBounded(this.mediaTypeByMessageId, item.messageId, 'text');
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
            this.setBounded(this.mediaTypeByMessageId, sent.message_id, 'photo');
            logger.info(`[FOMO_ALERT] Sent NEW Canonical Signal (with chart) for ${item.mint} (msgId: ${sent.message_id})`);
          } else {
            const sent = await this.bot.telegram.sendMessage(chatId, message, {
              parse_mode: 'HTML',
              link_preview_options: { is_disabled: false },
              reply_markup: keyboard.reply_markup,
            });
            item.messageId = sent.message_id;
            this.setBounded(this.mediaTypeByMessageId, sent.message_id, 'text');
            logger.info(`[FOMO_ALERT] Sent NEW Canonical Signal (text fallback) for ${item.mint} (msgId: ${sent.message_id})`);
          }
        }

        // Dual Channel Routing: Send FOMO, CONVERGENCE & FOMO_SMART_MONEY to Free Channel with VIP conversion banner
        const isFreeEligible =
          intelligence.signalClass === 'FOMO' ||
          intelligence.signalClass === 'CONVERGENCE' ||
          intelligence.signalClass === 'FOMO_SMART_MONEY';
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
      `🔒 <b>UNLOCK SMART MONEY &amp; SUPER MOON ALPHAS</b>\n` +
      `VIP members get exclusive real-time access to Super Moons, Moon Tokens &amp; audited Smart Money wallets (PRO $99/wk · ELITE $500/wk).\n` +
      `👉 <b>Upgrade to VIP:</b> @Pump22_bot`;

    const freeKeyboard = Markup.inlineKeyboard([
      ...keyboard.reply_markup.inline_keyboard,
      [Markup.button.url('⭐ Join VIP (From $99/wk)', 'https://t.me/Pump22_bot')]
    ]);

    const existingMsgId = this.freeMessageIdByMint.get(item.mint);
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
      this.setBounded(this.freeMessageIdByMint, item.mint, sent.message_id);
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
    const buyersList = buyers.map(b => {
      const cleanHandle = b.handle.replace(/^@/, '');
      const isSmart = b.smartWalletReputation === 'ELITE' || b.smartWalletReputation === 'TRUSTED'
        ? ' 🧠'
        : '';
      const sym = b.quoteSymbol || 'SOL';
      const amt = b.quoteSpent !== undefined ? b.quoteSpent : b.solSpent;
      const amountStr = sym === 'USDC' || sym === 'USDT'
        ? `$${amt.toFixed(2)} ${sym}`
        : `${amt.toFixed(2)} SOL`;
      return `• <a href="https://fomo.family/profile/${encodeURIComponent(cleanHandle)}">@${cleanHandle}</a> (${amountStr})${isSmart}`;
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
      ? `\n\n🎯 <b>ALPHA 1:</b> @${firstBuyer.handle.replace(/^@/, '')} <i>(Top 10 Alpha - Possible SUPER MOON in development)</i>`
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

    const tokenNameStr = item.tokenName || item.tokenIntelligence?.name;
    const tokenSymbolStr = item.tokenSymbol || item.tokenIntelligence?.symbol || '???';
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
