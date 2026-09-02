import cron from 'node-cron';
import { Telegram } from 'telegraf';
import FomoBuyRecord from '../models/FomoBuyRecord';
import FomoSignalRoi from '../models/FomoSignalRoi';
import { getSystemConfig } from '../models/SystemConfig';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { getSolUsdPrice } from '../shared/solPrice';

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

    // Aggregate by token: exact multi-currency inflow + unique buyer handles.
    const byToken = new Map<string, {
      mint: string;
      solInflow: number;
      usdcInflow: number;
      usdtInflow: number;
      buyers: Set<string>;
    }>();
    const handleFlow = new Map<string, { sol: number; usdc: number; usdt: number }>();
    let totalSolInflow = 0;
    let totalUsdcInflow = 0;
    let totalUsdtInflow = 0;

    for (const b of buys as any[]) {
      const sym = b.quoteSymbol || 'SOL';
      const rawAmt = b.quoteSpent !== undefined
        ? b.quoteSpent
        : (sym === 'USDC' || sym === 'USDT'
            ? (b.solSpent > 50 ? b.solSpent : b.solSpent * getSolUsdPrice())
            : b.solSpent || 0);

      let solSpent = 0;
      let usdcSpent = 0;
      let usdtSpent = 0;

      if (sym === 'USDC') {
        usdcSpent = rawAmt;
        totalUsdcInflow += rawAmt;
      } else if (sym === 'USDT') {
        usdtSpent = rawAmt;
        totalUsdtInflow += rawAmt;
      } else {
        solSpent = rawAmt;
        totalSolInflow += rawAmt;
      }

      let e = byToken.get(b.tokenMint);
      if (!e) {
        e = { mint: b.tokenMint, solInflow: 0, usdcInflow: 0, usdtInflow: 0, buyers: new Set() };
        byToken.set(b.tokenMint, e);
      }
      e.solInflow += solSpent;
      e.usdcInflow += usdcSpent;
      e.usdtInflow += usdtSpent;

      if (b.handle) {
        let hObj = handleFlow.get(b.handle);
        if (!hObj) {
          hObj = { sol: 0, usdc: 0, usdt: 0 };
          handleFlow.set(b.handle, hObj);
        }
        hObj.sol += solSpent;
        hObj.usdc += usdcSpent;
        hObj.usdt += usdtSpent;
        e.buyers.add(b.handle);
      }
    }

    const fmtFlow = (sol: number, usdc: number, usdt: number): string => {
      const parts: string[] = [];
      if (sol > 0) parts.push(`${sol >= 1000 ? (sol / 1000).toFixed(1) + 'K' : sol.toFixed(1)} SOL`);
      if (usdc > 0) parts.push(`$${usdc >= 1000 ? (usdc / 1000).toFixed(1) + 'K' : usdc.toFixed(1)} USDC`);
      if (usdt > 0) parts.push(`$${usdt >= 1000 ? (usdt / 1000).toFixed(1) + 'K' : usdt.toFixed(1)} USDT`);
      return parts.length > 0 ? parts.join(' + ') : '0.00 SOL';
    };

    // Join token-level ROI tracking (FomoSignalRoi) so the report reflects the
    // actual outcome of each signal, coherent with the bot's signals.
    const mints = Array.from(byToken.keys());
    const roiDocs = await FomoSignalRoi.find({ mint: { $in: mints } }).lean();
    const roiMap = new Map((roiDocs as any[]).map((r) => [r.mint, r]));

    const tokens = Array.from(byToken.values()).map((t) => {
      const roi = roiMap.get(t.mint);
      const totalEstUsd = t.solInflow * 145 + t.usdcInflow + t.usdtInflow;
      return {
        mint: t.mint,
        solInflow: t.solInflow,
        usdcInflow: t.usdcInflow,
        usdtInflow: t.usdtInflow,
        totalEstUsd,
        inflowStr: fmtFlow(t.solInflow, t.usdcInflow, t.usdtInflow),
        buyers: t.buyers.size,
        symbol: roi?.symbol || undefined,
        maxRoi: typeof roi?.maxRoi === 'number' ? roi.maxRoi : null,
        latestRoi: typeof roi?.latestRoi === 'number' ? roi.latestRoi : null,
      };
    });

    // Sort: tokens with ROI first (by max ROI desc), then the rest by estimated USD inflow.
    tokens.sort((a, b) => {
      const aHas = a.maxRoi !== null;
      const bHas = b.maxRoi !== null;
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (aHas && bHas) return (b.maxRoi as number) - (a.maxRoi as number);
      return b.totalEstUsd - a.totalEstUsd;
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
          msg += `${i + 1}. <code>${shortMint(t.mint)}</code> — ${t.inflowStr} · ${t.buyers} 👥\n`;
        });
      }

      const topHandles = Array.from(handleFlow.entries())
        .map(([h, flow]) => ({
          handle: h,
          flow,
          estUsd: flow.sol * 145 + flow.usdc + flow.usdt,
          str: fmtFlow(flow.sol, flow.usdc, flow.usdt),
        }))
        .sort((a, b) => b.estUsd - a.estUsd)
        .slice(0, 5);

      if (topHandles.length > 0) {
        msg += `\n👑 <b>Top compradores (por volumen):</b>\n`;
        for (const h of topHandles) {
          const clean = h.handle.replace(/^@/, '');
          msg += `• <a href="https://fomo.family/profile/${encodeURIComponent(clean)}">@${esc(clean)}</a> — ${h.str}\n`;
        }
      }
    }

    const totalInflowFormatted = fmtFlow(totalSolInflow, totalUsdcInflow, totalUsdtInflow);

    msg += `\n📊 <b>STATS DEL DÍA:</b>\n`;
    msg += `• Señales enviadas: ${tokens.length}\n`;
    msg += `• Compras detectadas: ${buys.length}\n`;
    msg += `• Ganadores: ${winners.length} (${withRoi.length > 0 ? Math.round((winners.length / withRoi.length) * 100) : 0}% win rate)\n`;
    msg += `• Compradores únicos: ${handleFlow.size}\n`;
    msg += `• Inflow total: ${totalInflowFormatted}\n`;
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
