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
    
    let message = `🚀 FOMO Radar es un sistema de inteligencia de mercado diseñado para detectar y priorizar compras reales de traders altamente calificados. 🧠 Combina verificación on-chain, historial de wallets, calidad, reputación y convergencia de compradores para identificar movimientos con mayor convicción. ⚡ No solo analiza cuántos compran, sino quién compra, qué tan buenos son y qué tan rápido convergen. 🎯 Esto permite diferenciar señales respaldadas por traders de alto rendimiento de simples movimientos de mercado. 🛡️ Su arquitectura busca reducir falsos positivos y generar señales tempranas, trazables y basadas en Smart Money real. 🔥 Detectar temprano. Filtrar mejor. Operar con información.\n\n`;

    if (topTraders.length > 0) {
      const handlesList = topTraders.map(t => `• @${t}`).join('\n');
      message += `👑 <b>TOP TRADERS ACTUALMENTE MONITOREADOS:</b>\nLas siguientes cuentas están configuradas como indicadores principales de alta convicción:\n${handlesList}`;
    } else {
      message += `👑 <b>TOP TRADERS ACTUALMENTE MONITOREADOS:</b>\nActualmente no hay Top Traders específicos fijados en el sistema (operando en modo de convergencia general).`;
    }

    await this.telegramClient.sendMessage(channelId, message, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });

    logger.info(`[DAILY_GUIDE] Signal source guide sent to ${channelId}`);
  }
}

export const dailyGuideCron = new DailyGuideCron();
