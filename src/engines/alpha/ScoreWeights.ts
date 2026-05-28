import SystemConfigModel, { getSystemConfig } from '../../models/SystemConfig';
import { config } from '../../shared/config';
import { logger } from '../../shared/logger';

export interface ScoreWeights {
  walletQuality: number;
  buyVelocity: number;
  liquidityGrowth: number;
  holderDistribution: number;
  momentum: number;
  narrative: number;
  marketConditions: number;
}

export class ScoreWeightsManager {
  /**
   * Load the active weights from MongoDB SystemConfig, fallback to environment defaults.
   */
  public static async getWeights(): Promise<ScoreWeights> {
    try {
      const sysConfig = await getSystemConfig();
      if (sysConfig && sysConfig.weights) {
        return {
          walletQuality: sysConfig.weights.walletQuality ?? config.defaultWeights.walletQuality,
          buyVelocity: sysConfig.weights.buyVelocity ?? config.defaultWeights.buyVelocity,
          liquidityGrowth: sysConfig.weights.liquidityGrowth ?? config.defaultWeights.liquidityGrowth,
          holderDistribution: sysConfig.weights.holderDistribution ?? config.defaultWeights.holderDistribution,
          momentum: sysConfig.weights.momentum ?? config.defaultWeights.momentum,
          narrative: sysConfig.weights.narrative ?? config.defaultWeights.narrative,
          marketConditions: sysConfig.weights.marketConditions ?? config.defaultWeights.marketConditions,
        };
      }
    } catch (error: any) {
      logger.error('[SCORE_WEIGHTS_MANAGER] Error loading weights from DB, using defaults:', error.message);
    }

    return config.defaultWeights;
  }
}
