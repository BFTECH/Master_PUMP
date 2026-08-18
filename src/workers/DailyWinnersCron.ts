import cron from 'node-cron';
import { Telegram } from 'telegraf';
import FomoBuyRecord from '../models/FomoBuyRecord';
import FomoSignalRoi from '../models/FomoSignalRoi';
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

    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    // The signals actually given to Telegram are the FOMO feed BUY signals.
    const buys = await FomoBuyRecord.find({
      source: 'fomo_feed_signal',
      detectedAt: { $gte: oneDayAgo },
    }).lean();

    // Aggregate by token: total SOL inflow + unique buyer handles.
    const byToken = new Map<string, { mint: string; inflow: number; buyers: Set<string> }>();
    const handleFlow = new Map<string, number>();
    let totalInflow = 0;

    for (const b of buys as any[]) {
      const sol = b.solSpent || 0;
      totalInflow += sol;

      let e = byToken.get(b.tokenMint);
      if (!e) {
        e = { mint: b.tokenMint, inflow: 0, buyers: new Set() };
        byToken.set(b.tokenMint, e);
      }
      e.inflow += sol;
      if (b.handle) {
        e.buyers.add(b.handle);
        handleFlow.set(b.handle, (handleFlow.get(b.handle) || 0) + sol);
      }
    }

    // Join token-level ROI tracking (FomoSignalRoi) so the report reflects the
    // actual outcome of each signal, coherent with the bot's signals.
    const mints = Array.from(byToken.keys());
    const roiDocs = await FomoSignalRoi.find({ mint: { $in: mints } }).lean();
    const roiMap = new Map((roiDocs as any[]).map((r) => [r.mint, r]));

    const tokens = Array.from(byToken.values()).map((t) => {
      const roi = roiMap.get(t.mint);
      return {
        mint: t.mint,
        inflow: t.inflow,
        buyers: t.buyers.size,
        symbol: roi?.symbol || undefined,
        maxRoi: typeof roi?.maxRoi === 'number' ? roi.maxRoi : null,
        latestRoi: typeof roi?.latestRoi === 'number' ? roi.latestRoi : null,
      };
    });

    // Sort: tokens with ROI first (by max ROI desc), then the rest by inflow.
    tokens.sort((a, b) => {
      const aHas = a.maxRoi !== null;
      const bHas = b.maxRoi !== null;
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (aHas && bHas) return (b.maxRoi as number) - (a.maxRoi as number);
      return b.inflow - a.inflow;
    });

    const winners = tokens.filter((t) => (t.maxRoi ?? 0) > 0);
    const withRoi = tokens.filter((t) => t.maxRoi !== null);
    const unknown = tokens.filter((t) => t.maxRoi === null);

    const shortMint = (m: string) => (m.length > 12 ? `${m.slice(0, 6)}…${m.slice(-4)}` : m);
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const roiStr = (v: number | null) => (v === null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(0)}%`);

    const dateStr = new Date().toLocaleDateString('es-ES', {
      day: '2-digit', month: 'short', year: 'numeric'
    });

    let msg = `🏆 <b>GANADORES DEL DÍA</b> • ${dateStr}\n\n`;

    if (tokens.length === 0) {
      msg += `Sin señales FOMO en las últimas 24h.\n`;
    } else {
      if (winners.length > 0) {
        msg += `📈 <b>Ganadores (ROI máx):</b>\n`;
        winners.slice(0, 10).forEach((t, i) => {
          const name = t.symbol ? `$${esc(t.symbol)}` : `<code>${shortMint(t.mint)}</code>`;
          msg += `${i + 1}. ${name} — ${roiStr(t.maxRoi)} máx · ${roiStr(t.latestRoi)} actual · ${t.buyers} 👥\n`;
        });
      }

      const losers = withRoi.filter((t) => (t.maxRoi ?? 0) <= 0);
      if (losers.length > 0) {
        msg += `\n📉 <b>Perdedores:</b>\n`;
        losers.slice(0, 5).forEach((t, i) => {
          const name = t.symbol ? `$${esc(t.symbol)}` : `<code>${shortMint(t.mint)}</code>`;
          msg += `${i + 1}. ${name} — ${roiStr(t.maxRoi)} máx · ${t.buyers} 👥\n`;
        });
      }

      if (unknown.length > 0) {
        msg += `\n❓ <b>Sin ROI (por inflow):</b>\n`;
        unknown.slice(0, 5).forEach((t, i) => {
          msg += `${i + 1}. <code>${shortMint(t.mint)}</code> — ${t.inflow.toFixed(1)} SOL · ${t.buyers} 👥\n`;
        });
      }

      const topHandles = Array.from(handleFlow.entries()).sort((a, b) => b[1] - a[1]).slice(0, 5);
      if (topHandles.length > 0) {
        msg += `\n👑 <b>Top compradores (por SOL):</b>\n`;
        for (const [h, sol] of topHandles) {
          const clean = h.replace(/^@/, '');
          msg += `• <a href="https://fomo.family/profile/${encodeURIComponent(clean)}">@${esc(clean)}</a> — ${sol.toFixed(1)} SOL\n`;
        }
      }
    }

    msg += `\n📊 <b>STATS DEL DÍA:</b>\n`;
    msg += `• Señales enviadas: ${tokens.length}\n`;
    msg += `• Compras detectadas: ${buys.length}\n`;
    msg += `• Ganadores: ${winners.length} (${withRoi.length > 0 ? Math.round((winners.length / withRoi.length) * 100) : 0}% win rate)\n`;
    msg += `• Compradores únicos: ${handleFlow.size}\n`;
    msg += `• Inflow total: ${totalInflow.toFixed(1)} SOL\n`;
    msg += `\n🤖 <i>Master PUMP Bot</i>`;

    logger.info(`[DAILY_WINNERS] Sending report to channel ${channelId} (${tokens.length} tokens)`);

    await this.telegramClient.sendMessage(channelId, msg, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }
    });

    logger.info('[DAILY_WINNERS] Daily winners report sent successfully.');
  }
}

export const dailyWinnersCron = new DailyWinnersCron();
