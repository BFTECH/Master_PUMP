import { ITrade } from '../../models/Trade';
import { IToken } from '../../models/Token';
import { OrderFlowImbalanceAnalyzer } from './OrderFlowImbalanceAnalyzer';
import { logger } from '../../shared/logger';

export interface TimeSeriesFeatures {
  ofi_15s_slope: number;
  ofi_15s_volatility: number;
  ofi_15s_persistence: number;
  ofi_60s_slope: number;
  ofi_60s_volatility: number;
  ofi_60s_persistence: number;
  mc_slope: number;
  mc_curvature: number;
  liq_slope: number;
  entropy_slope: number;
  smart_money_ratio_final: number;
  velocity_final: number;
  // Snapshots raw values for export/train
  snapshots: any[];
}

export class TimeSeriesFeatureExtractor {
  /**
   * Extracts chronological time series features for a token at exactly t = 75s from creation.
   * Computes derivatives (slope, curvature, volatility, persistence) across 6 snapshots.
   */
  public static async extractFeatures(
    token: IToken,
    trades: any[],
    solPriceUsd: number,
    smartWalletsSet: Set<string>
  ): Promise<TimeSeriesFeatures> {
    const launchTime = trades[0]?.timestamp || token.firstSeenAt;
    const launchTimeMs = launchTime.getTime();

    // 6 snapshots from 0 to 75s every 15s
    const steps = 6;
    const stepIntervalMs = 15 * 1000;
    
    const snapshotData: any[] = [];

    // Temporary variables to track balances dynamically across steps
    const balances: Record<string, number> = {};
    let totalCirculatingToken = 0;
    let virtualSol = 30; // pump.fun starting virtual SOL

    let tradeIdx = 0;

    for (let step = 0; step < steps; step++) {
      const stepTimeMs = launchTimeMs + step * stepIntervalMs;
      const stepTime = new Date(stepTimeMs);

      // Process trades up to stepTime
      while (tradeIdx < trades.length && trades[tradeIdx].timestamp.getTime() <= stepTimeMs) {
        const t = trades[tradeIdx];
        const wallet = t.wallet;
        
        // Update balances
        const amountToken = t.amountToken || 0;
        if (t.side === 'buy') {
          balances[wallet] = (balances[wallet] || 0) + amountToken;
          totalCirculatingToken += amountToken;
          virtualSol += t.amountSol || 0;
        } else {
          balances[wallet] = (balances[wallet] || 0) - amountToken;
          if (balances[wallet] < 0) balances[wallet] = 0;
          virtualSol -= t.amountSol || 0;
        }

        tradeIdx++;
      }

      // Safe virtual SOL floor
      virtualSol = Math.max(30, virtualSol);

      // Filter trades up to this step for OFI calculations
      const tradesUpToStep = trades.slice(0, tradeIdx);

      // 1. OFI Calculations
      const ofi15s = OrderFlowImbalanceAnalyzer.calculateDecayedOfi(tradesUpToStep, stepTime, 15);
      const ofi60s = OrderFlowImbalanceAnalyzer.calculateDecayedOfi(tradesUpToStep, stepTime, 60);

      // 2. Price and Market Cap
      const lastTrade = tradesUpToStep[tradesUpToStep.length - 1];
      let priceSol = 0;
      if (lastTrade && lastTrade.amountToken > 0) {
        priceSol = lastTrade.amountSol / lastTrade.amountToken;
      }
      const mcUsd = priceSol * (token.totalSupply || 1000000000) * solPriceUsd;

      // 3. Liquidity
      const liqUsd = virtualSol * solPriceUsd;

      // 4. Shannon Entropy
      let entropy = 0;
      let activeHoldersCount = 0;
      for (const bal of Object.values(balances)) {
        if (bal > 0.01) {
          activeHoldersCount++;
          const p = bal / (totalCirculatingToken || 1);
          entropy -= p * Math.log(p);
        }
      }

      // 5. Smart Money Ratio
      let smartMoneyBuyers = 0;
      const uniqueBuyers = Object.keys(balances);
      for (const w of uniqueBuyers) {
        if (smartWalletsSet.has(w)) {
          smartMoneyBuyers++;
        }
      }
      const smartMoneyRatio = uniqueBuyers.length > 0 ? smartMoneyBuyers / uniqueBuyers.length : 0;

      // 6. Velocity (buys in last 30s)
      const windowStart30s = stepTimeMs - 30000;
      const buys30s = tradesUpToStep.filter(
        t => t.side === 'buy' && t.timestamp.getTime() >= windowStart30s && t.timestamp.getTime() <= stepTimeMs
      ).length;

      snapshotData.push({
        step,
        timestamp: stepTime,
        ofi15s,
        ofi60s,
        mcUsd,
        liqUsd,
        entropy,
        smartMoneyRatio,
        velocity: buys30s
      });
    }

    // Extract arrays for statistical derivatives
    const ofi15sArr = snapshotData.map(s => s.ofi15s);
    const ofi60sArr = snapshotData.map(s => s.ofi60s);
    const mcArr = snapshotData.map(s => s.mcUsd);
    const liqArr = snapshotData.map(s => s.liqUsd);
    const entropyArr = snapshotData.map(s => s.entropy);

    // Compute Derivatives
    const ofi_15s_slope = this.calculateSlope(ofi15sArr);
    const ofi_15s_volatility = this.calculateVolatility(ofi15sArr);
    const ofi_15s_persistence = this.calculatePersistence(ofi15sArr);

    const ofi_60s_slope = this.calculateSlope(ofi60sArr);
    const ofi_60s_volatility = this.calculateVolatility(ofi60sArr);
    const ofi_60s_persistence = this.calculatePersistence(ofi60sArr);

    const mc_slope = this.calculateSlope(mcArr);
    const mc_curvature = this.calculateCurvature(mcArr);

    const liq_slope = this.calculateSlope(liqArr);
    const entropy_slope = this.calculateSlope(entropyArr);

    const finalSnap = snapshotData[steps - 1];

    return {
      ofi_15s_slope,
      ofi_15s_volatility,
      ofi_15s_persistence,
      ofi_60s_slope,
      ofi_60s_volatility,
      ofi_60s_persistence,
      mc_slope,
      mc_curvature,
      liq_slope,
      entropy_slope,
      smart_money_ratio_final: finalSnap.smartMoneyRatio,
      velocity_final: finalSnap.velocity,
      snapshots: snapshotData
    };
  }

