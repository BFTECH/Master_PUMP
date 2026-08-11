import { Telegraf } from 'telegraf';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { FomoBuyEvent } from './types';


class FomoAlertService {
  private bot: Telegraf | null = null;
  private sentSignatures: Set<string> = new Set();

  /**
   * Initialize the Telegram bot for FOMO alerts.
   * Uses the same TELEGRAM_TOKEN as pulseBot.
   */
  public init(): void {
    if (!config.telegramToken) {
      logger.warn('[FOMO_ALERT] No TELEGRAM_TOKEN configured. Alerts disabled.');
      return;
    }

    this.bot = new Telegraf(config.telegramToken);
    logger.info('[FOMO_ALERT] Telegram bot initialized for FOMO alerts');
  }

  /**
   * Send a FOMO BUY alert to the configured Telegram chat.
   * Deduplicates by signature to prevent double alerts.
   */
  public async sendAlert(event: FomoBuyEvent): Promise<void> {
    // Deduplication by signature
    if (this.sentSignatures.has(event.signature)) {
      logger.debug(`[FOMO_ALERT] Duplicate signature ${event.signature}, skipping`);
      return;
    }
    this.sentSignatures.add(event.signature);

    // Keep set bounded
    if (this.sentSignatures.size > 10000) {
      const arr = Array.from(this.sentSignatures);
      this.sentSignatures = new Set(arr.slice(-5000));
    }

    const chatId = config.pulseAlertChatId;
    if (!chatId) {
      logger.warn('[FOMO_ALERT] No PULSE_ALERT_CHAT_ID configured. Cannot send alert.');
      return;
    }

    const message = this.formatAlert(event);

    try {
      if (this.bot) {
        await this.bot.telegram.sendMessage(chatId, message, {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: false },
        });
      } else {
        // Fallback: log the alert
        logger.info(`[FOMO_ALERT] (no bot) ${event.handle} BUY ${event.tokenMint}`);
      }

      logger.info(
        `[FOMO_ALERT] Alert sent: ${event.handle} → ${event.tokenMint} ` +
        `(latency: ${event.detectionLatencyMs}ms)`
      );
    } catch (err: any) {
      logger.error(`[FOMO_ALERT] Failed to send Telegram alert: ${err.message}`);
    }
  }

  /**
   * Format a FomoBuyEvent into a rich Telegram HTML message.
   */
  private formatAlert(event: FomoBuyEvent): string {
    const tierBadges = event.tiers.map(t => {
      switch (t) {
        case 'TOP_10': return '👑';
        case 'TOP_50': return '⭐';
        case 'VERIFIED': return '✅';
        case 'SMART_MONEY': return '🧠';
        case 'DISCOVERED': return '🔍';
        default: return '';
      }
    }).join('');

    const tierLabels = event.tiers.join(' · ');

    const solscanTx = `https://solscan.io/tx/${event.signature}`;
    const dexToken = `https://dexscreener.com/solana/${event.tokenMint}`;

    const spentSol = event.baseAmount
      ? `${event.baseAmount.toFixed(2)} SOL`
      : 'N/A';

    const tokenAmountStr = event.tokenAmount
      ? event.tokenAmount.toLocaleString(undefined, { maximumFractionDigits: 0 })
      : 'N/A';

    const mcStr = event.marketCap
      ? event.marketCap >= 1_000_000
        ? `$${(event.marketCap / 1_000_000).toFixed(1)}M`
        : `$${(event.marketCap / 1_000).toFixed(1)}K`
      : 'N/A';

    const latencyStr = event.detectionLatencyMs
      ? `${(event.detectionLatencyMs / 1000).toFixed(1)}s`
      : 'N/A';

    const rankLine = event.fomoRank
      ? `\n🏆 <b>FOMO Rank:</b> #${event.fomoRank}`
      : '';

    const symbol = event.tokenSymbol || '???';
    const name = event.tokenName || 'Unknown';

    return `
🔥 <b>FOMO BUY DETECTED</b>

👤 <b>@${event.handle}</b>${rankLine}
💎 <b>Tier:</b> ${tierLabels} ${tierBadges}

🟢 <b>BUY</b>
Token: <a href="${dexToken}">$${symbol} (${name})</a>
MC: ${mcStr}

💰 <b>Spent:</b> ${spentSol}
📦 <b>Tokens:</b> ${tokenAmountStr}

⏱ <b>Detected:</b> ${latencyStr}

🔗 <a href="${solscanTx}">View Transaction</a>

<code>${event.wallet}</code>
`.trim();
  }

  /**
   * Clean old signatures from dedup set.
   */
  public cleanDedupSet(): void {
    if (this.sentSignatures.size > 5000) {
      const arr = Array.from(this.sentSignatures);
      this.sentSignatures = new Set(arr.slice(-2500));
    }
  }
}

export const fomoAlertService = new FomoAlertService();
