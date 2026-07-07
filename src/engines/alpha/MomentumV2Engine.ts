import mongoose from 'mongoose';
import { IToken } from '../../models/Token';
import Trade, { ITrade } from '../../models/Trade';
import WalletProfile from '../../models/WalletProfile';
import { logger } from '../../shared/logger';

export interface MomentumV2Result {
  velocity_30s_pct: number;
  velocity_50swaps_pct: number;
  acceleration_30s_pct: number;
  sell_acceleration_30s: number;
  ewma_10: number;
  ewma_30: number;
  ewma_60: number;
  ewma_120: number;
  shannon_entropy: number;
  hhi_holdings: number;
  ofi_30s_pct: number;
  ofi_100swaps_pct: number;
  avg_holder_bayesian_score: number;
  median_holder_survival_days: number;
  smart_money_ratio: number;
}

export class MomentumV2Engine {
  // Quantiles cache for relative ranking (to prevent data drift)
  private static cachedQuantiles: Record<string, number[]> = {};
  private static lastQuantilesUpdate = 0;
  private static readonly QUANTILES_TTL_MS = 15 * 60 * 1000; // 15 minutes

  /**
   * Updates global quantiles of token metrics from MongoDB to compute percentiles.
   * This achieves Relative Percentile Normalization efficiently in O(1) time.
   */
  private static async updateGlobalQuantiles(): Promise<void> {
    const now = Date.now();
    if (Object.keys(this.cachedQuantiles).length > 0 && (now - this.lastQuantilesUpdate) < this.QUANTILES_TTL_MS) {
      return;
    }

    try {
      // Fetch recent feature snapshots to build relative percentiles
      // We look at the last 1000 feature snapshots in MongoDB
      const FeatureSnapshot = mongoose.model('FeatureSnapshot');
      const recentSnapshots = await FeatureSnapshot.find({})
        .sort({ timestamp: -1 })
        .limit(1000)
        .select('features')
        .lean();

      if (recentSnapshots.length < 50) {
        // Fallback default quantiles if database doesn't have enough snapshots yet
        this.cachedQuantiles = {
          velocity_30s: [0.01, 0.05, 0.15, 0.35, 0.75, 1.5, 3.0, 6.0, 15.0],
          velocity_50swaps: [0.02, 0.08, 0.20, 0.45, 0.90, 1.8, 3.5, 7.0, 18.0],
          acceleration_30s: [-1.0, -0.3, -0.05, 0.0, 0.05, 0.2, 0.6, 1.5, 5.0],
          ofi_30s: [-0.9, -0.6, -0.3, 0.0, 0.3, 0.6, 0.8, 0.95, 0.99],
          ofi_100swaps: [-0.85, -0.5, -0.2, 0.0, 0.2, 0.5, 0.75, 0.92, 0.98]
        };
        this.lastQuantilesUpdate = now;
        return;
      }

      const getMetricArray = (key: string): number[] => {
        return recentSnapshots
          .map((s: any) => s.features?.[key])
          .filter((v: any) => v !== undefined && v !== null)
          .sort((a: number, b: number) => a - b);
      };

      const metrics = ['velocity_30s_pct', 'velocity_50swaps_pct', 'acceleration_30s_pct', 'ofi_30s_pct', 'ofi_100swaps_pct'];
      const newQuantiles: Record<string, number[]> = {};

      for (const metric of metrics) {
        const sorted = getMetricArray(metric);
        if (sorted.length < 10) {
          // Fallback if metric is empty
          newQuantiles[metric.replace('_pct', '')] = [0, 0, 0, 0, 0, 0, 0, 0, 0];
          continue;
        }
        const quantList: number[] = [];
        for (let i = 1; i <= 9; i++) {
          const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * (i / 10)));
          quantList.push(sorted[idx]);
        }
        newQuantiles[metric.replace('_pct', '')] = quantList;
      }

