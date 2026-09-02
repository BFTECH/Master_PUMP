import cron from 'node-cron';
import { Telegram } from 'telegraf';
import FomoIdentity from '../models/FomoIdentity';
import { selectQualifiedTopTraders } from '../engines/smartMoney/liveReputation';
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

    logger.info('[DAILY_TOP_TRADER] Querying real #1 Top Trader (honest live criterion: >= 4 live wins, 0 live losses, ~100% live WR + data guard)...');

    // 1. Obtener el #1 real con el MISMO criterio honesto de las demás listas
    //    (identidad activa + métrica live + guardia de datos).
    const activeIdentities = await FomoIdentity.find({ isActive: true }).select('handle').lean();
    const identityHandles = new Set(
      activeIdentities.map((id: any) => String(id.handle).toLowerCase().replace(/^@+/, '').trim())
    );
    const topTraders = await selectQualifiedTopTraders(identityHandles, 1);
    const topTrader = topTraders[0];

    if (!topTrader) {
      logger.warn('[DAILY_TOP_TRADER] No qualified Top Trader found (live criterion: >= 4 live wins, 0 live losses, ~100% live WR, coverage >= 30%). Skipping daily message.');
      return;
    }

    const handle = topTrader.handle;
    const wins = topTrader.wins;
    const losses = topTrader.losses;
    const winRate = (topTrader.winRate * 100).toFixed(1) + '%';
    const reputation = topTrader.reputation === 'ELITE' ? 'ELITE 🧠' : (topTrader.reputation || 'N/A');
    const walletAddress = topTrader.walletAddress || 'N/A';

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

    msg += `📊 <b>ESTADÍSTICAS VERIFICADAS (ROI actual):</b>\n`;
    msg += `• <b>Win Rate:</b> ${winRate} (0 derrotas actuales)\n`;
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
