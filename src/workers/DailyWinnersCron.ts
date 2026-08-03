import cron from 'node-cron';
import { Telegram } from 'telegraf';
import Alert from '../models/Alert';
import Token from '../models/Token';
import { getSystemConfig } from '../models/SystemConfig';
import { config } from '../shared/config';
import { logger } from '../shared/logger';

export class DailyWinnersCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[DAILY_WINNERS] TELEGRAM_TOKEN is missing. Daily winners report cannot be sent.');
    }
  }

  public start() {
    // Run daily at 10:00 AM UTC
    cron.schedule('0 10 * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;

      try {
        await this.sendWinnersReport();
      } catch (error: any) {
        logger.error('[DAILY_WINNERS] Error sending report:', error.message);
      } finally {
        this.isRunning = false;
      }
    });

    logger.info('[DAILY_WINNERS] Daily Winners Cron initialized (runs at 10:00 UTC).');
  }

  public async sendWinnersReport(): Promise<void> {
    const sysConfig = await getSystemConfig();
    const channelId = sysConfig.alertChannelId || config.pulseAlertChatId;

    if (!channelId || !this.telegramClient) {
      logger.warn('[DAILY_WINNERS] Telegram credentials or channel ID missing. Skipping.');
      return;
    }

    logger.info('[DAILY_WINNERS] Generating daily winners report...');

    // Query safe_early alerts from the last 90 days
    const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const alerts = await Alert.find({
      alertType: 'safe_early',
      createdAt: { $gte: ninetyDaysAgo }
    }).sort({ createdAt: -1 }).lean();

    // Batch query all tokens at once (avoid N+1)
    const mints = [...new Set(alerts.map(a => a.tokenMint))];
    const tokens = await Token.find({ mint: { $in: mints } }).lean();
    const tokenMap = new Map(tokens.map(t => [t.mint, t]));

    const winners: { symbol: string; mc: number; status: string }[] = [];
    const seen = new Set<string>();

    for (const a of alerts) {
      const t = tokenMap.get(a.tokenMint);
      if (t && t.marketcap > 30000 && !seen.has(a.tokenMint)) {
        seen.add(a.tokenMint);
        const safeSymbol = (t.symbol || '???').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        winners.push({ symbol: safeSymbol, mc: t.marketcap, status: t.status || 'unknown' });
      }
    }

    winners.sort((a, b) => b.mc - a.mc);

    const graduated = winners.filter(w => w.status === 'graduated');
    const others = winners.filter(w => w.status !== 'graduated');

    // Format message
    const dateStr = new Date().toLocaleDateString('es-ES', {
      day: 'numeric', month: 'long', year: 'numeric'
    });

    let msg = '🏆 <b>REPORTE DIARIO DE GANADORES</b>\n';
    msg += `📅 ${dateStr}\n\n`;

    msg += `<b>🎓 GRADUADOS A RAYDIUM (${graduated.length}):</b>\n`;
    for (const w of graduated) {
      const priceUsd = w.mc / 1000000000;
      const priceStr = priceUsd < 0.0001 ? priceUsd.toFixed(6) : priceUsd.toFixed(5);
      const mcStr = w.mc >= 1e6 ? '$' + (w.mc / 1e6).toFixed(1) + 'M' : '$' + (w.mc / 1000).toFixed(0) + 'k';
      msg += `<code>MC: ${mcStr.padEnd(7, ' ')} | Precio: $${priceStr.padEnd(8, ' ')}</code> — <b>${w.symbol}</b>\n`;
    }

    if (others.length > 0) {
      msg += `\n<b>💀 MUERTOS CON MC > $30k:</b>\n`;
      for (const w of others) {
        const priceUsd = w.mc / 1000000000;
        const priceStr = priceUsd < 0.0001 ? priceUsd.toFixed(6) : priceUsd.toFixed(5);
        const mcStr = w.mc >= 1e6 ? '$' + (w.mc / 1e6).toFixed(1) + 'M' : '$' + (w.mc / 1000).toFixed(0) + 'k';
        msg += `<code>MC: ${mcStr.padEnd(7, ' ')} | Precio: $${priceStr.padEnd(8, ' ')}</code> — <b>${w.symbol}</b>\n`;
      }
    }

    const totalAlerts = await Alert.countDocuments({ alertType: 'safe_early' });
    const totalGraduated = graduated.length;
    const winRate = totalAlerts > 0 ? (winners.length / totalAlerts * 100).toFixed(1) : '0';
    const totalTokensAnalyzed = await Token.estimatedDocumentCount();
    const discardedTokens = Math.max(0, totalTokensAnalyzed - totalAlerts);
    const discardedPercentage = totalTokensAnalyzed > 0 ? ((discardedTokens / totalTokensAnalyzed) * 100).toFixed(2) : '0.00';

    msg += '\n📊 <b>STATS:</b>\n';
    msg += `• ${totalTokensAnalyzed.toLocaleString('es-ES')} tokens analizados en total\n`;
    msg += `• ${discardedTokens.toLocaleString('es-ES')} tokens descartados (${discardedPercentage}%)\n`;
    msg += `• ${totalAlerts} alertas safe_early totales\n`;
    msg += `• ${winners.length} tokens > $30k MC (${winRate}% win rate)\n`;
    msg += `• ${totalGraduated} graduados a Raydium\n`;
    msg += '\n🤖 <i>Master PUMP Bot</i>';

    logger.info(`[DAILY_WINNERS] Sending report to channel ${channelId} (${winners.length} winners)`);

    await this.telegramClient.sendMessage(channelId, msg, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }
    });

    logger.info('[DAILY_WINNERS] Daily winners report sent successfully.');
  }
}

export const dailyWinnersCron = new DailyWinnersCron();
