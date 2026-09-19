import cron from 'node-cron';
import { Telegram } from 'telegraf';
import FomoBuyRecord from '../models/FomoBuyRecord';
import FomoSignalRoi from '../models/FomoSignalRoi';
import { getSystemConfig } from '../models/SystemConfig';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { getSolUsdPrice } from '../shared/solPrice';
import { escapeHtml } from '../shared/telegramHtml';
import { FOMO_SIGNAL_SOURCES } from '../engines/fomo/types';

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

    // EVERY path that can emit a signal. Filtering on the feed alone left this
    // report blind once the on-chain monitor became the authoritative source.
    const buys = await FomoBuyRecord.find({
      source: { $in: FOMO_SIGNAL_SOURCES },
      detectedAt: { $gte: oneDayAgo },
    }).lean();

    // Live SOL/USD for the USD-estimate ordering below. Resolved once per
    // report so every comparison uses the same price; the cache is stable and
    // the loops here are synchronous, so one read is equivalent to reading it
    // per element (and keeps the price service out of a hot loop).
    const solUsdPrice = getSolUsdPrice();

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
            ? (b.solSpent > 50 ? b.solSpent : b.solSpent * solUsdPrice)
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
      const totalEstUsd = t.solInflow * solUsdPrice + t.usdcInflow + t.usdtInflow;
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

    const rankIcons = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
    const shortMint = (m: string) => (m.length > 12 ? `${m.slice(0, 6)}…${m.slice(-4)}` : m);
    const esc = escapeHtml;
    const roiStr = (v: number | null) => (v === null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(0)}%`);

    const dateStr = new Date().toLocaleDateString('en-US', {
      day: '2-digit', month: 'short', year: 'numeric'
    });

    let msg = `🏆 <b>FOMO RADAR • WINNERS OF THE DAY</b>\n`;
    msg += `📅 <i>${dateStr} (Last 24h Recap)</i>\n\n`;

    if (tokens.length === 0) {
      msg += `<i>No FOMO signals detected in the last 24h.</i>\n`;
    } else {
      if (winners.length > 0) {
        msg += `🚀 <b>TOP WINNERS (MAX ROI)</b>\n`;
        msg += `━━━━━━━━━━━━━━━━━━━━\n`;
        winners.slice(0, 10).forEach((t, i) => {
          const rank = rankIcons[i] || `${i + 1}.`;
          const sym = t.symbol ? `$${esc(t.symbol)}` : `<code>${shortMint(t.mint)}</code>`;
          const tokenLink = `<a href="https://dexscreener.com/solana/${t.mint}"><b>${sym}</b></a>`;
          const fire = (t.maxRoi ?? 0) >= 500 ? ' 🔥' : (t.maxRoi ?? 0) >= 100 ? ' ⚡' : '';
          const currentRoiStr = typeof t.latestRoi === 'number'
            ? `${t.latestRoi >= 0 ? '+' : ''}${t.latestRoi.toFixed(0)}%`
            : '—';
          const buyerLabel = t.buyers === 1 ? 'Buyer' : 'Buyers';

          msg += `${rank} ${tokenLink} ➔ <b>${roiStr(t.maxRoi)} MAX</b>${fire}\n`;
          msg += `   └ <i>Current: ${currentRoiStr}</i> · ${t.buyers} ${buyerLabel}\n\n`;
        });
      }

      const topHandles = Array.from(handleFlow.entries())
        .map(([h, flow]) => ({
          handle: h,
          flow,
          estUsd: flow.sol * solUsdPrice + flow.usdc + flow.usdt,
          str: fmtFlow(flow.sol, flow.usdc, flow.usdt),
        }))
        .sort((a, b) => b.estUsd - a.estUsd)
        .slice(0, 5);

      if (topHandles.length > 0) {
        msg += `👑 <b>TOP SMART MONEY BUYERS</b>\n`;
        msg += `━━━━━━━━━━━━━━━━━━━━\n`;
        for (const h of topHandles) {
          const clean = h.handle.replace(/^@/, '');
          msg += `• <a href="https://fomo.family/profile/${encodeURIComponent(clean)}"><b>@${esc(clean)}</b></a> ➔ <b>${h.str}</b>\n`;
        }
        msg += `\n`;
      }
    }

    const totalInflowFormatted = fmtFlow(totalSolInflow, totalUsdcInflow, totalUsdtInflow);
    const winRate = withRoi.length > 0 ? Math.round((winners.length / withRoi.length) * 100) : 0;

    msg += `📊 <b>24H PERFORMANCE OVERVIEW</b>\n`;
    msg += `━━━━━━━━━━━━━━━━━━━━\n`;
    msg += `🎯 <b>Win Rate:</b> ${winRate}% (${winners.length}/${tokens.length} signals)\n`;
    msg += `💰 <b>Total Inflow:</b> ${totalInflowFormatted}\n`;
    msg += `👥 <b>Insiders Tracked:</b> ${handleFlow.size} unique buyers\n`;
    msg += `⚡ <b>Total Buys:</b> ${buys.length} transactions\n\n`;
    msg += `💎 <i>FOMO Radar PRO • Smart Money Alpha</i>`;

    logger.info(`[DAILY_WINNERS] Sending report to channel ${channelId} (${tokens.length} tokens)`);

    await this.telegramClient.sendMessage(channelId, msg, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }
    });

    logger.info('[DAILY_WINNERS] Daily winners report sent successfully.');
  }
}

export const dailyWinnersCron = new DailyWinnersCron();
