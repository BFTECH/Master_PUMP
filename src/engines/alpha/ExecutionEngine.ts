import mongoose from 'mongoose';
import ExecutionTrade, { IExecutionTrade, ExecutionExitType } from '../../models/ExecutionTrade';
import Alert from '../../models/Alert';
import { logger } from '../../shared/logger';

export class ExecutionEngineService {
  private readonly BASE_CAPITAL_SOL = 5.0;
  private readonly REQUIRED_EXECUTION_SIZE_SOL = 10.0;

  /**
   * Evaluates and opens a new staged execution trade for an alert.
   */
  public async openTrade(
    alert: any,
    token: any,
    M: number,
    S: number,
    E: number,
    regime: string
  ): Promise<void> {
    try {
      // 0. JIT Full Risk Gate (Level 2 & 3)
      const { RiskEngine } = await import('../risk/RiskEngine');
      const riskEngine = new RiskEngine();
      // Runs FULL RISK (forceFull = true), checks fullRiskCache internally to prevent double execution.
      const riskResult = await riskEngine.analyzeToken(token.mint, true);
      
      if (riskResult) {
        const bd = riskResult.breakdown;
        const rugProb = riskResult.rugProbability;

        let jitBlockReason: string | undefined;

        if (bd.recycledDeployer && bd.recycledDeployer >= 0.7) {
          jitBlockReason = 'RECYCLED_DEPLOYER (JIT)';
        } else if (bd.fakeLiquidity && bd.fakeLiquidity >= 0.7) {
          jitBlockReason = 'FAKE_LIQUIDITY (JIT)';
        } else if (bd.bundledSupply && bd.bundledSupply >= 0.7) {
          jitBlockReason = 'BUNDLED_SUPPLY (JIT)';
        } else if (bd.washTrading && bd.washTrading >= 0.7) {
          jitBlockReason = 'WASH_TRADING (JIT)';
        } else if (bd.sameFundingWallets && bd.sameFundingWallets >= 0.7) {
          jitBlockReason = 'SAME_FUNDING_WALLETS (JIT)';
        } else if (rugProb >= 70) {
          jitBlockReason = `HIGH_RUG_PROBABILITY_JIT (${rugProb}%)`;
        }

        if (jitBlockReason) {
          logger.warn(`[EXECUTION_ENGINE] JIT Risk Gate Blocked trade for ${token.symbol || token.mint}: ${jitBlockReason}`);
          return;
        }
      }

      // 1. Expected Trade Value (ETV)
      let regimeFactor = 1.0;
      let baseMultiplier = 1.0;
      if (regime === 'BULL') {
        regimeFactor = 1.1;
        baseMultiplier = 1.2;
      } else if (regime === 'NORMAL') {
        regimeFactor = 1.0;
        baseMultiplier = 1.0;
      } else if (regime === 'CHOP') {
        regimeFactor = 0.85;
        baseMultiplier = 0.7;
      } else if (regime === 'MANIPULATION_CHOP') {
        regimeFactor = 0.7;
        baseMultiplier = 0.5;
      } else if (regime === 'MANIPULATION') {
        regimeFactor = 0.4;
        baseMultiplier = 0.2;
      }

      // 2. Position Sizing Engine (PSE)
      let positionSize = alert.scoreSnapshot?.positionSize || 0.0;
      if (positionSize === 0.0) {
        const P_conviction = alert.scoreSnapshot?.alphaScore ? alert.scoreSnapshot.alphaScore / 100.0 : 0.5;
        const ETV = P_conviction * S * (1.0 - E) * regimeFactor;
        if (ETV < 0.3) {
          positionSize = 0.2 * Math.pow(ETV / 0.3, 2);
        } else if (ETV <= 0.7) {
          positionSize = 0.2 + 0.6 * ((ETV - 0.3) / 0.4);
        } else {
          positionSize = 0.8 + 0.2 * Math.tanh((ETV - 0.7) / 0.3);
        }
      }

      // 3. Liquidity stability penalty
      let stabilityRatio = 1.0;
      let meanVol = 0.0;
      if (token.metrics && token.metrics.length > 0) {
        const recentMetrics = token.metrics.slice(-5);
        const volumes = recentMetrics.map((m: any) => m.volume || 0.0);
        meanVol = volumes.reduce((sum: number, v: number) => sum + v, 0) / (volumes.length || 1);
        
        if (volumes.length >= 2) {
          const variance = volumes.map((v: number) => Math.pow(v - meanVol, 2)).reduce((sum: number, v: number) => sum + v, 0) / volumes.length;
          const stdDev = Math.sqrt(variance);
          const CV = stdDev / (meanVol + 0.01);
          stabilityRatio = Math.max(0.1, Math.min(1.0, 1.0 - CV));
        }
      }

      const liquidityFactor = Math.min(1.0, (meanVol / this.REQUIRED_EXECUTION_SIZE_SOL) * stabilityRatio);
      const finalSize = positionSize * liquidityFactor;

      // 4. Dynamic Risk Budgeting
      const regimeUncertainty = Math.max(0.0, Math.min(0.5, 1.0 - (token.regimeConfidence || 1.0)));
      const maxRisk = this.BASE_CAPITAL_SOL * baseMultiplier * (1.0 - regimeUncertainty);

      // Calculate current active exposure
      const activeTrades = await ExecutionTrade.find({ status: 'active' }).lean();
      const totalActiveExposure = activeTrades.reduce((sum: number, t: any) => sum + (t.allocatedSol || 0.0), 0.0);
      const proposedSize = this.BASE_CAPITAL_SOL * finalSize;

      if (totalActiveExposure + proposedSize > maxRisk) {
        logger.warn(
          `[EXECUTION_ENGINE] Trade blocked for ${token.symbol} (${token.mint}) due to Risk Cap. ` +
          `Active Exposure: ${totalActiveExposure.toFixed(2)} SOL + Proposed: ${proposedSize.toFixed(2)} SOL > Max Risk: ${maxRisk.toFixed(2)} SOL`
        );
        return;
      }

      // 5. Open trade (Phase 1: Probe)
      const allocatedSol = proposedSize * 0.25; // Phase 1 is 25% allocation
      const currentMc = token.marketcap || 0;

      // Trailing stops initial values
      const k_trend = 0.3;
      const trendStopMc = currentMc * (1.0 - k_trend * (1.0 - M));
      const k_risk = baseMultiplier === 1.2 ? 0.4 : baseMultiplier === 1.0 ? 0.3 : baseMultiplier === 0.7 ? 0.25 : baseMultiplier === 0.5 ? 0.15 : 0.1;
      const riskStopMc = currentMc * (1.0 - Math.max(0.1, Math.min(0.4, 0.5 - E)));
      const trailStopMc = Math.max(trendStopMc, riskStopMc, currentMc);

      const trade = new ExecutionTrade({
        alertId: alert._id,
        tokenMint: token.mint,
        symbol: token.symbol,
        status: 'active',
        phase: 1,
        positionSize,
        liquidityFactor,
        finalSize,
        allocatedSol,
        entryMc: currentMc,
        theoreticalEntryMc: currentMc,
        peakMc: currentMc,
        trailStopMc,
        trendStopMc,
        riskStopMc,
      });

      await trade.save();
      logger.info(
        `[EXECUTION_ENGINE] Staged trade opened for ${token.symbol} (${token.mint}). ` +
        `Phase 1 (Probe) allocation: ${allocatedSol.toFixed(2)} SOL at MC: $${(currentMc / 1000).toFixed(1)}k`
      );
    } catch (err: any) {
      logger.error(`[EXECUTION_ENGINE] Error opening trade: ${err.message}`);
    }
  }

