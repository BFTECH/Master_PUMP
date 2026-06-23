import Token from '../../models/Token';
import Trade from '../../models/Trade';
import SmartWallet from '../../models/SmartWallet';
import Alert from '../../models/Alert';
import { logger } from '../../shared/logger';
import { getSystemConfig } from '../../models/SystemConfig';
import { alertsQueue } from '../../queue/queues';
import { RugDetectors } from '../risk/RugDetectors';
import { PollingScheduler } from '../pollingScheduler/PollingScheduler';
import { MetricsCollector } from '../../shared/metrics';
import { MarketRegimeManager } from './MarketRegimeManager';
import { MomentumDetector } from './MomentumDetector';
import { RiskShaper } from './RiskShaper';
import { SignalThrottler } from './SignalThrottler';
import { HealthMonitor } from '../../shared/HealthMonitor';

// ─────────────────────────────────────────────────────────────────────────────
// Dynamic HIGH_CONVICTION threshold per market regime
// Calibrated against real finalScore distribution:
//   finalScore = alphaScore * (1 - riskScore * 0.5)
//   achievable range in production ≈ 0.15–0.50
// Previous values (0.60–0.80) were theoretically correct but unreachable
// in practice due to the soft-penalty risk model compressing scores.
// ─────────────────────────────────────────────────────────────────────────────
const HC_THRESHOLD_BY_REGIME: Record<string, number> = {
  BULL:              0.38, // was 0.60
  NORMAL:            0.40, // was 0.65
  CHOP:              0.42, // was 0.70
  MANIPULATION:      0.50, // was 0.80
  MANIPULATION_CHOP: 0.44, // was 0.75
};

// EARLY_ALPHA is more permissive — wider exploration net
const EA_THRESHOLD_BY_REGIME: Record<string, number> = {
  BULL:              0.28, // was 0.50
  NORMAL:            0.30, // was 0.55
  CHOP:              0.32, // was 0.60
  MANIPULATION:      0.40, // was 0.70
  MANIPULATION_CHOP: 0.34, // was 0.65
};

