import cron from 'node-cron';
import { Telegram } from 'telegraf';
import Alert from '../models/Alert';
import Token from '../models/Token';
import { getSystemConfig } from '../models/SystemConfig';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { QueueManager } from '../queue/QueueManager';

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

    // Query safe_early alerts from the last 24 hours
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const alerts = await Alert.find({
      alertType: 'safe_early',
      createdAt: { $gte: oneDayAgo }
    }).sort({ createdAt: -1 }).lean();

    // Batch query all tokens at once (avoid N+1)
    const mints = Array.from(new Set(alerts.map(a => a.tokenMint)));
    const tokens = await Token.find({ mint: { $in: mints } }).lean();
    const tokenMap = new Map(tokens.map(t => [t.mint, t]));

    const winners: { rawSymbol: string; mc: number; status: string }[] = [];
    const seen = new Set<string>();

    for (const a of alerts) {
      const t = tokenMap.get(a.tokenMint);
      if (t && t.marketcap > 30000 && !seen.has(a.tokenMint)) {
        seen.add(a.tokenMint);
        winners.push({ 
          rawSymbol: (t.symbol || '???').trim().substring(0, 7), 
          mc: t.marketcap, 
          status: t.status || 'unknown' 
        });
      }
    }

    winners.sort((a, b) => b.mc - a.mc);

    const graduated = winners.filter(w => w.status === 'graduated');
    const others = winners.filter(w => w.status !== 'graduated');

    // Format message
    const dateStr = new Date().toLocaleDateString('es-ES', {
      day: '2-digit', month: 'short', year: 'numeric'
    });

    let msg = `🏆 <b>GANADORES</b> • ${dateStr}\n\n`;

    // Stats for graduated
    const topMC = graduated.length > 0 ? graduated[0] : null;
    let over10M = 0;
    let over1M = 0;
    let under1M = 0;
    
    for (const w of graduated) {
      if (w.mc >= 10_000_000) over10M++;
      else if (w.mc >= 1_000_000) over1M++;
      else under1M++;
    }

    msg += `🎓 <b>Graduados Raydium:</b> ${graduated.length}\n`;
    if (topMC) {
      const topMcStr = topMC.mc >= 1e6 ? (topMC.mc / 1e6).toFixed(1) + 'M' : (topMC.mc / 1e3).toFixed(0) + 'K';
      const safeTopSym = topMC.rawSymbol.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      msg += `🏅 <b>Top MC:</b> ${safeTopSym} (${topMcStr})\n`;
    }
    msg += `📈 &gt;10M: ${over10M} | &gt;1M: ${over1M} | &lt;1M: ${under1M}\n\n`;

    const buildTable = (items: typeof winners) => {
      let table = `<code>#  TOKEN     MC      P\n`;
      table += `───────────────────────\n`;
      items.forEach((w, i) => {
        const rank = (i + 1).toString().padEnd(2, ' ');
        
        let rawSym = w.rawSymbol;
        // Make sure it doesn't exceed 7 chars for alignment
        rawSym = rawSym.padEnd(7, ' ');
        const safeSym = rawSym.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        
        // MC
        let mcStr = '';
        if (w.mc >= 1e9) mcStr = (w.mc / 1e9).toFixed(1) + 'B';
        else if (w.mc >= 1e6) mcStr = (w.mc / 1e6).toFixed(1) + 'M';
        else if (w.mc >= 1e3) mcStr = (w.mc / 1e3).toFixed(0) + 'K';
        else mcStr = w.mc.toString();
        mcStr = mcStr.padStart(6, ' ');

        // Price
        const priceUsd = w.mc / 1_000_000_000;
        let priceStr = priceUsd < 0.0001 ? priceUsd.toFixed(5) : priceUsd.toFixed(4);
        priceStr = priceStr.replace(/^0\./, '.'); // compact
        priceStr = priceStr.padStart(6, ' ');

        table += `${rank} ${safeSym} ${mcStr} ${priceStr}\n`;
      });
      table += `</code>`;
      return table;
    };

    if (graduated.length > 0) {
      msg += buildTable(graduated) + '\n';
    }

    if (others.length > 0) {
      msg += `\n💀 <b>MUERTOS MC &gt; $30k:</b>\n`;
      msg += buildTable(others) + '\n';
    }

    const totalAlerts = await Alert.countDocuments({ alertType: 'safe_early', createdAt: { $gte: oneDayAgo } });
    const winRate = totalAlerts > 0 ? (winners.length / totalAlerts * 100).toFixed(1) : '0';

    // Redis may not be available in standalone crons process — defensive fallback
    let tokensAnalyzed = '0';
    try {
      const redis = QueueManager.getRedisConnection();
      tokensAnalyzed = (await redis.get('pulse:metrics:tokens_analyzed_daily').catch(() => null)) ?? '0';
      await redis.del('pulse:metrics:tokens_analyzed_daily').catch(() => {});
    } catch {
      // Redis unavailable — keep default '0'
    }
    const parsedTokens = parseInt(tokensAnalyzed || '0', 10).toLocaleString('es-ES');

    msg += '\n📊 <b>STATS GENERALES:</b>\n';
    msg += `• Tokens analizados: ${parsedTokens}\n`;
    msg += `• ${totalAlerts} alertas | ${winners.length} ganadores (${winRate}% win rate)\n`;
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