  /**
   * Updates an active execution trade during token reanalysis.
   */
  public async updateTrade(
    token: any,
    M: number,
    S: number,
    E: number,
    regime: string
  ): Promise<void> {
    try {
      const trade = await ExecutionTrade.findOne({ tokenMint: token.mint, status: 'active' });
      if (!trade) return;

      const currentMc = token.marketcap || 0;
      trade.peakMc = Math.max(trade.peakMc, currentMc);

      // Retrieve velocities from token metrics
      let dM = 0.0;
      let dE = 0.0;
      let dS = 0.0;
      if (token.metrics && token.metrics.length >= 2) {
        const currMetric = token.metrics[token.metrics.length - 1];
        const prevMetric = token.metrics[token.metrics.length - 2];
        dM = M - (prevMetric.momentumScore || 0.0);
        dE = E - (prevMetric.exitPressure || 0.0);
        dS = S - (prevMetric.sustainabilityScore || 0.0);
      }

      // Calculate stops
      let baseMultiplier = 1.0;
      if (regime === 'BULL') baseMultiplier = 1.2;
      else if (regime === 'NORMAL') baseMultiplier = 1.0;
      else if (regime === 'CHOP') baseMultiplier = 0.7;
      else if (regime === 'MANIPULATION_CHOP') baseMultiplier = 0.5;
      else if (regime === 'MANIPULATION') baseMultiplier = 0.2;

      const k_trend = 0.3;
      const trendStopMc = trade.peakMc * (1.0 - k_trend * (1.0 - M));
      const k_risk = baseMultiplier === 1.2 ? 0.4 : baseMultiplier === 1.0 ? 0.3 : baseMultiplier === 0.7 ? 0.25 : baseMultiplier === 0.5 ? 0.15 : 0.1;
      const riskStopMc = trade.peakMc * (1.0 - Math.max(0.1, Math.min(0.4, 0.5 - E)));
      const trailStopMc = Math.max(trendStopMc, riskStopMc, trade.entryMc);

      trade.trendStopMc = trendStopMc;
      trade.riskStopMc = riskStopMc;
      trade.trailStopMc = trailStopMc;

      // ───────────────────────────────────────────────────────────────────────
      // Prioritized Exit Matrix Checks
      // ───────────────────────────────────────────────────────────────────────
      let exitTriggered = false;
      let exitType: ExecutionExitType = null;

      // 1. Hard Exit (Priority 1)
      if (E > 0.75 || S < 0.4 || regime === 'MANIPULATION') {
        exitTriggered = true;
        exitType = 'hard';
        logger.info(`[EXECUTION_ENGINE] Trade closed for ${token.symbol} (Hard Exit: E=${E.toFixed(2)}, S=${S.toFixed(2)}, Regime=${regime})`);
      }
      // 2. Risk Exit / Soft Exit (Priority 2)
      else if (E > 0.5 || dS < -0.15) {
        if (trade.exitType !== 'soft') {
          trade.exitType = 'soft';
          trade.allocatedSol *= 0.5; // Exit 50% position
          logger.info(`[EXECUTION_ENGINE] Trade reduced by 50% for ${token.symbol} (Soft Exit: E=${E.toFixed(2)}, dS/dt=${dS.toFixed(4)})`);
        }
      }
      // 3. Momentum Exit (Priority 3)
      else if (dM < 0 && dS >= -0.05) {
        // peak detected
        exitTriggered = true;
        exitType = 'momentum';
        logger.info(`[EXECUTION_ENGINE] Trade closed for ${token.symbol} (Momentum Exit: dM=${dM.toFixed(4)})`);
      }
      // 4. Trailing Stop Exit (Priority 4)
      else if (currentMc < trailStopMc) {
        exitTriggered = true;
        exitType = 'trailing';
        logger.info(`[EXECUTION_ENGINE] Trade closed for ${token.symbol} (Trailing Stop: MC $${(currentMc / 1000).toFixed(1)}k < Stop $${(trailStopMc / 1000).toFixed(1)}k)`);
      }

      if (exitTriggered) {
        trade.exitMc = currentMc;
        trade.theoreticalExitMc = currentMc;
        trade.exitType = exitType;
        trade.status = 'completed';

        const entryMc = trade.entryMc || 1.0;
        const realizedPnL = ((currentMc - entryMc) / entryMc) * 100.0;
        const theoreticalEntryMc = trade.theoreticalEntryMc || 1.0;
        const theoreticalPnL = ((currentMc - theoreticalEntryMc) / theoreticalEntryMc) * 100.0;

        trade.realizedPnL = realizedPnL;
        trade.theoreticalPnL = theoreticalPnL;

        let eer = 1.0;
        if (theoreticalPnL > 0) {
          eer = realizedPnL / theoreticalPnL;
        } else if (theoreticalPnL < 0) {
          if (realizedPnL >= 0) {
            eer = 1.5 + (realizedPnL / 100.0);
          } else {
            eer = theoreticalPnL / realizedPnL;
          }
        }
        trade.eer = eer;
        trade.raEer = eer; // Initial raEer equals EER before backfill

        await trade.save();
        return;
      }

      // ───────────────────────────────────────────────────────────────────────
      // Staging Entries (if no exit triggered)
      // ───────────────────────────────────────────────────────────────────────
      const proposedTotalSize = this.BASE_CAPITAL_SOL * trade.finalSize;

      if (trade.phase === 1) {
        // Phase 2 (Confirmation): M increases AND S stable AND E not increasing
        if (dM > 0 && dS >= -0.05 && dE <= 0) {
          trade.phase = 2;
          const phase2Alloc = proposedTotalSize * 0.35;
          trade.allocatedSol += phase2Alloc;
          trade.entryMc = (trade.entryMc * 0.25 + currentMc * 0.35) / 0.60;
          logger.info(`[EXECUTION_ENGINE] Trade promoted to Phase 2 (Confirmation) for ${token.symbol}. Added ${phase2Alloc.toFixed(2)} SOL.`);
        }
      } else if (trade.phase === 2) {
        // Phase 3 (Expansion): E not increasing AND M not decaying
        if (dE <= 0 && dM >= 0) {
          trade.phase = 3;
          const phase3Alloc = proposedTotalSize * 0.40;
          trade.allocatedSol += phase3Alloc;
          trade.entryMc = (trade.entryMc * 0.60 + currentMc * 0.40) / 1.0;
          logger.info(`[EXECUTION_ENGINE] Trade promoted to Phase 3 (Expansion) for ${token.symbol}. Added ${phase3Alloc.toFixed(2)} SOL.`);
        }
      }

      trade.lastUpdateTime = new Date();
      await trade.save();
    } catch (err: any) {
      logger.error(`[EXECUTION_ENGINE] Error updating trade: ${err.message}`);
    }
  }
}

export const ExecutionEngine = new ExecutionEngineService();