export class AlphaScoreEngine {
  /**
   * Calculate the final Alpha Score (0-100) for a token and trigger alerts.
   * Version 6.0: 3-Layer Architecture (MomentumDetector → RiskShaper → ConvictionEngine)
   *
   * Pipeline:
   *   Capa 0: Hard gating (recycled deployer / fake liquidity / bundled supply — unchanged)
   *   Capa 1: MomentumDetector  → momentumScore ∈ [0,1]
   *   Capa 2: RiskShaper        → riskScore     ∈ [0,1]
   *   Capa 3: ConvictionEngine  → finalScore    ∈ [0,1]
   *   Output: SignalThrottler enforces HC≤5/day, EA≤15/day
   */
  public async calculateScore(mint: string): Promise<number | null> {
    try {
      MetricsCollector.incrementAlphaEvaluated();
      const token = await Token.findOne({ mint });
      if (!token) {
        logger.warn(`[ALPHA_SCORE_ENGINE] Token not found for scoring: ${mint}`);
        return null;
      }

      if (!token.status || token.status === 'new') {
        token.status = 'candidate';
      }

      const sysConfig = await getSystemConfig();
      const rugScore  = token.riskScore || 0;

      // ───────────────────────────────────────────────────────────────────────
      // CAPA 0 — Hard Gating (unchanged; binary blocks for known-bad signals)
      // ───────────────────────────────────────────────────────────────────────
      const bd = token.riskBreakdown;
      if (bd) {
        let blockReason: 'RECYCLED_DEPLOYER' | 'FAKE_LIQUIDITY' | 'BUNDLED_SUPPLY' | undefined;
        if (bd.recycledDeployer && bd.recycledDeployer >= 1.0) {
          blockReason = 'RECYCLED_DEPLOYER';
        } else if (bd.fakeLiquidity && bd.fakeLiquidity >= 1.0) {
          blockReason = 'FAKE_LIQUIDITY';
        } else if (bd.bundledSupply && bd.bundledSupply >= 1.0) {
          blockReason = 'BUNDLED_SUPPLY';
        }

        if (blockReason) {
          logger.info(`[ALPHA_SCORE_ENGINE] Token ${token.symbol} blocked by Hard Gating Capa 0: ${blockReason}`);
          MetricsCollector.incrementGatingBlocked();
          token.alphaScore = 0;
          token.blockReason = blockReason;
          token.blockSeverity = 1.0;
          token.blockSnapshot = {
            riskBreakdown: bd,
            buyVelocity: token.buyVelocity,
            momentum: token.momentum,
            marketcap: token.marketcap,
            liquidity: token.liquidity,
            holders: token.holders,
            timestamp: new Date()
          };
          token.riskVelocity = 0;
          token.alphaVelocity = 0;
          await token.save();
          PollingScheduler.cancelReanalysis(mint);
          return 0;
        }
      }

      // Hard kill switch: rug probability too high
      const hardKillThreshold = sysConfig.rugScoreHardKill ?? 90;
      if (rugScore > hardKillThreshold) {
        logger.info(`[ALPHA_SCORE_ENGINE] Rug probability (${rugScore}%) exceeds hard kill threshold. Score set to 0.`);
        MetricsCollector.incrementHardKillBlocked();
        token.alphaScore = 0;
        token.riskVelocity = 0;
        token.alphaVelocity = 0;
        await token.save();
        PollingScheduler.cancelReanalysis(mint);
        return 0;
      }

      // ───────────────────────────────────────────────────────────────────────
      // Pre-compute shared data (trades + smart money) — used by all 3 capas
      // ───────────────────────────────────────────────────────────────────────
      const trades = await Trade.find({ mint }).sort({ timestamp: 1 });
      const nowTime = Date.now();

      // Unique buyers for smart money lookup
      const uniqueBuyerWallets = await Trade.distinct('wallet', { mint, side: 'buy' });
      let smartMoneyCount = 0;
      let walletQuality: number | null = null;
      // Smart money lookup is done from 'promising' onwards (not only 'high_conviction_candidate')
      // to break the circular dependency: socialFlow boosted by smart money was the signal needed
      // to reach high_conviction_candidate, but it was only computed after reaching that status.
      if (
        ['promising', 'high_conviction_candidate'].includes(token.status || '') &&
        uniqueBuyerWallets.length > 0
      ) {
        const smartWallets = await SmartWallet.find({ wallet: { $in: uniqueBuyerWallets } });
        smartMoneyCount = smartWallets.length;
        if (smartWallets.length > 0) {
          const sumScores = smartWallets.reduce((sum, w) => sum + (w.entryScore || 50), 0);
          walletQuality = (sumScores / smartWallets.length) / 100;
        }
      }

      // Compute instantReversalCount (shared between Capa 2 + state machine)
      let instantReversalCount = 0;
      const walletTxTimes: Record<string, { firstBuy?: Date; firstSell?: Date }> = {};
      for (const t of trades) {
        if (!walletTxTimes[t.wallet]) walletTxTimes[t.wallet] = {};
        if (t.side === 'buy' && !walletTxTimes[t.wallet].firstBuy) {
          walletTxTimes[t.wallet].firstBuy = t.timestamp;
        } else if (t.side === 'sell' && !walletTxTimes[t.wallet].firstSell) {
          walletTxTimes[t.wallet].firstSell = t.timestamp;
        }
      }
      for (const w of Object.keys(walletTxTimes)) {
        const times = walletTxTimes[w];
        if (times.firstBuy && times.firstSell) {
          const diff = times.firstSell.getTime() - times.firstBuy.getTime();
          if (diff >= 0 && diff < 120 * 1000) instantReversalCount++;
        }
      }

      // ───────────────────────────────────────────────────────────────────────
      // CAPA 1 — MOMENTUM DETECTION (pure market energy, no quality filters)
      // ───────────────────────────────────────────────────────────────────────
      const capa1 = await MomentumDetector.calculate(token, trades);
      const momentumScore = capa1.momentumScore; // ∈ [0,1]

      // ───────────────────────────────────────────────────────────────────────
      // CAPA 2 — RISK SHAPING (soft penalty model, no blocks, no early returns)
      // ───────────────────────────────────────────────────────────────────────
      const capa2 = await RiskShaper.calculate(token, trades, instantReversalCount);
      const riskScore = capa2.riskScore; // ∈ [0,1]

      // ── GLOBAL HARD CONSTRAINT: riskScore > 0.6 → never HIGH_CONVICTION ───
      // (still continues pipeline to allow early_alpha and score persistence)
      const absolutelyBlockHC = riskScore > 0.60;

      // ───────────────────────────────────────────────────────────────────────
      // CAPA 3 — CONVICTION ENGINE (combines momentum + risk + temporal coherence)
      // ───────────────────────────────────────────────────────────────────────

      // Regime parameters (used for technicalConfirmation + threshold selection)
      const regimeParams = await MarketRegimeManager.getActiveParameters();

      // 3a. Technical Confirmation (regime coherence + sustainability signal)
      // Uses retained metrics from previous cycle for velocity awareness
      const prevM = token.momentumScore !== undefined ? token.momentumScore : 0.0;
      const prevS = token.sustainabilityScore !== undefined ? token.sustainabilityScore : 1.0;
      const prevE = token.exitPressure !== undefined ? token.exitPressure : 0.0;

      // Recent volume data for buy/sell pressure
      const recentWindowMs = 5 * 60 * 1000;
      const recentTrades5m = trades.filter(t => nowTime - t.timestamp.getTime() <= recentWindowMs);
      let buyVolSol = 0, sellVolSol = 0;
      for (const t of recentTrades5m) {
        if (t.side === 'buy') buyVolSol += t.amountSol;
        else sellVolSol += t.amountSol;
      }
      const totalVol5m = buyVolSol + sellVolSol;
      const buyPressure = totalVol5m > 0 ? buyVolSol / totalVol5m : 0.5;

      // Momentum acceleration (2nd order — delta of delta)
      let Vacc = 0, Hgrowth = 0;
      if (token.metrics && token.metrics.length >= 2) {
        const curr = token.metrics[token.metrics.length - 1];
        const prev = token.metrics[token.metrics.length - 2];
        Vacc    = Math.max(0, Math.min(1.0, (curr.volume - prev.volume) / (prev.volume + 0.1)));
        Hgrowth = Math.max(0, Math.min(1.0, (curr.holders - prev.holders) / (prev.holders + 1)));
      }

      // M_raw: combined momentum (acceleration + holder growth + buy flow + price)
      const Bnetflow = Math.max(0, Math.min(1.0, buyPressure));
      const Pacc     = Math.max(0, Math.min(1.0, Math.tanh(0.3 * (token.momentum || 0))));
      const M_raw    = Math.max(0, Math.min(1.0, 0.30 * Vacc + 0.25 * Hgrowth + 0.25 * Bnetflow + 0.20 * Pacc));

      // Holder Retention Curve
      const prevHolders  = (token.metrics && token.metrics.length >= 2)
        ? (token.metrics[token.metrics.length - 2].holders || 1)
        : 1;
      const HRC          = token.holders / prevHolders;
      const HRC_norm     = Math.max(0, Math.min(1.0, 1.0 / (1.0 + Math.exp(-(HRC - 0.97) * 25.0))));

      // Volume Exhaustion Index
      const VEI_raw = Math.max(0, Math.min(1.0, (buyVolSol - sellVolSol) / (totalVol5m + 1.0)));
      let HHI = 0;
      if (recentTrades5m.length > 0) {
        const walletVols = new Map<string, number>();
        let totalVolInCycle = 0;
        for (const t of recentTrades5m) {
          walletVols.set(t.wallet, (walletVols.get(t.wallet) || 0) + t.amountSol);
          totalVolInCycle += t.amountSol;
        }
        if (totalVolInCycle > 0) {
          for (const vol of walletVols.values()) {
            const share = vol / totalVolInCycle;
            HHI += share * share;
          }
        }
      }
      const WalletDiversity = Math.max(0, Math.min(1.0, 1.0 - HHI));
      const VEI = VEI_raw * WalletDiversity;

      // Sustainability Score
      const deltaM = M_raw - prevM;
      const D_norm = Math.max(0, -deltaM / (prevM + 0.01));
      const S_raw  = Math.max(0, Math.min(1.0, 0.35 * HRC_norm + 0.35 * VEI + 0.30 * (1.0 - D_norm)));

      // Exit Pressure
      let prevVolume = totalVol5m;
      if (token.metrics && token.metrics.length >= 2) {
        prevVolume = token.metrics[token.metrics.length - 2].volume || 0;
      }
      const LS    = prevVolume > 0 ? Math.min(1.0, Math.abs(totalVol5m - prevVolume) / prevVolume) : 0;
      const E_raw = Math.max(0, Math.min(1.0, 1.0 - S_raw + LS));

      // Apply regime multiplier
      const mrlDamp = Math.max(0.85, Math.min(1.0, regimeParams.regimeMultiplier));
      const M = Math.max(0, Math.min(1.0, prevM + (M_raw - prevM) * mrlDamp));
      const S = Math.max(0, Math.min(1.0, prevS + (S_raw - prevS) * mrlDamp));
      const E = Math.max(0, Math.min(1.0, prevE + (E_raw - prevE) * mrlDamp));

      // 3b. Social Flow component (smart money signal + wallet entropy from regime)
      const smartMoneySignal = smartMoneyCount > 0
        ? Math.min(1.0, smartMoneyCount / 5) * (walletQuality || 0.5)
        : 0;
      // walletEntropy from MarketRegimeManager infoScore (0→1)
      const walletEntropy = Math.max(0.01, regimeParams.infoScoreInferred ?? 1.0);
      const socialFlow = Math.max(0, Math.min(1.0, 0.5 * smartMoneySignal + 0.5 * S));

      // 3c. Technical Confirmation (regime-weighted coherence)
      const technicalConfirmation = Math.max(0, Math.min(1.0,
        0.6 * S + 0.4 * (1.0 - E)
      ));

      // ── Core formula (Capa 3 mandatory formula) ───────────────────────────
      // alphaScore = (momentumScore * 0.6) + (technicalConfirmation * 0.2) + (socialFlow / walletEntropy * 0.2)
      const socialFlowNorm = Math.min(1.0, socialFlow / walletEntropy);
      const alphaScore = Math.max(0, Math.min(1.0,
        momentumScore          * 0.60 +
        technicalConfirmation  * 0.20 +
        socialFlowNorm         * 0.20
      ));

      // ── Tier 2: Microstructure Analysis (Delta Overlay & Dynamic Lambda) ──
      let microstructureDelta = 0;
      let crossTokenOverlap = 0;
      try {
        const { MicrostructureAnalyzer } = require('./MicrostructureAnalyzer');
        const buyAmounts = trades.filter(t => t.side === 'buy').map(t => t.amountSol);

        const [microResult, tradeSizeEntropyVal, overlapVal, lookback2hStats] = await Promise.all([
          MicrostructureAnalyzer.calculateWalletMicrostructure(uniqueBuyerWallets),
          MicrostructureAnalyzer.calculateTradeSizeEntropy(buyAmounts),
          MicrostructureAnalyzer.calculateCrossTokenOverlap(uniqueBuyerWallets),
          Promise.resolve().then(async () => {
            const lookback2h = new Date(Date.now() - 2 * 60 * 60 * 1000);
            const [ruggedCount, totalRecent] = await Promise.all([
              Token.countDocuments({ createdAt: { $gte: lookback2h }, status: { $in: ['rugged', 'dead_early'] } }),
              Token.countDocuments({ createdAt: { $gte: lookback2h } })
            ]);
            return { ruggedCount, totalRecent };
          }).catch(() => ({ ruggedCount: 0, totalRecent: 0 }))
        ]);

        crossTokenOverlap = overlapVal;

        // Centrar y normalizar variables
        const z_age = microResult.ageScore - 0.5;
        const z_entropy = tradeSizeEntropyVal - 0.5;
        const z_activity = microResult.activityScore - 0.2;

        const netMicro = 3.0 * z_age + 2.0 * z_entropy - 2.5 * z_activity;

        // Lambda dinámico (Spam Index aware)
        const marketSpamIndex = lookback2hStats.totalRecent > 0
          ? Math.min(0.8, lookback2hStats.ruggedCount / lookback2hStats.totalRecent)
          : 0.2;
        const lambda0 = 0.12;
        const lambda_t = lambda0 * (1.0 - marketSpamIndex);

        const sigmoid = (v: number) => 1 / (1 + Math.exp(-v));
        microstructureDelta = (sigmoid(netMicro) - 0.5) * 2.0 * lambda_t;

        logger.info(
          `[ALPHA_SCORE_ENGINE] Tier 2 Microstructure for ${token.symbol} | ` +
          `Age=${microResult.ageScore.toFixed(2)} Ent=${tradeSizeEntropyVal.toFixed(2)} ` +
          `Act=${microResult.activityScore.toFixed(2)} Overlap=${crossTokenOverlap.toFixed(2)} | ` +
          `Spam=${marketSpamIndex.toFixed(2)} Lambda=${lambda_t.toFixed(3)} Delta=${microstructureDelta.toFixed(3)}`
        );
      } catch (err: any) {
        logger.error(`[ALPHA_SCORE_ENGINE] Microstructure calculation failed: ${err.message}`);
      }

      // ── Final score: alpha penalized by risk + microstructure delta ──────
      // finalScore = alphaScore * (1 - riskScore * 0.5) + delta
      let finalScore01 = alphaScore * (1.0 - riskScore * 0.5) + microstructureDelta;

      // Soft Overlap Penalty (Decaimiento exponencial multiplicativo en lugar de bloqueo rígido)
      const k_regime = (regimeParams.regime === 'CHOP' || regimeParams.regime === 'MANIPULATION_CHOP' || regimeParams.regime === 'MANIPULATION') ? 3.5 : 1.5;
      finalScore01 = finalScore01 * Math.exp(-k_regime * crossTokenOverlap);

      finalScore01 = Math.max(0, Math.min(1.0, finalScore01));

      // ── Uncertainty modeling: Confidence Interval ────────────────────────
      let sigma = 0.05; // Desviación típica por defecto para tokens nuevos
      if (token.metrics && token.metrics.length >= 3) {
        const thirtyMinAgo = Date.now() - 30 * 60 * 1000;
        const recentScores = token.metrics
          .filter(m => m.timestamp && new Date(m.timestamp).getTime() >= thirtyMinAgo)
          .map(m => (m.alphaScore || 0) / 100);

        if (recentScores.length >= 2) {
          const mean = recentScores.reduce((sum, v) => sum + v, 0) / recentScores.length;
          const variance = recentScores.reduce((sum, v) => sum + Math.pow(v - mean, 2), 0) / (recentScores.length - 1);
          sigma = Math.max(0.02, Math.sqrt(variance));
        }
      }
      const lowerBoundScore = Math.max(0, finalScore01 - 1.96 * sigma);

      // Convert to 0-100 for legacy compatibility
      const finalScore = Math.round(finalScore01 * 100);

      // ── Time To Peak ──────────────────────────────────────────────────────
      let peakAlreadyPassed = false;
      if (token.metrics && token.metrics.length >= 2) {
        const prevMetric = token.metrics[token.metrics.length - 2];
        if ((M - (prevMetric.momentumScore || 0)) < 0 && E > (prevMetric.exitPressure || 0)) {
          peakAlreadyPassed = true;
        }
      }
      const TTP = peakAlreadyPassed
        ? 1.0
        : 1.0 + 9.0 * (1.0 / (1.0 + Math.exp(-(3.0 * M + 2.0 * S - 4.0 * E))));

      // ── First-order velocity metrics ──────────────────────────────────────
      let dR_dt = 0;
      let dAlpha_dt = 0;
      if (token.metrics && token.metrics.length > 0) {
        const lastMetric = token.metrics[token.metrics.length - 1];
        const timeDiffSec = (Date.now() - lastMetric.timestamp.getTime()) / 1000;
        if (timeDiffSec > 0) {
          const prevR     = lastMetric.riskScore ?? 0;
          const prevAlpha = lastMetric.alphaScore ?? 0;
          dR_dt     = ((rugScore - prevR)      / (prevR + 1))     / timeDiffSec;
          dAlpha_dt = ((finalScore - prevAlpha) / (prevAlpha + 1)) / timeDiffSec;
        }
      }

      // ── Telemetry: alpha lift event ───────────────────────────────────────
      const prevAlphaScore = token.alphaScore || 0;
      if (prevAlphaScore === 0 && finalScore >= 40) {
        logger.info(
          `[TELEMETRY] 🚀 Token ${token.symbol} (${mint}) transitioned Alpha 0 → ${finalScore} | ` +
          `M=${momentumScore.toFixed(3)} Risk=${riskScore.toFixed(3)} Alpha=${alphaScore.toFixed(3)}`
        );
      }

      // ───────────────────────────────────────────────────────────────────────
      // State Machine — status transitions (unchanged from v5.0 logic)
      // ───────────────────────────────────────────────────────────────────────
      const oldStatus = token.status || 'candidate';
      if (oldStatus === 'candidate') {
        token.screeningCycles = (token.screeningCycles || 0) + 1;
      }

      const P_prev = (token.screeningCycles || 1) <= 1 ? 0.30 : prevAlphaScore / 100;
      const C_prime = Math.max(0, Math.min(1.0, finalScore01 * regimeParams.regimeMultiplier));

      // 1. Dead Early Rule
      if (token.status === 'candidate' && (token.screeningCycles || 0) >= 2) {
        // Prevent transitioning candidate tokens to dead_early if they have no reconstructed trades and RPCs are degraded
        const isRpcDegraded = HealthMonitor.isDegradedMode();
        const noTradesFetched = Math.abs(momentumScore - 0.075) < 0.0001 || trades.length === 0;

        if (noTradesFetched && isRpcDegraded) {
          logger.info(`[ALPHA_SCORE_ENGINE] Skipping dead_early transition for ${token.symbol} (${mint}) because RPC is degraded and no trades were reconstructed.`);
        } else if (C_prime < 0.25 && M < 0.3) {
          logger.info(`[STATE_TRANSITION] ${token.symbol} (${mint}) → dead_early (M=${M.toFixed(2)} C'=${C_prime.toFixed(2)})`);
          token.status = 'dead_early';
          try {
            const { MicrostructureAnalyzer } = require('./MicrostructureAnalyzer');
            MicrostructureAnalyzer.registerRuggedToken(mint).catch((e: any) => {
              logger.error(`[ALPHA_SCORE_ENGINE] Failed to register dead_early wallets for ${mint}: ${e.message}`);
            });
          } catch (importErr: any) {
            logger.error(`[ALPHA_SCORE_ENGINE] Failed to import MicrostructureAnalyzer: ${importErr.message}`);
          }
          await MetricsCollector.incrementTokensDeadEarly();
        }
      }

      // Dynamic threshold for promising stage
      const chopFactor = (regimeParams.regime === 'CHOP' || regimeParams.regime === 'MANIPULATION_CHOP') ? 0.05 : 0;
      const thresholdPromising = regimeParams.thresholdPromising - chopFactor;

      // 2. Candidate → Promising
      if (token.status === 'candidate') {
        const conds = [
          { name: 'finalScore', value: finalScore01, threshold: thresholdPromising },
          { name: 'p_prev',     value: P_prev,       threshold: 0.5 },
          { name: 'c_prime',    value: C_prime,       threshold: 0.4 },
        ];
        const failures = conds.filter(c => c.value < c.threshold);
        if (failures.length === 0) {
          logger.info(`[STATE_TRANSITION] ${token.symbol} (${mint}) candidate → promising (score=${finalScore01.toFixed(3)})`);
          token.status = 'promising';
          await MetricsCollector.incrementProgressionsEarlyTotal();
        } else {
          const primary = failures.reduce((max, f) => (f.threshold - f.value > max.threshold - max.value) ? f : max, failures[0]);
          token.lastRejection = {
            stage: 'candidate_to_promising',
            primaryReason: primary.name,
            value: primary.value,
            threshold: primary.threshold,
            deficit: primary.threshold - primary.value,
            timestamp: new Date()
          };
          for (const f of failures) {
            await MetricsCollector.incrementRejection('candidate_to_promising', f.name);
          }
        }
      }

      // 3. Promising → High Conviction Candidate
      if (token.status === 'promising') {
        const conds = [
          { name: 'finalScore',     value: finalScore01,    threshold: regimeParams.thresholdHighConviction },
          { name: 'sustainability', value: S,               threshold: 0.65 },
          { name: 'exit_pressure',  value: 1.0 - E,         threshold: 0.6  }, // inverted: need E < 0.4
          { name: 'momentum',       value: momentumScore,   threshold: 0.55 },
          { name: 'momentum_growth',value: M - prevM,       threshold: 0    },
        ];
        const failures = conds.filter(c => c.value < c.threshold);
        if (failures.length === 0) {
          logger.info(`[STATE_TRANSITION] ${token.symbol} (${mint}) promising → high_conviction_candidate (score=${finalScore01.toFixed(3)} momentum=${momentumScore.toFixed(3)} risk=${riskScore.toFixed(3)})`);
          token.status = 'high_conviction_candidate';
          await MetricsCollector.incrementProgressionsLateTotal();
        } else {
          const primary = failures.reduce((max, f) => (f.threshold - f.value > max.threshold - max.value) ? f : max, failures[0]);
          token.lastRejection = {
            stage: 'promising_to_high_conviction',
            primaryReason: primary.name,
            value: primary.value,
            threshold: primary.threshold,
            deficit: primary.threshold - primary.value,
            timestamp: new Date()
          };
          for (const f of failures) {
            await MetricsCollector.incrementRejection('promising_to_high_conviction', f.name);
          }
        }
      }

      // 4. Promising timeout / invalidation
      if (token.status === 'promising') {
        const ageMs = Date.now() - token.firstSeenAt.getTime();
        if (ageMs > 30 * 60 * 1000) {
          logger.info(`[STATE_TRANSITION] ${token.symbol} (${mint}) promising → dead (30min timeout)`);
          token.status = 'dead';
          await MetricsCollector.incrementFalseProgressionsEarly();
        } else if (token.metrics && token.metrics.length >= 3) {
          const m_t1 = token.metrics[token.metrics.length - 2];
          const m_t2 = token.metrics[token.metrics.length - 3];
          const s_t1 = m_t1.sustainabilityScore ?? 1.0;
          const s_t2 = m_t2.sustainabilityScore ?? 1.0;
          if (S < s_t1 && s_t1 < s_t2) {
            logger.info(`[STATE_TRANSITION] ${token.symbol} (${mint}) promising → candidate (consecutive sustainability decay)`);
            token.status = 'candidate';
          }
        }
      }

      // 5. High Conviction Exit Hysteresis
      if (token.status === 'high_conviction_candidate') {
        let dE_dt = 0;
        if (token.metrics && token.metrics.length >= 2) {
          const prevMetric = token.metrics[token.metrics.length - 2];
          const prevE_val = prevMetric.exitPressure ?? 0;
          const timeDiffSec = (Date.now() - prevMetric.timestamp.getTime()) / 1000;
          if (timeDiffSec > 0) dE_dt = (E - prevE_val) / timeDiffSec;
        }

        let didExit = false;
        if (E > 0.75) {
          logger.info(`[STATE_TRANSITION] ${token.symbol} (${mint}) → dead (hard exit E=${E.toFixed(2)})`);
          token.status = 'dead';
          PollingScheduler.cancelReanalysis(mint);
          didExit = true;
        } else if (E > 0.60 && dE_dt > 0) {
          logger.info(`[STATE_TRANSITION] ${token.symbol} (${mint}) → promising (soft exit E=${E.toFixed(2)} dE/dt=${dE_dt.toFixed(4)})`);
          token.status = 'promising';
          didExit = true;
        }

        if (didExit) {
          try {
            const AlertModel = require('../../models/Alert').default;
            const alert = await AlertModel.findOne({ tokenMint: mint, alertType: 'high_conviction' }).sort({ createdAt: -1 });
            if (alert && alert.marketcapAtAlert && alert.exitRoi === undefined) {
              alert.exitRoi = ((token.marketcap - alert.marketcapAtAlert) / alert.marketcapAtAlert) * 100;
              await alert.save();
            }
          } catch (exitErr: any) {
            logger.error(`[STATE_TRANSITION] Error saving exitRoi: ${exitErr.message}`);
          }
        }
      }

      // ───────────────────────────────────────────────────────────────────────
      // Persist state to Token document (3-layer scores + legacy fields)
      // ───────────────────────────────────────────────────────────────────────
      token.riskVelocity       = dR_dt;
      token.alphaVelocity      = dAlpha_dt;
      token.alphaScore         = finalScore;
      token.momentumScore      = M;
      token.sustainabilityScore = S;
      token.exitPressure       = E;
      token.timeToPeak         = TTP;
      token.decayRate          = deltaM;

      // V6.0: persist per-layer scores for observability
      token.layer1MomentumScore = momentumScore;
      token.layer2RiskScore     = riskScore;
      token.layer3FinalScore    = finalScore01;

      if (token.metrics && token.metrics.length > 0) {
        const lastIndex = token.metrics.length - 1;
        token.metrics[lastIndex].alphaScore         = finalScore;
        token.metrics[lastIndex].riskScore          = rugScore;
        token.metrics[lastIndex].sustainabilityScore = S;
        token.metrics[lastIndex].exitPressure        = E;
        token.metrics[lastIndex].momentumScore       = M;
      }

      await token.save();

      try {
        const { ExecutionEngine } = await import('./ExecutionEngine');
        await ExecutionEngine.updateTrade(token, M, S, E, regimeParams.regime);
      } catch (execErr: any) {
        logger.error(`[ALPHA_SCORE_ENGINE] Error updating execution trade: ${execErr.message}`);
      }

      logger.info(
        `[ALPHA_SCORE_ENGINE] ${token.symbol} v6.0 | ` +
        `L1_momentum=${momentumScore.toFixed(3)} L2_risk=${riskScore.toFixed(3)} ` +
        `L3_alpha=${alphaScore.toFixed(3)} final=${finalScore01.toFixed(3)} (${finalScore}) ` +
        `ci=[${lowerBoundScore.toFixed(3)}, ${(finalScore01 + 1.96 * sigma).toFixed(3)}] sigma=${sigma.toFixed(3)} | ` +
        `M=${M.toFixed(3)} S=${S.toFixed(3)} E=${E.toFixed(3)} TTP=${TTP.toFixed(2)}`
      );

      PollingScheduler.reschedule(mint, finalScore, token.status);

      // ───────────────────────────────────────────────────────────────────────
      // SIGNAL EMISSION RULES (Throttled)
      // ───────────────────────────────────────────────────────────────────────
      const regime = regimeParams.regime;
      const hcThreshold = HC_THRESHOLD_BY_REGIME[regime] ?? 0.65;
      const eaThreshold = EA_THRESHOLD_BY_REGIME[regime] ?? 0.55;

      // Calculate wallet dispersion slope (used by early_alpha gate)
      let walletDispersionSlope = 1;
      if (token.metrics && token.metrics.length >= 2) {
        const latest = token.metrics[token.metrics.length - 1];
        const prev   = token.metrics[token.metrics.length - 2];
        const timeDiff = (latest.timestamp.getTime() - prev.timestamp.getTime()) / 1000;
        walletDispersionSlope = timeDiff > 0
          ? (latest.holders - prev.holders) / timeDiff
          : (latest.holders - prev.holders);
      }

      // ── HIGH_CONVICTION gate ──────────────────────────────────────────────
      // Rule: finalScore >= threshold AND momentumScore >= 0.35
      //       AND riskScore <= 0.50 AND NOT absolutelyBlockHC
      // riskScore gate raised from 0.35 → 0.50 because the risk penalty in the
      // formula was halved (riskScore * 0.5), so we can afford a wider gate.
      // momentumScore gate lowered from 0.45 → 0.35 to match EA gate breadth.
      const meetsHighConviction =
        !absolutelyBlockHC &&               // Global hard constraint: riskScore > 0.6 → never HC
        lowerBoundScore >= hcThreshold &&
        momentumScore >= 0.35 &&
        riskScore <= 0.50 &&
        instantReversalCount === 0 &&
        walletDispersionSlope > 0;

      // ── EARLY_ALPHA gate ──────────────────────────────────────────────────
      // Wider net — explorative, no execution priority
      // Rule: finalScore >= threshold AND momentumScore >= 0.20
      //       AND riskScore <= 0.55 AND no instant reversals AND positive wallet dispersion
      const meetsEarlyAlpha =
        !meetsHighConviction &&              // Don't double-emit
        finalScore01 >= eaThreshold &&
        momentumScore >= 0.20 &&
        riskScore <= 0.55 &&
        instantReversalCount === 0 &&
        walletDispersionSlope > 0;

      // Log failure reasons if the token does not meet High Conviction requirements
      if (!meetsHighConviction) {
        const hcReasons: string[] = [];
        if (absolutelyBlockHC) {
          hcReasons.push(`absolutelyBlockHC (riskScore ${riskScore.toFixed(3)} > 0.60)`);
        }
        if (lowerBoundScore < hcThreshold) {
          hcReasons.push(`lowerBoundScore (${lowerBoundScore.toFixed(3)}) < hcThreshold (${hcThreshold.toFixed(3)}) [raw=${finalScore01.toFixed(3)} sigma=${sigma.toFixed(3)}]`);
        }
        if (momentumScore < 0.35) {
          hcReasons.push(`momentumScore (${momentumScore.toFixed(3)}) < 0.35`);
        }
        if (riskScore > 0.50) {
          hcReasons.push(`riskScore (${riskScore.toFixed(3)}) > 0.50`);
        }

        logger.info(
          `[ALPHA_SCORE_ENGINE] [REJECTION_REASON] Token ${token.symbol} (${mint}) failed High Conviction criteria: [${hcReasons.join(', ')}] | Regime: ${regime}`
        );
      }

      // Log failure reasons if the token does not meet Early Alpha requirements (and isn't High Conviction)
      if (!meetsHighConviction && !meetsEarlyAlpha) {
        const eaReasons: string[] = [];
        if (finalScore01 < eaThreshold) {
          eaReasons.push(`finalScore (${finalScore01.toFixed(3)}) < eaThreshold (${eaThreshold.toFixed(3)})`);
        }
        if (momentumScore < 0.20) {
          eaReasons.push(`momentumScore (${momentumScore.toFixed(3)}) < 0.20`);
        }
        if (riskScore > 0.55) {
          eaReasons.push(`riskScore (${riskScore.toFixed(3)}) > 0.55`);
        }
        if (instantReversalCount !== 0) {
          eaReasons.push(`instantReversalCount (${instantReversalCount}) !== 0`);
        }
        if (walletDispersionSlope <= 0) {
          eaReasons.push(`walletDispersionSlope (${walletDispersionSlope.toFixed(4)}) <= 0`);
        }

        logger.info(
          `[ALPHA_SCORE_ENGINE] [REJECTION_REASON] Token ${token.symbol} (${mint}) failed Early Alpha criteria: [${eaReasons.join(', ')}] | Regime: ${regime}`
        );
      }

      let alertType: 'high_conviction' | 'early_alpha' | null = null;
      if (meetsHighConviction) {
        alertType = 'high_conviction';
      } else if (meetsEarlyAlpha) {
        alertType = 'early_alpha';
      }

      if (alertType) {
        // ── Per-token cooldown: max 1 alert per token per 5 minutes ──────────
        const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
        const recentAlert = await Alert.findOne({
          tokenMint: mint,
          createdAt: { $gte: fiveMinutesAgo }
        });

        if (!recentAlert) {
          // ── Daily throttle check ──────────────────────────────────────────
          const throttleAllowed = await SignalThrottler.canEmit(mint, finalScore01, alertType);

          if (throttleAllowed) {
            const committed = await SignalThrottler.commit(mint, finalScore01, token.symbol || mint.slice(0, 6), alertType);

            if (committed) {
              logger.info(
                `[ALPHA_SCORE_ENGINE] 🔔 Alert EMITTED | ${token.symbol} | type=${alertType} | ` +
                `score=${finalScore01.toFixed(3)} momentum=${momentumScore.toFixed(3)} risk=${riskScore.toFixed(3)} | ` +
                `regime=${regime}`
              );
              MetricsCollector.incrementSignalsGenerated();

              const alertDoc = new Alert({
                tokenMint: mint,
                alertType,
                scoreSnapshot: {
                  alphaScore:       finalScore,
                  riskScore:        rugScore,
                  momentumScore:    Math.round(momentumScore * 100),
                  buyVelocity:      token.buyVelocity || 0,
                  smartMoneyCount,
                  regimeConfidence: regimeParams.infoScoreInferred ?? 1.0,
                  marketScore:      Math.round(alphaScore * 100),
                  sniperScore:      Math.round(riskScore * 100),
                },
                marketcapAtAlert: token.marketcap || 0,
                telegramSent: false,
                createdAt: new Date(),
                ttpEstimated: TTP,
              });
              await alertDoc.save();

              try {
                const { ExecutionEngine } = await import('./ExecutionEngine');
                await ExecutionEngine.openTrade(alertDoc, token, M, S, E, regimeParams.regime);
              } catch (execErr: any) {
                logger.error(`[ALPHA_SCORE_ENGINE] Error opening execution trade: ${execErr.message}`);
              }

              await alertsQueue.add('send-telegram-alert', {
                alertId: alertDoc._id.toString()
              });
            } else {
              logger.info(`[ALPHA_SCORE_ENGINE] [THROTTLE_DISCARD] Alert for ${token.symbol} (${mint}) of type ${alertType} was NOT committed (score did not beat minimum in daily rank)`);
            }
          } else {
            logger.info(`[ALPHA_SCORE_ENGINE] [THROTTLE_DISCARD] Alert for ${token.symbol} (${mint}) of type ${alertType} was throttled (daily cap reached and score did not beat worst ranking)`);
          }
        } else {
          logger.info(`[ALPHA_SCORE_ENGINE] [COOLDOWN_SUPPRESS] Alert for ${token.symbol} (${mint}) of type ${alertType} suppressed due to 5-minute cooldown`);
          MetricsCollector.incrementSignalsCooldown();
        }
      }

      return finalScore;
    } catch (error: any) {
      logger.error(`[ALPHA_SCORE_ENGINE] Error calculating score for ${mint}:`, error.message);
      return null;
    }
  }
}
