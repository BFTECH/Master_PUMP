import cron from 'node-cron';
import { Telegram } from 'telegraf';
import { getSystemConfig } from '../models/SystemConfig';
import { config } from '../shared/config';
import { logger } from '../shared/logger';

/**
 * DailySignalTipCron — daily educational tip about signal classes.
 * ============================================================================
 * Sends a daily reminder at 10:30 AM Venezuela time (America/Caracas / UTC-4)
 * teaching members to check the SIGNAL CLASS first when an alert arrives, so
 * they can weight it according to its place in the confidence hierarchy.
 */
export class DailySignalTipCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[DAILY_SIGNAL_TIP] TELEGRAM_TOKEN is missing. Tip cannot be sent.');
    }
  }

  public start() {
    // Diario a las 10:30 AM hora de Venezuela (America/Caracas / UTC-4)
    cron.schedule(
      '30 10 * * *',
      async () => {
        if (this.isRunning) return;
        this.isRunning = true;

        try {
          await this.sendTip();
        } catch (error: any) {
          logger.error('[DAILY_SIGNAL_TIP] Error sending daily tip:', error.message);
        } finally {
          this.isRunning = false;
        }
      },
      {
        timezone: 'America/Caracas',
      }
    );

    logger.info('[DAILY_SIGNAL_TIP] Daily Signal Tip Cron initialized (runs daily at 10:30 AM VET / America/Caracas).');
  }

  public async sendTip(): Promise<void> {
    const sysConfig = await getSystemConfig();
    const channelId = sysConfig.alertChannelId || config.pulseAlertChatId;

    if (!channelId || !this.telegramClient) {
      logger.warn('[DAILY_SIGNAL_TIP] Telegram credentials or channel ID missing. Skipping.');
      return;
    }

    const vipMessage =
      `💡 <b>FOMO RADAR • SIGNAL HIERARCHY GUIDE</b> 🎯\n\n` +
      `🔥 <b>SUPER_MOON</b> ➔ <b>Trend Horizon</b> · Multi-Alpha Convergence\n` +
      `🚀 <b>MOON_TOKEN</b> ➔ <b>Early Growth</b> · High-Conviction Alpha\n` +
      `💎 <b>FOMO_SMART_MONEY</b> ➔ <b>30m - 2h Window</b> · Smart Money + Convergence\n` +
      `🧠 <b>SMART_MONEY</b> ➔ <b>15m - 45m Horizon</b> · Verified Solo Alpha\n` +
      `👥 <b>CONVERGENCE</b> ➔ <b>5m - 15m Window</b> · Multi-Buyer Momentum\n` +
      `⚡ <b>FOMO</b> ➔ <b>5m - 10m Window</b> · Base Curve Early Detection\n\n` +
      `📌 <i>Risk Note: All early Solana tokens carry high market volatility. Higher tiers indicate greater wallet reputation and temporal convergence, not guaranteed returns. Always manage risk.</i>`;

    await this.telegramClient.sendMessage(channelId, vipMessage, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });

    const freeChatId = config.fomoFreeChatId;
    if (freeChatId) {
      const freeMessage =
        vipMessage +
        `\n\n━━━━━━━━━━━━━━━━━━━━\n` +
        `ℹ️ <i>In this free channel, you receive real-time ⚡ FOMO and 👥 CONVERGENCE signals. Super Moons, Moon Tokens and Smart Money wallets are exclusive to VIP (PRO $99/wk · ELITE $500/wk). 👉 @Pump22_bot</i>`;

      await this.telegramClient.sendMessage(freeChatId, freeMessage, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      }).catch(err => {
        logger.warn(`[DAILY_SIGNAL_TIP] Error sending tip to free channel: ${err.message}`);
      });
    }

    logger.info(`[DAILY_SIGNAL_TIP] Daily signal tip sent to ${channelId} (and free channel ${freeChatId || 'none'})`);
  }
}

export const dailySignalTipCron = new DailySignalTipCron();
