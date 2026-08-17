import mongoose, { Schema, Document } from 'mongoose';
import { config } from '../shared/config';

export interface ISystemConfig extends Document {
  key: string;
  alertsEnabled: boolean;
  alertChannelId: string;
  weights: {
    walletQuality: number;
    buyVelocity: number;
    liquidityGrowth: number;
    holderDistribution: number;
    momentum: number;
    narrative: number;
    marketConditions: number;
  };
  maxRugProbForAlert: number;
  rugScoreKillThreshold: number;
  riskGamma: number;
  rugScoreHardKill: number;
  trackedWallets: string[];
  watchlistTokens: string[];
  radarChannelId?: string;
  // ── V3: Differentiated structural decay half-lives ─────────────────────────
  /** Wallet quality signal half-life in ms (default: 60 min) */
  walletQualityHalfLifeMs: number;
  /** Liquidity growth signal half-life in ms (default: 15 min) */
  liquidityHalfLifeMs: number;
  /** Holder distribution signal half-life in ms (default: 240 min) */
  holderDistHalfLifeMs: number;
  // ── V3: Sigmoid risk calibration parameters ────────────────────────────────
  /** Sigmoid steepness — higher = sharper transition around x0 (default: 8) */
  riskSigmoidSensitivity: number;
  /** Sigmoid inflection point in [0,1] risk space (default: 0.45) */
  riskSigmoidCenter: number;
  // ── V3.5: Entropy Boost parameters ─────────────────────────────────────────
  /** Weight of entropy layer in final score (default: 0.15) */
  entropyBoostLambda: number;
  /** Minimum surprise threshold in standard deviation units (default: 1.0) */
  entropyMinSurprise: number;
  /** Rolling window size for Welford stats (default: 500) */
  entropyWindowSize: number;
  // ── FOMO scraper work-set (bot-configurable) ─────────────────────────────
  /** 50|80|100 → crawl only the 24h leaderboard top-N (hourly refresh); null → legacy full-list crawl */
  fomoWorkSetLimit?: number | null;
}

const SystemConfigSchema = new Schema<ISystemConfig>({
  key: { type: String, default: 'pulse_config', unique: true, index: true },
  alertsEnabled: { type: Boolean, default: true },
  alertChannelId: { type: String, default: '' },
  weights: {
    walletQuality: { type: Number, default: config.defaultWeights.walletQuality },
    buyVelocity: { type: Number, default: config.defaultWeights.buyVelocity },
    liquidityGrowth: { type: Number, default: config.defaultWeights.liquidityGrowth },
    holderDistribution: { type: Number, default: config.defaultWeights.holderDistribution },
    momentum: { type: Number, default: config.defaultWeights.momentum },
    narrative: { type: Number, default: config.defaultWeights.narrative },
    marketConditions: { type: Number, default: config.defaultWeights.marketConditions },
  },
  maxRugProbForAlert: { type: Number, default: config.defaultAlertSettings.maxRugProbForAlert },
  rugScoreKillThreshold: { type: Number, default: config.defaultAlertSettings.rugScoreKillThreshold },
  riskGamma: { type: Number, default: config.defaultAlertSettings.riskGamma ?? 2.0 },
  rugScoreHardKill: { type: Number, default: config.defaultAlertSettings.rugScoreHardKill ?? 90 },
  trackedWallets: { type: [String], default: [] },
  watchlistTokens: { type: [String], default: [] },
  radarChannelId: { type: String, default: '' },
  // V3: Differentiated decay half-lives
  walletQualityHalfLifeMs: { type: Number, default: config.defaultAlertSettings.walletQualityHalfLifeMs ?? 3600000 },
  liquidityHalfLifeMs: { type: Number, default: config.defaultAlertSettings.liquidityHalfLifeMs ?? 900000 },
  holderDistHalfLifeMs: { type: Number, default: config.defaultAlertSettings.holderDistHalfLifeMs ?? 14400000 },
  // V3: Sigmoid risk calibration
  riskSigmoidSensitivity: { type: Number, default: config.defaultAlertSettings.riskSigmoidSensitivity ?? 8 },
  riskSigmoidCenter: { type: Number, default: config.defaultAlertSettings.riskSigmoidCenter ?? 0.45 },
  // V3.5: Entropy Boost
  entropyBoostLambda: { type: Number, default: config.defaultAlertSettings.entropyBoostLambda ?? 0.15 },
  entropyMinSurprise: { type: Number, default: config.defaultAlertSettings.entropyMinSurprise ?? 1.0 },
  entropyWindowSize: { type: Number, default: config.defaultAlertSettings.entropyWindowSize ?? 500 },
  // FOMO scraper work-set: 50|80|100 (leaderboard top-N) or null (off → legacy).
  fomoWorkSetLimit: { type: Number, default: null },
});

const SystemConfigModel = mongoose.model<ISystemConfig>('SystemConfig', SystemConfigSchema);

export default SystemConfigModel;

/**
 * Gets or creates the singleton configuration.
 */
export async function getSystemConfig(): Promise<ISystemConfig> {
  let doc = await SystemConfigModel.findOne({ key: 'pulse_config' });
  if (!doc) {
    doc = await SystemConfigModel.create({
      key: 'pulse_config',
      alertChannelId: config.pulseAlertChatId,
      radarChannelId: config.pulseAlertChatId
    });
  }
  return doc;
}
