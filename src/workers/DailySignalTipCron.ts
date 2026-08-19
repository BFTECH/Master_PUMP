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
      `para que ponderes en <b>QUÉ JERARQUÍA DE CONFIANZA, TIEMPO DE SALIDA Y RIESGO</b> está.\n\n` +
      `🏆 <b>Jerarquía de confianza y gestión recomendada:</b>\n\n` +
      `0️⃣ 🚨💎 <b>SUPER_MOON</b> — Co-inversión de 2+ Traders Alfa o Alfa + Smart Money. <i>Alerta máxima, mayor convicción del sistema.</i>\n` +
      `└ ⏱ <b>Salida Óptima:</b> Escalonada (2x, 5x, 10x - 15x+) · ⚠️ <b>Riesgo:</b> Medio-Bajo\n\n` +
      `1️⃣ 🚀 <b>MOON_TOKEN</b> — Gema temprana (&lt; $55K MC) con Trader Alfa.\n` +
      `└ ⏱ <b>Salida Óptima:</b> Escalonada (2x, 5x, 10x+) · ⚠️ <b>Riesgo:</b> Medio-Alto\n\n` +
      `2️⃣ 🌟 <b>FOMO_SMART_MONEY</b> — Convergencia multi-wallet con Smart Money.\n` +
      `└ ⏱ <b>Salida Óptima:</b> 30 min - 2h (Tendencial) · ⚠️ <b>Riesgo:</b> Bajo-Medio\n\n` +
      `3️⃣ 👥 <b>CONVERGENCE</b> — Múltiples traders entrando al mismo token (FOMO orgánico).\n` +
      `└ ⏱ <b>Salida Óptima:</b> 5 - 15 min (Scalping rápido) · ⚠️ <b>Riesgo:</b> Medio (Decay rápido)\n\n` +
      `4️⃣ 🧠 <b>SMART_MONEY</b> — Entrada solitaria de trader élite / Top Trader.\n` +
      `└ ⏱ <b>Salida Óptima:</b> 15 - 45 min · ⚠️ <b>Riesgo:</b> Medio\n\n` +
      `5️⃣ ⚡ <b>FOMO</b> — Entrada de trader estándar en curva Pump.fun (&lt; $65K MC).\n` +
      `└ ⏱ <b>Salida Óptima:</b> 5 - 10 min (Salida rápida) · ⚠️ <b>Riesgo:</b> Alto\n\n` +
      `🧠 <i>Regla de oro: no trates todas las señales igual. Ajusta tu Take-Profit y Stop-Loss según su clase.</i>`;

    await this.telegramClient.sendMessage(channelId, message, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });

    logger.info(`[DAILY_SIGNAL_TIP] Daily signal tip sent to ${channelId}`);
  }
}

export const dailySignalTipCron = new DailySignalTipCron();
