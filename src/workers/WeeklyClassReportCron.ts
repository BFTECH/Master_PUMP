import cron from 'node-cron';
import { Telegram } from 'telegraf';
import FomoBuyRecord from '../models/FomoBuyRecord';
import FomoSignalRoi from '../models/FomoSignalRoi';
import SignalSourceModeConfig from '../models/SignalSourceModeConfig';
import SmartWallet from '../models/SmartWallet';
import { getSystemConfig } from '../models/SystemConfig';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { FOMO_SIGNAL_SOURCES } from '../engines/fomo/types';
import {
  evaluateExitRule,
  summarizeExitRule,
  formatExitRuleSummary,
  DEFAULT_EXIT_RULE,
} from '../engines/fomo/ExitRule';

/**
 * Every path that can emit a signal MUST be measured. The on-chain monitor
 * (fomo_wallet_monitor) is the authoritative realtime source today; measuring
 * only the feed hid the path that actually produces the alerts.
 */
const SIGNAL_SOURCES = FOMO_SIGNAL_SOURCES;

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export class WeeklyClassReportCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[WEEKLY_CLASS_REPORT] TELEGRAM_TOKEN is missing. Report cannot be sent.');
    }
  }

  public start() {
    // Programar cada domingo a las 7:30 PM hora de Venezuela (America/Caracas / UTC-4)
    cron.schedule(
      '30 19 * * 0',
      async () => {
        if (this.isRunning) return;
        this.isRunning = true;

        try {
          await this.sendWeeklyReport();
        } catch (error: any) {
          logger.error('[WEEKLY_CLASS_REPORT] Error sending weekly class report:', error.message);
        } finally {
          this.isRunning = false;
        }
      },
      {
        timezone: 'America/Caracas',
      }
    );

    logger.info('[WEEKLY_CLASS_REPORT] Weekly Class Report Cron initialized (runs Sundays at 7:30 PM VET).');
  }

  public async generateReportText(days: number = 7): Promise<string> {
    const now = new Date();
    const windowStart = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const configDoc = await SignalSourceModeConfig.findOne({ key: 'signal_source_mode' }).lean();
    const topTraders = (configDoc?.topTraders || []).map((h: string) => String(h).toLowerCase().replace(/^@+/, '').trim());
    const topTradersSet = new Set(topTraders);

    // Proyección explícita: solo se leen estos campos, así que no hay razón para
    // traer el documento completo de ~1100 wallets al heap de pulse-crons.
    const smartWallets = await SmartWallet.find({})
      .select('address fomoHandle reputation winRate tradesObserved qualityScore')
      .lean();
    const swByAddress = new Map();
    const swByHandle = new Map();
    for (const sw of smartWallets as any[]) {
      if (sw.address) swByAddress.set(sw.address, sw);
      if (sw.fomoHandle) swByHandle.set(String(sw.fomoHandle).toLowerCase().replace(/^@+/, ''), sw);
    }

    const buys = await FomoBuyRecord.find({
      source: { $in: SIGNAL_SOURCES },
      detectedAt: { $gte: windowStart }
    }).sort({ detectedAt: 1 }).lean();

    const distinctMints = [...new Set((buys as any[]).map((b) => b.tokenMint).filter(Boolean))];
    const rois = await FomoSignalRoi.find({ mint: { $in: distinctMints } }).lean();
    const roiByMint = new Map((rois as any[]).map((r) => [r.mint, r]));

    const seenTraderToken = new Set();
    const tokens = new Map<string, any>();

    for (const buy of buys as any[]) {
      const handle = String(buy.handle || '').toLowerCase().replace(/^@+/, '');
      const mint = buy.tokenMint;
      if (!handle || !mint) continue;

      const firstBuyKey = `${handle}:${mint}`;
      if (seenTraderToken.has(firstBuyKey)) continue;
      seenTraderToken.add(firstBuyKey);

      const buyTime = new Date(buy.detectedAt).getTime();
      let item = tokens.get(mint);

      if (!item || (buyTime - item.firstBuyAt > 300000)) {
        const roi = roiByMint.get(mint);
        item = {
          mint,
          firstBuyAt: buyTime,
          uniqueBuyers: new Map(),
          signaled: false,
          signalClass: '',
          symbol: roi?.symbol || buy.tokenSymbol || '?',
          initialMc: roi?.initialMarketCap || buy.marketCap || 0,
          maxRoi: typeof roi?.maxRoi === 'number' ? roi.maxRoi : null,
          latestRoi: typeof roi?.latestRoi === 'number' ? roi.latestRoi : null,
          // The rule is evaluated on the sampled price path, not on the peak.
          exit: evaluateExitRule(
            roi?.samples,
            DEFAULT_EXIT_RULE,
            roi?.firstSeenAt ? new Date(roi.firstSeenAt).getTime() : undefined
          ),
        };
        tokens.set(mint, item);
      }

      const sw = swByHandle.get(handle) || swByAddress.get(buy.wallet);
      const isTop = topTradersSet.has(handle);
      const rep = sw?.reputation || buy.smartWalletReputation || 'OBSERVED';
      const isSmart = rep === 'ELITE' || rep === 'TRUSTED';
      const winRate = sw?.winRate !== undefined ? Number(sw.winRate) : undefined;
      const tradesObserved = sw?.tradesObserved ?? 0;

      item.uniqueBuyers.set(handle, {
        handle,
        wallet: buy.wallet,
        isTop,
        isSmart,
        reputation: rep,
        winRate,
        tradesObserved,
        qualityScore: sw?.qualityScore,
        solSpent: buy.solSpent || 0,
        timestamp: buyTime
      });

      if (!item.signaled) {
        const buyersList = Array.from(item.uniqueBuyers.values()) as any[];
        const uniqueWallets = buyersList.length;
        const isSoloBuyer = uniqueWallets === 1;

        const smartMoneyWallets = buyersList.filter(b => b.isSmart).length;
        const topTraderBuyers = buyersList.filter(b => b.isTop);
        const hasTopTrader = topTraderBuyers.length > 0;
        const authorityBuyers = buyersList.filter(b => b.isTop || b.isSmart);
        const hasAuthorityBuyer = authorityBuyers.length > 0;
        const maxAuthoritySpend = authorityBuyers.reduce((max, b) => Math.max(max, b.solSpent || 0), 0);
        const isEarlyBondingCurve = item.initialMc > 0 && item.initialMc <= 55000;
        const hasConvictionCapital = maxAuthoritySpend >= 0.5 || maxAuthoritySpend === 0;
        const hasSuperAlpha = buyersList.some(b => b.isTop || (b.qualityScore !== undefined && b.qualityScore >= 95));

        const isSuperMoon = uniqueWallets >= 2 && (topTraderBuyers.length >= 2 || (hasTopTrader && smartMoneyWallets >= 1));
        const isMoonEligible = isEarlyBondingCurve && hasAuthorityBuyer && (uniqueWallets >= 2 || hasConvictionCapital);

        let sClass = 'FOMO';
        if (isSuperMoon) sClass = 'SUPER_MOON';
        else if (isMoonEligible) sClass = 'MOON_TOKEN';
        else if (uniqueWallets >= 2 && smartMoneyWallets >= 1) sClass = 'FOMO_SMART_MONEY';
        else if (uniqueWallets >= 2) sClass = 'CONVERGENCE';
        else if (smartMoneyWallets >= 1 || hasTopTrader) sClass = 'SMART_MONEY';
        else sClass = 'FOMO';

        // Ceiling Gates
        const FOMO_CLASS_MAX_MC = 45000;
        const SMART_MONEY_MAX_MC = 200000;
        const CONVERGENCE_MAX_MC = 400000;
        // MOON_TOKEN floor gate — mirrors ConvergenceDetector exactly, so the
        // report measures the same population the detector actually emits.
        if (sClass === 'MOON_TOKEN' && item.initialMc > 0 && item.initialMc < config.fomoMoonMinMc) continue;
        if (sClass === 'FOMO' && item.initialMc > FOMO_CLASS_MAX_MC) continue;
        if (sClass === 'SMART_MONEY' && item.initialMc > SMART_MONEY_MAX_MC) continue;
        if (sClass === 'CONVERGENCE' && item.initialMc > CONVERGENCE_MAX_MC && !hasSuperAlpha) continue;

        // Balanced Anti-Dump Gates (Single Buyers)
        if (isSoloBuyer) {
          const solo = buyersList[0];
          const hasBadHistory = typeof solo.winRate === 'number' && solo.winRate < 0.20 && solo.tradesObserved >= 10;
          const isGradZone = item.initialMc >= 35000 && item.initialMc <= 55000;

          if (hasBadHistory) continue;

          if (sClass === 'SMART_MONEY' && !hasTopTrader) {
            const soloQuality = solo.qualityScore ?? 0;
            if (soloQuality < 95) continue;
          }

          if (isGradZone && (!solo.isSmart || hasBadHistory)) continue;
        }

        item.signaled = true;
        item.signalClass = sClass;
      }
    }

    const signaledTokens = Array.from(tokens.values()).filter(t => t.signaled);

    const classesOrder = [
      { key: 'SUPER_MOON', label: 'SUPER_MOON', icon: '🚨💎' },
      { key: 'MOON_TOKEN', label: 'MOON_TOKEN', icon: '🚀🌙' },
      { key: 'FOMO_SMART_MONEY', label: 'FOMO_SMART_MONEY', icon: '🌟' },
      { key: 'CONVERGENCE', label: 'CONVERGENCE', icon: '👥' },
      { key: 'SMART_MONEY', label: 'SMART_MONEY', icon: '🧠' },
      { key: 'FOMO', label: 'FOMO', icon: '⚡' },
    ];

    const totalSignals = signaledTokens.length;
    const allWithRoi = signaledTokens.filter(t => t.maxRoi !== null);
    const allWinners = allWithRoi.filter(t => t.maxRoi > 0);
    const globalWr = allWithRoi.length > 0 ? (allWinners.length / allWithRoi.length) * 100 : 0;
    const globalAvgRoi = allWithRoi.length > 0 ? allWithRoi.reduce((s, t) => s + t.maxRoi, 0) / allWithRoi.length : 0;
    const globalMedianRoi = computeMedian(allWithRoi.map(t => t.maxRoi as number));
    const highestRoi = allWithRoi.length > 0 ? Math.max(...allWithRoi.map(t => t.maxRoi ?? 0)) : 0;

    const tp25Count = allWithRoi.filter(t => t.maxRoi >= 25).length;
    const tp50Count = allWithRoi.filter(t => t.maxRoi >= 50).length;
    const tp100Count = allWithRoi.filter(t => t.maxRoi >= 100).length;

    const tp25Pct = allWithRoi.length > 0 ? ((tp25Count / allWithRoi.length) * 100).toFixed(0) : '0';
    const tp50Pct = allWithRoi.length > 0 ? ((tp50Count / allWithRoi.length) * 100).toFixed(0) : '0';
    const tp100Pct = allWithRoi.length > 0 ? ((tp100Count / allWithRoi.length) * 100).toFixed(0) : '0';

    const dateStr = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    }).format(now);

    let msg = `📅 <b>WEEKLY CONSOLIDATED REPORT (${days}D)</b>\n`;
    msg += `🗓️ <i>Week ending ${dateStr} • Quantitative Track Record</i>\n`;
    msg += `━━━━━━━━━━━━━━\n\n`;

    for (let i = 0; i < classesOrder.length; i++) {
      const c = classesOrder[i];
      const list = signaledTokens.filter(t => t.signalClass === c.key);
      const withRoi = list.filter(t => t.maxRoi !== null);
      const winners = withRoi.filter(t => t.maxRoi > 0);
      const superWinners = withRoi.filter(t => t.maxRoi >= 50);
      const wr = withRoi.length > 0 ? (winners.length / withRoi.length) * 100 : null;
      const avgRoi = withRoi.length > 0 ? withRoi.reduce((s, t) => s + t.maxRoi, 0) / withRoi.length : null;
      const medianRoi = computeMedian(withRoi.map(t => t.maxRoi as number));

      superWinners.sort((a, b) => (b.maxRoi ?? 0) - (a.maxRoi ?? 0));
      const winnersStr = superWinners.length > 0
        ? superWinners.slice(0, 2).map(w => `$${w.symbol} (+${Math.round(w.maxRoi)}%)`).join(', ')
        : null;

      msg += `${c.icon} <b>${c.label}</b> (<b>${list.length}</b> signals · evaluated <b>${withRoi.length}</b>)\n`;

      if (list.length === 0) {
        msg += `└ <i>No signals in this window</i>\n\n`;
      } else {
        // The percentage is never printed without its denominator — see the
        // matching note in DailyClassReportCron: a class with 231 signals and a
        // single resolved token used to read as "231 signals · 100.0% WR".
        // Two definitions, labelled so they can never be confused:
        //   "peak > 0" asks whether the price EVER rose above entry (generous);
        //   the exit rule asks what a subscriber could actually have taken.
        const wrStr = withRoi.length > 0
          ? `<b>${wr!.toFixed(1)}%</b> WR peak&gt;0 (${winners.length}W/${withRoi.length - winners.length}L)`
          : '<i>no resolved sample</i>';
        const avgRoiStr = avgRoi !== null ? `<b>${avgRoi >= 0 ? '+' : ''}${avgRoi.toFixed(0)}%</b> Avg` : '—';
        const medRoiStr = avgRoi !== null ? `<b>${medianRoi >= 0 ? '+' : ''}${medianRoi.toFixed(0)}%</b> Med` : '—';
        const ruleStr = formatExitRuleSummary(summarizeExitRule(list));

        if (winnersStr) {
          msg += `├ ${wrStr} · ${avgRoiStr} · Med: ${medRoiStr}\n`;
          msg += `├ ${ruleStr}\n`;
          msg += `└ 🏆 <i>${winnersStr}</i>\n\n`;
        } else {
          msg += `├ ${wrStr} · ${avgRoiStr} · Med: ${medRoiStr}\n`;
          msg += `└ ${ruleStr}\n\n`;
        }
      }
    }

    msg += `━━━━━━━━━━━━━━\n`;
    msg += `🔥 <b>WEEKLY OVERALL TOTAL:</b>\n`;
    msg += `• <b>Signals issued:</b> <b>${totalSignals}</b>  ·  resolved with ROI: <b>${allWithRoi.length}</b> (${allWinners.length}W / ${allWithRoi.length - allWinners.length}L)\n`;
    msg += `• <b>Weekly Win Rate (peak&gt;0):</b> <b>${globalWr.toFixed(1)}%</b> (${allWinners.length}W/${allWithRoi.length - allWinners.length}L)\n`;
    msg += `• <b>Weekly (exit rule):</b> ${formatExitRuleSummary(summarizeExitRule(signaledTokens))}\n`;
    msg += `• <b>Average ROI:</b> <b>${globalAvgRoi >= 0 ? '+' : ''}${globalAvgRoi.toFixed(1)}%</b>   │   <b>Median:</b> <b>${globalMedianRoi >= 0 ? '+' : ''}${globalMedianRoi.toFixed(1)}%</b>\n\n`;
    msg += `🎯 <b>TARGET ACHIEVEMENTS (7 Days):</b>\n`;
    msg += `• 🎯 <b>TP 1 (+25%):</b> <b>${tp25Pct}%</b> (${tp25Count}/${allWithRoi.length})\n`;
    msg += `• 🎯 <b>TP 2 (+50%):</b> <b>${tp50Pct}%</b> (${tp50Count}/${allWithRoi.length})\n`;
    msg += `• 🚀 <b>TP 3 (+100% / 2x+):</b> <b>${tp100Pct}%</b> (${tp100Count}/${allWithRoi.length})\n\n`;
    msg += `🏆 <b>Weekly Peak Maximum:</b> +${Math.round(highestRoi)}%\n`;
    msg += `📌 <i>Metrics from BOTH signal paths (feed + on-chain monitor). Two definitions: "peak&gt;0" = the price rose above entry at ANY point (generous, nobody exits at the peak); "rule v1" = first touch of TP +50% / SL -30% / 60 min over the SAMPLED path (what a subscriber could actually take). A level crossed between 15-min samples is scored as a time exit, never promoted to a TP.</i>`;

    return msg;
  }

  public async sendWeeklyReport(days: number = 7): Promise<void> {
    const sysConfig = await getSystemConfig();
    const channelId = sysConfig.alertChannelId || config.pulseAlertChatId;

    if (!channelId || !this.telegramClient) {
      logger.warn('[WEEKLY_CLASS_REPORT] Telegram credentials or channel ID missing. Skipping.');
      return;
    }

    logger.info(`[WEEKLY_CLASS_REPORT] Generating weekly consolidated report (${days} days)...`);
    const msg = await this.generateReportText(days);

    logger.info(`[WEEKLY_CLASS_REPORT] Sending report to channel ${channelId}`);
    await this.telegramClient.sendMessage(channelId, msg, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }
    });

    logger.info('[WEEKLY_CLASS_REPORT] Weekly class report sent successfully.');
  }
}

export const weeklyClassReportCron = new WeeklyClassReportCron();
