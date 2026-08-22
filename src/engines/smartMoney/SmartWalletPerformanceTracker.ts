import cron from 'node-cron';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import SmartWallet from '../../models/SmartWallet';
import FomoBuyRecord from '../../models/FomoBuyRecord';
import FomoSignalRoi from '../../models/FomoSignalRoi';
import { WalletReputationEngine } from './WalletReputation';

/**
 * SmartWalletPerformanceTrackerCron — feed-derived reputation (Route B).
 * =============================================================================
 * Every 30 minutes it re-evaluates up to 100 SmartWallets whose reputation is
 * stale, then lets WalletReputationEngine assign ELITE/TRUSTED/WATCH/OBSERVED.
 *
 * DATA SOURCE (Route B — ZERO RPC, ZERO new infra):
 *   - Trades:      FomoBuyRecord (the FOMO swap feed ledger — every BUY with
 *                  wallet/handle/tokenMint/timestamp). Joins on the identity
 *                  wallet (== SmartWallet.address) or canonical handle.
 *   - Entry MC:    FomoSignalRoi.initialMarketCap (snapshot at first signal).
 *   - Outcome:     FomoSignalRoi.latestMarketCap (updated every 15 min by
 *                  FomoRoiTrackerCron via the pump.fun HTTP API — no RPC).
 *
 * This replaces the old SmartWalletTrade source, which was never populated
 * (only 3 test records), so the tracker ran but could never compute anything.
 *
 * Honest semantics:
 *   - winRate = "buy quality" proxy: fraction of buys where the token MC later
 *     rose above the entry MC. NOT realized PnL (the feed has no exits).
 *   - Trades without a resolved outcome (latest MC <= 0, or flat == entry) are
 *     skipped this cycle and retried later — never counted as a loss.
 *   - A wallet with no evaluable history stays OBSERVED (UNKNOWN), never a
 *     fabricated reputation.
 */
export class SmartWalletPerformanceTrackerCron {
  private isRunning = false;

  public start() {
    cron.schedule('*/30 * * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      logger.info('[PERFORMANCE_TRACKER] Starting SmartWallet performance update cycle...');
      try {
        await this.processWallets();
      } catch (error: any) {
        logger.error('[PERFORMANCE_TRACKER] Error during performance update:', error.message);
      } finally {
        this.isRunning = false;
        logger.info('[PERFORMANCE_TRACKER] Performance update cycle finished.');
      }
    });

    logger.info('[PERFORMANCE_TRACKER] Cron job initialized (runs every 30 mins).');
  }

  /**
   * Evaluates all pending SmartWallets (stale lastEvaluatedAt, up to 100/run).
   * Public so the one-off backfill script can drive the same logic.
   */
  public async processWallets(): Promise<void> {
    const now = Date.now();
    const thirtyMinsAgo = new Date(now - 30 * 60 * 1000);

    // Find up to 100 wallets that haven't been evaluated in the last 30 minutes
    const wallets = await SmartWallet.find({
      $or: [
        { lastEvaluatedAt: { $exists: false } },
        { lastEvaluatedAt: { $lte: thirtyMinsAgo } }
      ]
    }).limit(100);

    if (wallets.length === 0) {
      logger.debug('[PERFORMANCE_TRACKER] No wallets pending evaluation.');
      return;
    }

    logger.info(`[PERFORMANCE_TRACKER] Evaluating performance for ${wallets.length} wallets...`);

    let gained = 0;
    for (const wallet of wallets) {
      try {
        const changed = await this.evaluateWallet(wallet);
        if (changed) gained++;
      } catch (walletErr: any) {
        logger.error(`[PERFORMANCE_TRACKER] Error evaluating wallet ${wallet.address}: ${walletErr.message}`);
      }
    }
    if (gained > 0) {
      logger.info(`[PERFORMANCE_TRACKER] ${gained} wallets gained reputation data.`);
    }
  }

  /**
   * Evaluates one wallet's reputation from feed data. Returns true when a
   * reputation update (winRate/ROI metrics) was persisted.
   */
  public async evaluateWallet(wallet: any): Promise<boolean> {
    const cutoff = new Date(Date.now() - config.fomoReputationWindowMs);
    const handle = wallet.fomoHandle
      ? String(wallet.fomoHandle).toLowerCase().replace(/^@/, '')
      : undefined;

    // Trades = FOMO swap feed BUYs (join on identity wallet or canonical handle).
    const buys = await FomoBuyRecord.find({
      $or: [
        { wallet: wallet.address },
        ...(handle ? [{ handle }] : []),
      ],
      detectedAt: { $gte: cutoff },
    }).sort({ detectedAt: -1 }).limit(200).lean();

    if (buys.length === 0) {
      wallet.lastEvaluatedAt = new Date();
      await wallet.save();
      return false;
    }

    // Batch-load token outcomes (entry + latest MC) from FomoSignalRoi.
    const mints = [...new Set(buys.map((b: any) => b.tokenMint))];
    const rois = await FomoSignalRoi.find({ mint: { $in: mints } }).lean();
    const roiByMint = new Map((rois as any[]).map((r: any) => [r.mint, r]));

    let wins = 0;
    let losses = 0;
    const roisArr: number[] = [];

    for (const b of buys as any[]) {
      const roi = roiByMint.get(b.tokenMint);
      const entryMc = roi?.initialMarketCap;
      const maxMc = roi?.maxMarketCap || roi?.latestMarketCap;
      // UNKNOWN outcome → skip this cycle (retried later), never a fake loss.
      if (!entryMc || entryMc <= 0 || !maxMc || maxMc <= 0) continue;

      const peakRoi = typeof roi?.maxRoi === 'number' ? roi.maxRoi : (((maxMc - entryMc) / entryMc) * 100);
      if (peakRoi > 0) wins++;
      else if (peakRoi < 0) losses++;
      else continue; // flat / not yet resolved

      roisArr.push(peakRoi);
    }

    if (roisArr.length === 0) {
      // Buys exist but no resolved outcome yet — mark evaluated so it retries
      // on the next 30-min cycle once FomoRoiTrackerCron has fresh MCs.
      wallet.lastEvaluatedAt = new Date();
      await wallet.save();
      return false;
    }

    wallet.wins = wins;
    wallet.losses = losses;
    wallet.tradesObserved = wins + losses;
    wallet.winRate = (wins + losses) > 0 ? wins / (wins + losses) : 0;
    wallet.avgROI = roisArr.reduce((s, v) => s + v, 0) / roisArr.length;

    roisArr.sort((a, b) => a - b);
    const mid = Math.floor(roisArr.length / 2);
    wallet.medianROI = roisArr.length % 2 !== 0 ? roisArr[mid] : (roisArr[mid - 1] + roisArr[mid]) / 2;

    wallet.lastEvaluatedAt = new Date();
    await wallet.save();

    // Let the WalletReputation Engine re-evaluate its tier based on the new metrics.
    await WalletReputationEngine.evaluateReputation(wallet.address);
    return true;
  }
}

export const smartWalletPerformanceTrackerCron = new SmartWalletPerformanceTrackerCron();
