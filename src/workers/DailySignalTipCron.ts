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
      `💡 <b>TIP IMPORTANTE!!</b> 🚨\n\n` +
      `Lo primero que debes ver al llegar una señal es <b>QUÉ CLASE DE SEÑAL ES</b>, ` +
      `para que ponderes en <b>QUÉ JERARQUÍA DE CONFIANZA</b> está.\n\n` +
      `🏆 <b>Jerarquía de confianza (de mayor a menor):</b>\n\n` +
      `1️⃣ 🚀 <b>MOON_TOKEN</b> — Gema temprana (&lt; $45K MC) con entrada de un Trader Alfa o convergencia rápida. <i>Máxima atención.</i>\n\n` +
      `2️⃣ 🌟 <b>FOMO_SMART_MONEY</b> — Convergencia multi-wallet con dinero inteligente verificado. <i>Convicción alta.</i>\n\n` +
      `3️⃣ 👥 <b>CONVERGENCE</b> — Varios traders independientes entrando al mismo token. <i>Momentum orgánico.</i>\n\n` +
      `4️⃣ 🧠 <b>SMART_MONEY</b> — Entrada solitaria de un trader de alto track-record. <i>Confianza media-alta.</i>\n\n` +
      `5️⃣ ⚡ <b>FOMO</b> — Entrada de un trader estándar. <i>Señal base, gestiona con más cautela.</i>\n\n` +
      `🧠 <i>Regla de oro: no trates todas las señales igual. Pondera tamaño y riesgo según su clase.</i>`;

    await this.telegramClient.sendMessage(channelId, message, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });

    logger.info(`[DAILY_SIGNAL_TIP] Daily signal tip sent to ${channelId}`);
  }
}

export const dailySignalTipCron = new DailySignalTipCron();
