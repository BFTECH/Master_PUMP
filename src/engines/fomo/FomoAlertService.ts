import { Telegraf, Markup } from 'telegraf';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { FomoBuyEvent } from './types';
import { ConvergenceBufferItem } from '../smartMoney/ConvergenceDetector';

class FomoAlertService {
  private bot: Telegraf | null = null;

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
    qualityScore: number
  ): Promise<number | undefined> {
    const chatId = config.pulseAlertChatId;
    if (!chatId) {
      logger.warn('[FOMO_ALERT] No PULSE_ALERT_CHAT_ID configured.');
      return;
    }

    const message = this.formatCanonicalAlert(item, signalType, qualityScore);
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.url('👻 COMPRAR', `https://phantom.app/ul/v1/swap/?buy=solana%3A101%2Faddress%3A${item.mint}`)],
      [Markup.button.url('📊 DexScreener', `https://dexscreener.com/solana/${item.mint}`)],
    ]);

    try {
      if (this.bot) {
        if (item.messageId) {
          // Update existing message
          await this.bot.telegram.editMessageText(chatId, item.messageId, undefined, message, {
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: false },
            reply_markup: keyboard.reply_markup,
          });
          logger.info(`[FOMO_ALERT] Updated Canonical Signal for ${item.mint}`);
          return item.messageId;
        } else {
          // Send new message
          const sent = await this.bot.telegram.sendMessage(chatId, message, {
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: false },
            reply_markup: keyboard.reply_markup,
          });
          logger.info(`[FOMO_ALERT] Sent NEW Canonical Signal for ${item.mint} (msgId: ${sent.message_id})`);
          return sent.message_id;
        }
      } else {
        logger.info(`[FOMO_ALERT] (no bot) Canonical Signal: ${item.mint} [${signalType}]`);
        return 12345; // dummy id
      }
    } catch (err: any) {
      logger.error(`[FOMO_ALERT] Failed to send/update canonical alert: ${err.message}`);
    }
    return undefined;
  }

  private formatCanonicalAlert(
    item: ConvergenceBufferItem,
    signalType: 'FOMO_TOP_TRADER' | 'FOMO_TOKEN',
    qualityScore: number
  ): string {
    const dexToken = `https://dexscreener.com/solana/${item.mint}`;
    const mcStr = item.marketCapAtTrigger
      ? item.marketCapAtTrigger >= 1_000_000
        ? `$${(item.marketCapAtTrigger / 1_000_000).toFixed(1)}M`
        : `$${(item.marketCapAtTrigger / 1_000).toFixed(1)}K`
      : 'N/A';

    const title = signalType === 'FOMO_TOP_TRADER'
      ? '👑 <b>FOMO TOP TRADER SIGNAL</b>'
      : '🔥 <b>FOMO TOKEN SIGNAL</b>';

    // List buyers (handle, sol spent)
    const buyers = Array.from(item.uniqueBuyers.values());
    const buyersList = buyers.map(b => {
      const isSmart = b.tiers.includes('SMART_MONEY') ? ' 🧠' : '';
      return `• @${b.handle} (${b.solSpent.toFixed(2)} SOL)${isSmart}`;
    }).join('\n');

    const totalSpent = buyers.reduce((sum, b) => sum + b.solSpent, 0);

    return `
${title}

🟢 <b>BUY</b>
Token: <a href="${dexToken}">$${item.tokenSymbol || '???'}</a>
MC: ${mcStr}
Score: ${qualityScore}/100

👥 <b>FOMO Buyers (${buyers.length})</b>
${buyersList}

💰 <b>Total Inflow:</b> ${totalSpent.toFixed(2)} SOL
⏱ <b>First Buy:</b> ${new Date(item.firstBuyAt).toLocaleTimeString()}
`.trim();
  }
}

export const fomoAlertService = new FomoAlertService();
