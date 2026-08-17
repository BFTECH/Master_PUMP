import cron from 'node-cron';
import { Telegram } from 'telegraf';
import { config } from '../shared/config';
import { getSystemConfig } from '../models/SystemConfig';
import { logger } from '../shared/logger';
import { signalSourceModeService } from '../engines/fomo/SignalSourceModeService';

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

    const topTraders = await signalSourceModeService.getTopTraders();
    
    let message = '';

    if (topTraders.length > 0) {
      const handlesList = topTraders
        .map((t) => {
          const clean = t.replace(/^@/, '');
          return `• <a href="https://fomo.family/profile/${encodeURIComponent(clean)}">@${clean}</a>`;
        })
        .join('\n');
      message = `👑 <b>TOP TRADERS ACTUALMENTE MONITOREADOS:</b>\nLas siguientes cuentas están configuradas como indicadores principales de alta convicción:\n${handlesList}`;
    } else {
      message = `👑 <b>TOP TRADERS ACTUALMENTE MONITOREADOS:</b>\nActualmente no hay Top Traders específicos fijados en el sistema (operando en modo de convergencia general).`;
    }

    await this.telegramClient.sendMessage(channelId, message, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });

    logger.info(`[DAILY_GUIDE] Signal source guide sent to ${channelId}`);
  }
}

export const dailyGuideCron = new DailyGuideCron();
