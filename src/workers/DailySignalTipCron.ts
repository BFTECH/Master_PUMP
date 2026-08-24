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
      `💡 <b>TIP DE GESTIÓN | JERARQUÍA DE SEÑALES</b> 🎯\n\n` +
      `Al llegar una señal, identifica su <b>CLASE</b> para definir tu salida y riesgo:\n\n` +
      `💎 <b>SUPER_MOON:</b> 2+ Alfas / Smart Money · <b>Salida:</b> 2x - 15x+ · <b>Riesgo:</b> Bajo\n` +
      `🚀 <b>MOON_TOKEN:</b> Gema (&lt;$55K) + Alfa · <b>Salida:</b> 2x - 10x+ · <b>Riesgo:</b> Medio\n` +
      `🌟 <b>FOMO_SMART_MONEY:</b> Multi-wallet + Smart Money · <b>Salida:</b> 30m - 2h · <b>Riesgo:</b> Bajo-Medio\n` +
      `👥 <b>CONVERGENCE:</b> Multi-trader orgánico · <b>Salida:</b> 5 - 15m (Scalp) · <b>Riesgo:</b> Medio\n` +
      `🧠 <b>SMART_MONEY:</b> Super Alfa solo (QS≥95) · <b>Salida:</b> 15 - 45m · <b>Riesgo:</b> Medio\n` +
      `⚡ <b>FOMO:</b> Trader base curva (&lt;$45K) · <b>Salida:</b> 5 - 10m · <b>Riesgo:</b> Alto\n\n` +
      `📌 <i>Regla de oro: Ajusta tu Take-Profit y Stop-Loss según la clase de señal.</i>`;

    await this.telegramClient.sendMessage(channelId, message, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });

    logger.info(`[DAILY_SIGNAL_TIP] Daily signal tip sent to ${channelId}`);
  }
}

export const dailySignalTipCron = new DailySignalTipCron();