  private static calculateSlope(y: number[]): number {
    const n = y.length;
    if (n < 2) return 0;
    let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
    for (let i = 0; i < n; i++) {
      const x = i;
      sumX += x;
      sumY += y[i];
      sumXY += x * y[i];
      sumXX += x * x;
    }
    const denom = n * sumXX - sumX * sumX;
    return denom === 0 ? 0 : (n * sumXY - sumX * sumY) / denom;
  }

  private static calculateVolatility(y: number[]): number {
    const n = y.length;
    if (n < 2) return 0;
    const mean = y.reduce((a, b) => a + b, 0) / n;
    const variance = y.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / (n - 1);
    return Math.sqrt(variance);
  }

  private static calculatePersistence(y: number[]): number {
    const n = y.length;
    if (n < 3) return 0;
    const mean = y.reduce((a, b) => a + b, 0) / n;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n - 1; i++) {
      num += (y[i] - mean) * (y[i + 1] - mean);
    }
    for (let i = 0; i < n; i++) {
      den += Math.pow(y[i] - mean, 2);
    }
    return den === 0 ? 0 : num / den;
  }

  private static calculateCurvature(y: number[]): number {
    const n = y.length;
    if (n < 3) return 0;
    let curvatureSum = 0;
    for (let i = 2; i < n; i++) {
      curvatureSum += (y[i] - 2 * y[i - 1] + y[i - 2]);
    }
    return curvatureSum / (n - 2);
  }
}
