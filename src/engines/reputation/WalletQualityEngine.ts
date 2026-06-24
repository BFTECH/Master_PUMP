import WalletProfile, { IWalletProfile } from '../../models/WalletProfile';
import { logger } from '../../shared/logger';

export interface ClusterQuality {
  clusterQualityScore: number;
  clusterToxicityScore: number;
  medianWalletROI: number;
  medianWalletWR: number;
  smartMoneyDensity: number;
}

export class WalletQualityEngine {
  /**
   * Helper to calculate the weighted median of a numeric array.
   */
  private static calculateWeightedMedian(items: { value: number; weight: number }[]): number {
    if (items.length === 0) return 0;
    
    // Sort ascending by value
    items.sort((a, b) => a.value - b.value);
    
    const totalWeight = items.reduce((sum, item) => sum + item.weight, 0);
    if (totalWeight <= 0) {
      // If all weights are 0, fall back to standard unweighted median
      const mid = Math.floor(items.length / 2);
      return items.length % 2 !== 0 ? items[mid].value : (items[mid - 1].value + items[mid].value) / 2;
    }
    
    let runningWeight = 0;
    const halfWeight = totalWeight / 2;
    
    for (const item of items) {
      runningWeight += item.weight;
      if (runningWeight >= halfWeight) {
        return item.value;
      }
    }
    
    return items[items.length - 1].value;
  }

  /**
   * Evaluates the reputation metrics of a cluster of wallets.
   */
  public static async evaluateCluster(wallets: string[]): Promise<ClusterQuality> {
    if (!wallets || wallets.length === 0) {
      return {
        clusterQualityScore: 0.20,
        clusterToxicityScore: 0.35,
        medianWalletROI: -20,
        medianWalletWR: 0.10,
        smartMoneyDensity: 0
      };
    }

    try {
      // 1. Fetch existing profiles
      const dbProfiles = await WalletProfile.find({ wallet: { $in: wallets } }).lean();
      const profileMap = new Map<string, any>();
      for (const p of dbProfiles) {
        profileMap.set(p.wallet, p);
      }

      // 2. Build full list including defaults for unprofiled wallets
      const evaluatedProfiles: {
        successRate: number;
        winRate20pct: number;
        rugRate: number;
        roi24h: number;
        weight: number;
        isSmart: boolean;
      }[] = [];

      let smartCount = 0;

      for (const w of wallets) {
        const p = profileMap.get(w);
        if (p) {
          const allTimeSR = p.tokensBought > 0 ? (p.graduatedTokensBought / p.tokensBought) : 0.20;
          const recent90dSR = p.recent90dSuccessRate !== undefined ? p.recent90dSuccessRate : 0.20;
          
          // successRate = 0.4 * allTime + 0.6 * recent90d
          const successRate = 0.4 * allTimeSR + 0.6 * recent90dSR;
          
          const rugRate = p.tokensBought > 0 ? (p.rugTokensBought / p.tokensBought) : 0.35;
          const weight = p.qualityConfidence !== undefined ? p.qualityConfidence : 0;
          
          const isSmart = p.winRate20pct >= 0.20 && p.tokensBought >= 5;
          if (isSmart) smartCount++;

          evaluatedProfiles.push({
            successRate,
            winRate20pct: p.winRate20pct || 0,
            rugRate,
            roi24h: p.medianROI24h || -20,
            weight,
            isSmart
          });
        } else {
          // Unprofiled wallet default metrics
          evaluatedProfiles.push({
            successRate: 0.20,
            winRate20pct: 0.10,
            rugRate: 0.35,
            roi24h: -20,
            weight: 0.1, // Small baseline weight for new wallets
            isSmart: false
          });
        }
      }

      // 3. Compute weighted medians
      const successRateItems = evaluatedProfiles.map(p => ({ value: p.successRate, weight: p.weight }));
      const winRateItems = evaluatedProfiles.map(p => ({ value: p.winRate20pct, weight: p.weight }));
      const rugRateItems = evaluatedProfiles.map(p => ({ value: p.rugRate, weight: p.weight }));
      const roiItems = evaluatedProfiles.map(p => ({ value: p.roi24h, weight: p.weight }));

      const medianSuccessRate = this.calculateWeightedMedian(successRateItems);
      const medianWinRate = this.calculateWeightedMedian(winRateItems);
      const clusterToxicityScore = this.calculateWeightedMedian(rugRateItems);
      const medianWalletROI = this.calculateWeightedMedian(roiItems);
      const medianWalletWR = medianWinRate;

      // clusterQualityScore = 0.7 * medianSuccessRate + 0.3 * medianWinRate
      const clusterQualityScore = 0.7 * medianSuccessRate + 0.3 * medianWinRate;
      const smartMoneyDensity = smartCount / wallets.length;

      return {
        clusterQualityScore: Math.min(1.0, Math.max(0, clusterQualityScore)),
        clusterToxicityScore: Math.min(1.0, Math.max(0, clusterToxicityScore)),
        medianWalletROI,
        medianWalletWR,
        smartMoneyDensity
      };
    } catch (err: any) {
      logger.error(`[WalletQualityEngine] Error evaluating wallet cluster: ${err.message}`);
      return {
        clusterQualityScore: 0.20,
        clusterToxicityScore: 0.35,
        medianWalletROI: -20,
        medianWalletWR: 0.10,
        smartMoneyDensity: 0
      };
    }
  }
}
