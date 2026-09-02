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

    const message =
      `💡 <b>MANAGEMENT TIP | SIGNAL HIERARCHY</b> 🎯\n\n` +
      `When an alert arrives, identify its <b>CLASS</b> to set your exit and risk:\n\n` +
      `💎 <b>SUPER_MOON:</b> 2+ Alphas / Smart Money · <b>Exit:</b> 2x - 15x+ · <b>Risk:</b> Low\n` +
      `🚀 <b>MOON_TOKEN:</b> Gem (&lt;$55K) + Alpha · <b>Exit:</b> 2x - 10x+ · <b>Risk:</b> Medium\n` +
      `🌟 <b>FOMO_SMART_MONEY:</b> Multi-wallet + Smart Money · <b>Exit:</b> 30m - 2h · <b>Risk:</b> Low-Medium\n` +
      `👥 <b>CONVERGENCE:</b> Organic multi-trader · <b>Exit:</b> 5 - 15m (Scalp) · <b>Risk:</b> Medium\n` +
      `🧠 <b>SMART_MONEY:</b> Solo Super Alpha (QS≥95) · <b>Exit:</b> 15 - 45m · <b>Risk:</b> Medium\n` +
      `⚡ <b>FOMO:</b> Base curve trader (&lt;$45K) · <b>Exit:</b> 5 - 10m · <b>Risk:</b> High\n\n` +
      `📌 <i>Golden rule: Align your Take-Profit and Stop-Loss with the signal class.</i>`;

    await this.telegramClient.sendMessage(channelId, message, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });

    logger.info(`[DAILY_SIGNAL_TIP] Daily signal tip sent to ${channelId}`);
  }
}

export const dailySignalTipCron = new DailySignalTipCron();
