import cron from 'node-cron';
import { Telegram } from 'telegraf';
import { config } from '../shared/config';
import { getSystemConfig } from '../models/SystemConfig';
import { logger } from '../shared/logger';

const GUIDE_MESSAGE = `📚 <b>LEYENDA DE SEÑALES</b>

✅ <b>Fomo Verified</b>: Trader de Fomo 100% confirmado.
🔎 <b>Fomo Discovered</b>: Detectado por el bot, pendiente de verificar.
🧠 <b>Smart Money</b>: Wallet con alto winrate/rentabilidad histórica.
💰 <b>Buy</b>: Compra on-chain detectada.
🚀 <b>Signal</b>: Compra que superó todos los filtros y fue publicada.

⚙️ <b>MODOS DEL BOT</b>
🔒 <b>Fomo Only</b>: Solo envía alertas de la lista oficial de Fomo.
🌐 <b>All Sources</b>: Envía alertas de cualquier fuente habilitada.`;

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
