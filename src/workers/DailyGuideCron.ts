import cron from 'node-cron';
import { Telegram } from 'telegraf';
import { config } from '../shared/config';
import { getSystemConfig } from '../models/SystemConfig';
import { logger } from '../shared/logger';

const GUIDE_MESSAGE = `📡 <b>FUENTES DE SEÑALES — GUÍA</b>

🔥 <b>FOMO VERIFIED</b> — Wallet verificada manualmente como perteneciente a un trader de FOMO Family.

👀 <b>FOMO DISCOVERED</b> — Wallet detectada/monitorizada por el sistema, pero aún <b>no verificada</b>. No implica pertenencia confirmada.

🧠 <b>SMART MONEY</b> — Wallet con comportamiento/rendimiento histórico identificado como relevante por nuestro sistema de inteligencia.

💰 <b>BUY</b> — Compra real detectada on-chain y confirmada por el detector.

🚨 <b>SIGNAL</b> — Compra que superó los filtros y gates activos del sistema y fue enviada al grupo.

⚙️ <b>FOMO ONLY</b> — Solo se envían señales de wallets presentes en la <b>FOMO Watchlist</b> y habilitadas.

🌐 <b>ALL SOURCES</b> — Se permiten señales de todas las fuentes actualmente habilitadas.

ℹ️ <i>FOMO DISCOVERED ≠ FOMO VERIFIED. La verificación requiere confirmación explícita.</i>`;

export class DailyGuideCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[DAILY_GUIDE] TELEGRAM_TOKEN is missing. Guide cannot be sent.');
    }
  }

  public start() {
    // Run daily at 12:00 UTC
    cron.schedule('0 12 * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;

      try {
        await this.sendGuide();
      } catch (error: any) {
        logger.error('[DAILY_GUIDE] Error sending guide:', error.message);
      } finally {
        this.isRunning = false;
      }
    });

    logger.info('[DAILY_GUIDE] Daily Signal Guide Cron initialized (runs at 12:00 UTC).');
  }

  public async sendGuide(): Promise<void> {
    const sysConfig = await getSystemConfig();
    const channelId = sysConfig.alertChannelId || config.pulseAlertChatId;

    if (!channelId) {
      logger.warn('[DAILY_GUIDE] No channel/chat ID configured. Skipping.');
      return;
    }

    if (!this.telegramClient) {
      logger.warn('[DAILY_GUIDE] No Telegram client. Skipping.');
      return;
    }

    await this.telegramClient.sendMessage(channelId, GUIDE_MESSAGE, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });

    logger.info(`[DAILY_GUIDE] Signal source guide sent to ${channelId}`);
  }
}

export const dailyGuideCron = new DailyGuideCron();
