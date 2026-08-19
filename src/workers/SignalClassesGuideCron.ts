import cron from 'node-cron';
import { Telegram } from 'telegraf';
import { getSystemConfig } from '../models/SystemConfig';
import { config } from '../shared/config';
import { logger } from '../shared/logger';

export class SignalClassesGuideCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[SIGNAL_CLASSES_GUIDE] TELEGRAM_TOKEN is missing. Guide cannot be sent.');
    }
  }

  public start() {
    // Programar diariamente a las 10:00 AM hora de Venezuela (America/Caracas / UTC-4)
    cron.schedule(
      '0 10 * * *',
      async () => {
        if (this.isRunning) return;
        this.isRunning = true;

        try {
          await this.sendGuide();
        } catch (error: any) {
          logger.error('[SIGNAL_CLASSES_GUIDE] Error sending signal classes guide:', error.message);
        } finally {
          this.isRunning = false;
        }
      },
      {
        timezone: 'America/Caracas',
      }
    );

    logger.info('[SIGNAL_CLASSES_GUIDE] Signal Classes Guide Cron initialized (runs daily at 10:00 AM VET / America/Caracas).');
  }

  public async sendGuide(): Promise<void> {
    const sysConfig = await getSystemConfig();
    const channelId = sysConfig.alertChannelId || config.pulseAlertChatId;

    if (!channelId || !this.telegramClient) {
      logger.warn('[SIGNAL_CLASSES_GUIDE] Telegram credentials or channel ID missing. Skipping.');
      return;
    }

    const message =
      `📢 <b>GUÍA DE SEÑALES | MASTER PUMP FOMO</b> 🚀\n\n` +
      `📊 <b>Clases de señal, tiempos de salida y niveles de riesgo:</b>\n\n` +
      `0️⃣ 🚨💎 <b>SUPER_MOON</b> <i>(Máximo Rango / Co-inversión Multi-Alfa)</i>\n` +
      `├ 👑 <i>Co-inversión de 2+ Traders Alfa del Top 10 o Alfa + Smart Money. WR histórico: 68.4% | Mega Moons 5x+: 36.8%.</i>\n` +
      `├ ⏱ <b>Salida Óptima:</b> Escalonada (TP en 2x, 5x, 10x - 15x+)\n` +
      `└ ⚠️ <b>Riesgo:</b> Medio-Bajo (Máxima convicción institucional)\n\n` +
      `1️⃣ 🚀 <b>MOON_TOKEN</b> <i>(Gema Temprana Potencial 10x+)</i>\n` +
      `├ 🌙 <i>Token en curva inicial (&lt; $55K MC) con entrada de Trader Alfa Élite o Convergencia Rápida.</i>\n` +
      `├ ⏱ <b>Salida Óptima:</b> Escalonada (TP en 2x, 5x, 10x+)\n` +
      `└ ⚠️ <b>Riesgo:</b> Medio-Alto (Microcap / Volatilidad alta)\n\n` +
      `2️⃣ 🌟 <b>FOMO_SMART_MONEY</b> <i>(Máxima Convicción Multi-Wallet)</i>\n` +
      `├ 💎 <i>Convergencia multi-wallet donde participa dinero inteligente verificado.</i>\n` +
      `├ ⏱ <b>Salida Óptima:</b> 30 min - 2 horas (Tendencial)\n` +
      `└ ⚠️ <b>Riesgo:</b> Bajo-Medio\n\n` +
      `3️⃣ 👥 <b>CONVERGENCE</b> <i>(Convergencia FOMO Multi-Wallet)</i>\n` +
      `├ 📈 <i>Varios traders independientes entraron al mismo token (momentum/FOMO orgánico).</i>\n` +
      `├ ⏱ <b>Salida Óptima:</b> 5 - 15 min (Scalping rápido)\n` +
      `└ ⚠️ <b>Riesgo:</b> Medio (Decay de precio rápido tras el pico)\n\n` +
      `4️⃣ 🧠 <b>SMART_MONEY</b> <i>(Entrada Institucional / Trader Élite Único)</i>\n` +
      `├ 🎯 <i>Compra solitaria respaldada por el alto track-record del trader.</i>\n` +
      `├ ⏱ <b>Salida Óptima:</b> 15 - 45 min\n` +
      `└ ⚠️ <b>Riesgo:</b> Medio\n\n` +
      `5️⃣ ⚡ <b>FOMO</b> <i>(Señal Base Estándar)</i>\n` +
      `├ 🛒 <i>Entrada de un trader estándar en curva Pump.fun (&lt; $65K MC).</i>\n` +
      `├ ⏱ <b>Salida Óptima:</b> 5 - 10 min (Salida rápida)\n` +
      `└ ⚠️ <b>Riesgo:</b> Alto\n\n` +
      `ℹ️ <i>Monitoreo en tiempo real 24/7. ¡Gestiona tu riesgo responsablemente!</i>`;

    await this.telegramClient.sendMessage(channelId, message, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });

    logger.info(`[SIGNAL_CLASSES_GUIDE] Signal classes guide sent to ${channelId}`);
  }
}

export const signalClassesGuideCron = new SignalClassesGuideCron();
