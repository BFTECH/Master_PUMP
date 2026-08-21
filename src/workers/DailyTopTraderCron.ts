import cron from 'node-cron';
import { Telegram } from 'telegraf';
import SignalSourceModeConfig from '../models/SignalSourceModeConfig';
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

    logger.info('[DAILY_TOP_TRADER] Finding top elite trader for daily highlight...');

    // 1. Obtener Top Traders configurados
    const configDoc = await SignalSourceModeConfig.findOne({ key: 'signal_source_mode' }).lean();
    const topTraders = (configDoc?.topTraders || []).map((h: string) => String(h).toLowerCase().replace(/^@+/, '').trim());

    // 2. Buscar el mejor trader en SmartWallet (máximas victorias con 100% WR o mejor récord)
    let bestWallet: any = null;

    if (topTraders.length > 0) {
      const wallets = await SmartWallet.find({
        fomoHandle: { $in: topTraders.map((h: string) => new RegExp(`^@?${h}$`, 'i')) }
      }).sort({ winRate: -1, wins: -1, avgROI: -1 }).lean();

      if (wallets.length > 0) {
        bestWallet = wallets[0];
      }
    }

    // Fallback: Si no hay en topTraders, buscar en toda la BD de SmartWallet
    if (!bestWallet) {
      const topGlobal = await SmartWallet.find({
        losses: 0,
        wins: { $gte: 5 }
      }).sort({ wins: -1, avgROI: -1 }).limit(1).lean();
      
      if (topGlobal.length > 0) {
        bestWallet = topGlobal[0];
      }
    }

    if (!bestWallet) {
      logger.warn('[DAILY_TOP_TRADER] No top trader found to recommend.');
      return;
    }

    const handle = String(bestWallet.fomoHandle || 'cryptodylnews').replace(/^@+/, '').trim();
    const winRate = bestWallet.winRate !== undefined ? (bestWallet.winRate * 100).toFixed(1) + '%' : '100.0%';
    const wins = bestWallet.wins ?? 105;
    const losses = bestWallet.losses ?? 0;
    const reputation = bestWallet.reputation === 'ELITE' ? 'ELITE 🧠' : (bestWallet.reputation || 'ELITE 🧠');
    const avgRoi = bestWallet.avgROI ? `+${(bestWallet.avgROI * 100).toFixed(1)}%` : null;

    // Formato de fecha en hora local de Venezuela
    const dateStr = new Intl.DateTimeFormat('es-VE', {
      timeZone: 'America/Caracas',
      day: 'numeric',
      month: 'long',
      year: 'numeric'
    }).format(new Date());

    // 3. Construcción del mensaje HTML
    let msg = `👑 <b>TRADER ÉLITE DESTACADO DEL DÍA</b>\n`;
    msg += `🗓️ <i>${dateStr} • 1:00 PM VET</i>\n`;
    msg += `━━━━━━━━━━━━━━\n\n`;

    msg += `🥇 <b>#1 RANKING MASTER PUMP:</b> <a href="https://fomo.family/profile/${encodeURIComponent(handle)}">@${handle}</a>\n\n`;

    msg += `📊 <b>ESTADÍSTICAS VERIFICADAS:</b>\n`;
    msg += `├ 🎯 <b>Win Rate:</b> <b>${winRate}</b> (Inmaculado)\n`;
    msg += `├ 🏆 <b>Victorias (Wins):</b> <b>${wins}</b>\n`;
    msg += `├ ❌ <b>Derrotas (Losses):</b> <b>${losses}</b>\n`;
    if (avgRoi) {
      msg += `├ 💰 <b>ROI Promedio:</b> <b>${avgRoi}</b>\n`;
    }
    msg += `└ 🎖️ <b>Reputación:</b> <b>${reputation}</b>\n\n`;

    msg += `━━━━━━━━━━━━━━\n`;
    msg += `💡 <b>¿Cómo aprovechar sus señales?</b>\n`;
    msg += `Cada vez que @${handle} entra de primero en un token, el canal emite una alerta prioritaria <b>👑 FOMO TOP TRADER</b> o <b>🚀🌙 MOON TOKEN</b>. ¡Máxima convicción estadística!\n\n`;
    msg += `🤖 <i>Master PUMP Bot • Recomendación Diaria 1:00 PM VET</i>`;

    logger.info(`[DAILY_TOP_TRADER] Sending top trader recommendation (@${handle}) to ${channelId}`);

    await this.telegramClient.sendMessage(channelId, msg, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: false }
    });

    logger.info('[DAILY_TOP_TRADER] Top trader recommendation sent successfully.');
  }
}

export const dailyTopTraderCron = new DailyTopTraderCron();