      this.cachedQuantiles = newQuantiles;
      this.lastQuantilesUpdate = now;
      logger.info(`[MOMENTUM_V2_ENGINE] Updated relative quantiles for normalization.`);
    } catch (err: any) {
      logger.warn(`[MOMENTUM_V2_ENGINE] Failed to update global quantiles: ${err.message}`);
    }
  }

  /**
   * Helper to map a raw metric to its percentile (0.0 to 1.0) using cached quantiles.
   */
  private static getPercentile(key: string, val: number): number {
    const quantiles = this.cachedQuantiles[key];
    if (!quantiles) return 0.5; // fallback neutral
    for (let i = 0; i < 9; i++) {
      if (val < quantiles[i]) {
        return i / 10.0;
      }
    }
    return 1.0;
  }

  /**
   * Core execution method: computes the rich feature embedding for a token at a given timestamp.
   */
  public static async calculate(token: IToken, trades: any[], targetTime: Date = new Date()): Promise<MomentumV2Result> {
    const targetMs = targetTime.getTime();

    // Ensure our global quantiles are fresh
    await this.updateGlobalQuantiles();

    // Sort trades chronologically up to targetTime
    const historicalTrades = trades
      .filter(t => new Date(t.timestamp).getTime() <= targetMs)
      .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    if (historicalTrades.length === 0) {
      return {
        velocity_30s_pct: 0.0,
        velocity_50swaps_pct: 0.0,
        acceleration_30s_pct: 0.0,
        sell_acceleration_30s: 0.0,
        ewma_10: 0.0,
        ewma_30: 0.0,
        ewma_60: 0.0,
        ewma_120: 0.0,
        shannon_entropy: 0.0,
        hhi_holdings: 0.0,
        ofi_30s_pct: 0.0,
        ofi_100swaps_pct: 0.0,
        avg_holder_bayesian_score: 0.0,
        median_holder_survival_days: 0.0,
        smart_money_ratio: 0.0
      };
    }

    // 1. Time-window filters
    const trades30s = historicalTrades.filter(t => targetMs - new Date(t.timestamp).getTime() <= 30000);
    const trades60s = historicalTrades.filter(t => targetMs - new Date(t.timestamp).getTime() <= 60000);

    // 2. Event-window filters
    const last50Swaps = historicalTrades.slice(-50);
    const last100Swaps = historicalTrades.slice(-100);

    // --- A. Velocity Calculations ---
    // raw velocity 30s: sum(amountSol of buys) / 30
    const buys30s = trades30s.filter(t => t.side === 'buy');
    const rawVelocity30s = buys30s.reduce((sum, t) => sum + t.amountSol, 0) / 30.0;

    // raw velocity 50 swaps: sum(amountSol) / time duration spanned
    let rawVelocity50swaps = 0.0;
    if (last50Swaps.length >= 2) {
      const durationS = (new Date(last50Swaps[last50Swaps.length - 1].timestamp).getTime() - new Date(last50Swaps[0].timestamp).getTime()) / 1000.0;
      const vol50 = last50Swaps.reduce((sum, t) => sum + t.amountSol, 0);
      rawVelocity50swaps = durationS > 0.1 ? vol50 / durationS : vol50 / 0.1;
    }

    // --- B. Acceleration Calculations ---
    // acceleration 30s: (velocity in [T-30, T] - velocity in [T-60, T-30]) / 30
    const tradesOlder30s = trades60s.filter(t => targetMs - new Date(t.timestamp).getTime() > 30000);
    const buysOlder30s = tradesOlder30s.filter(t => t.side === 'buy');
    const velOlder30s = buysOlder30s.reduce((sum, t) => sum + t.amountSol, 0) / 30.0;
    const rawAcceleration30s = (rawVelocity30s - velOlder30s) / 30.0;

    // sell acceleration 30s: (sells_velocity[T-30, T] - sells_velocity[T-60, T-30]) / 30
    const sells30s = trades30s.filter(t => t.side === 'sell');
    const sellsOlder30s = tradesOlder30s.filter(t => t.side === 'sell');
    const sellVel30s = sells30s.reduce((sum, t) => sum + t.amountSol, 0) / 30.0;
    const sellVelOlder30s = sellsOlder30s.reduce((sum, t) => sum + t.amountSol, 0) / 30.0;
    const sellAcceleration30s = (sellVel30s - sellVelOlder30s) / 30.0;

    // --- C. EWMA Calculations ---
    const computeEWMA = (series: number[], span: number): number => {
      const alpha = 2.0 / (span + 1.0);
      let ewma = series[0] || 0.0;
      for (let i = 1; i < series.length; i++) {
        ewma = alpha * series[i] + (1.0 - alpha) * ewma;
      }
      return ewma;
    };
    const tradeSolSizes = historicalTrades.map(t => t.amountSol);
    const ewma_10 = computeEWMA(tradeSolSizes, 10);
    const ewma_30 = computeEWMA(tradeSolSizes, 30);
    const ewma_60 = computeEWMA(tradeSolSizes, 60);
    const ewma_120 = computeEWMA(tradeSolSizes, 120);

    // --- D. Shannon Entropy & HHI Calculations ---
    const buyerVolumeMap = new Map<string, number>();
    for (const t of historicalTrades) {
      if (t.side === 'buy') {
        buyerVolumeMap.set(t.wallet, (buyerVolumeMap.get(t.wallet) || 0) + t.amountSol);
      }
    }
    const volumes = Array.from(buyerVolumeMap.values());
    const totalVolume = volumes.reduce((sum, v) => sum + v, 0);

    let shannon_entropy = 0.0;
    let hhi_holdings = 0.0;
    if (totalVolume > 0 && volumes.length > 0) {
      for (const vol of volumes) {
        const p = vol / totalVolume;
        shannon_entropy -= p * Math.log2(p);
        hhi_holdings += p * p;
      }
      // Normalize entropy against maximum possible entropy log2(N)
      if (volumes.length > 1) {
        shannon_entropy = shannon_entropy / Math.log2(volumes.length);
      } else {
        shannon_entropy = 1.0;
      }
    }

    // --- E. Order Flow Imbalance (OFI) ---
    // OFI 30s: (buy_vol - sell_vol) / (buy_vol + sell_vol)
    const buyVol30s = buys30s.reduce((sum, t) => sum + t.amountSol, 0);
    const sellVol30s = sells30s.reduce((sum, t) => sum + t.amountSol, 0);
    const ofi30s = (buyVol30s + sellVol30s) > 0 ? (buyVol30s - sellVol30s) / (buyVol30s + sellVol30s) : 0.0;

    // OFI 100 swaps: (buy_vol - sell_vol) / (buy_vol + sell_vol)
    const buys100 = last100Swaps.filter(t => t.side === 'buy');
    const sells100 = last100Swaps.filter(t => t.side === 'sell');
    const buyVol100 = buys100.reduce((sum, t) => sum + t.amountSol, 0);
    const sellVol100 = sells100.reduce((sum, t) => sum + t.amountSol, 0);
    const ofi100 = (buyVol100 + sellVol100) > 0 ? (buyVol100 - sellVol100) / (buyVol100 + sellVol100) : 0.0;

    // --- F. Early Holder Quality (Bayesian Scoring) ---
    const uniqueBuyers = Array.from(buyerVolumeMap.keys());
    let avg_holder_bayesian_score = 0.0;
    let median_holder_survival_days = 0.0;
    let smart_money_ratio = 0.0;

    if (uniqueBuyers.length > 0) {
      try {
        const profiles = await WalletProfile.find({ wallet: { $in: uniqueBuyers } }).lean();
        const profileMap = new Map<string, any>();
        for (const p of profiles) {
          profileMap.set(p.wallet, p);
        }

        const scores: number[] = [];
        const survivals: number[] = [];
        let smartCount = 0;

        const C = 5.0; // Bayesian confidence constant
        const m = 10.0; // Baseline ROI score

        for (const wallet of uniqueBuyers) {
          const profile = profileMap.get(wallet);
          const N = profile?.tokensBought || 0;
          const avgROI = profile?.avgROI24h || 0.0;

          // Bayesian Score calculation
          const score = (C * m + N * avgROI) / (C + N);
          scores.push(score);

          if (score > 20.0) {
            smartCount++;
          }

          if (profile?.firstSeenAt && profile?.lastSeenAt) {
            const survivalMs = new Date(profile.lastSeenAt).getTime() - new Date(profile.firstSeenAt).getTime();
            survivals.push(survivalMs / (1000 * 60 * 60 * 24));
          } else {
            survivals.push(0.0);
          }
        }

        avg_holder_bayesian_score = scores.reduce((sum, s) => sum + s, 0) / scores.length;
        smart_money_ratio = smartCount / uniqueBuyers.length;

        // Median survival days calculation
        survivals.sort((a, b) => a - b);
        const mid = Math.floor(survivals.length / 2);
        median_holder_survival_days = survivals.length % 2 !== 0 ? survivals[mid] : (survivals[mid - 1] + survivals[mid]) / 2.0;

      } catch (err: any) {
        logger.error(`[MOMENTUM_V2_ENGINE] Failed to compute holder quality scores: ${err.message}`);
      }
    }

    // --- G. Map to Percentiles ---
    const velocity_30s_pct = this.getPercentile('velocity_30s', rawVelocity30s);
    const velocity_50swaps_pct = this.getPercentile('velocity_50swaps', rawVelocity50swaps);
    const acceleration_30s_pct = this.getPercentile('acceleration_30s', rawAcceleration30s);
    const ofi_30s_pct = this.getPercentile('ofi_30s', ofi30s);
    const ofi_100swaps_pct = this.getPercentile('ofi_100swaps', ofi100);

    return {
      velocity_30s_pct,
      velocity_50swaps_pct,
      acceleration_30s_pct,
      sell_acceleration_30s: sellAcceleration30s,
      ewma_10,
      ewma_30,
      ewma_60,
      ewma_120,
      shannon_entropy,
      hhi_holdings,
      ofi_30s_pct,
      ofi_100swaps_pct,
      avg_holder_bayesian_score,
      median_holder_survival_days,
      smart_money_ratio
    };
  }
}
