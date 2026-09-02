import cron from 'node-cron';
import { Telegram } from 'telegraf';
import SmartWallet from '../models/SmartWallet';
import { getSystemConfig } from '../models/SystemConfig';
import { config } from '../shared/config';
import { logger } from '../shared/logger';

export class DailyTopTraderCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[DAILY_TOP_TRADER] TELEGRAM_TOKEN is missing. Report cannot be sent.');
    }
  }

  public start() {
    // Programar diariamente a la 1:00 PM hora de Venezuela (America/Caracas / UTC-4)
    cron.schedule(
      '0 13 * * *',
      async () => {
        if (this.isRunning) return;
        this.isRunning = true;

        try {
          await this.sendTopTraderRecommendation();
        } catch (error: any) {
          logger.error('[DAILY_TOP_TRADER] Error sending daily top trader recommendation:', error.message);
        } finally {
          this.isRunning = false;
        }
      },
      {
        timezone: 'America/Caracas',
      }
    );

    logger.info('[DAILY_TOP_TRADER] Daily Top Trader Cron initialized (runs daily at 1:00 PM VET / America/Caracas).');
  }

  public async sendTopTraderRecommendation(): Promise<void> {
    const sysConfig = await getSystemConfig();
    const channelId = sysConfig.alertChannelId || config.pulseAlertChatId;

    if (!channelId || !this.telegramClient) {
      logger.warn('[DAILY_TOP_TRADER] Telegram credentials or channel ID missing. Skipping.');
      return;
    }

    logger.info('[DAILY_TOP_TRADER] Querying real #1 Top Trader from SmartWallet (100% WR, >= 4 wins, most wins)...');

    // 1. Obtener el #1 real: trader con más wins, 0 losses, 100% WR, >= 4 wins
    const topTrader = await SmartWallet.findOne({
      winRate: { $gte: 0.999 },
      losses: 0,
      wins: { $gte: 4 },
      fomoHandle: { $exists: true, $ne: '' },
    })
      .sort({ wins: -1, avgROI: -1 })
      .lean() as any;

    if (!topTrader || !topTrader.fomoHandle) {
      logger.warn('[DAILY_TOP_TRADER] No qualified Top Trader found (100% WR, >= 4 wins). Skipping daily message.');
      return;
    }

    const handle = String(topTrader.fomoHandle).replace(/^@+/, '').trim().toLowerCase();
    const wins = topTrader.wins ?? 0;
    const losses = topTrader.losses ?? 0;
    const winRate = topTrader.winRate !== undefined
      ? (topTrader.winRate * 100).toFixed(1) + '%'
      : '100.0%';
    const reputation = topTrader.reputation === 'ELITE' ? 'ELITE 🧠' : (topTrader.reputation || 'N/A');
    const walletAddress = topTrader.address || 'N/A';

    // Formato de fecha en hora local de Venezuela
    const dateStr = new Intl.DateTimeFormat('es-VE', {
      timeZone: 'America/Caracas',
      day: 'numeric',
      month: 'long',
      year: 'numeric'
    }).format(new Date());

    // 2. Construcción del Mensaje HTML Compacto
    let msg = `👑 <b>TOP TRADER ÉLITE #1: <a href="https://fomo.family/profile/${handle}">@${handle}</a></b>\n`;
    msg += `🗓️ <i>${dateStr} • 1:00 PM VET</i>\n`;
    msg += `━━━━━━━━━━━━━━\n\n`;

    msg += `📊 <b>ESTADÍSTICAS VERIFICADAS:</b>\n`;
    msg += `• <b>Win Rate:</b> ${winRate} (Inmaculado)\n`;
    msg += `• <b>Récord:</b> ${wins} Wins / ${losses} Losses\n`;
    msg += `• <b>Reputación:</b> ${reputation}\n\n`;

    msg += `🔑 <b>WALLET PARA COPY TRADING:</b>\n`;
    msg += `• ⚡ <b>Wallet (FOMO):</b>\n`;
    msg += `<code>${walletAddress}</code>\n\n`;

    msg += `━━━━━━━━━━━━━━\n`;
    msg += `🤖 <i>Master PUMP Bot • Copy Trading VIP</i>`;

    logger.info(`[DAILY_TOP_TRADER] #1 Top Trader: @${handle} (${wins}W/${losses}L) — sending to ${channelId}`);

    await this.telegramClient.sendMessage(channelId, msg, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: false }
    });

    logger.info('[DAILY_TOP_TRADER] Top trader recommendation sent successfully.');
  }
}

export const dailyTopTraderCron = new DailyTopTraderCron();
