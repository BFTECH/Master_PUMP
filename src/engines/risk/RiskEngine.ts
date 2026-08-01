import Token from '../../models/Token';
import Trade from '../../models/Trade';
import { logger } from '../../shared/logger';
import { MetricsCollector } from '../../shared/metrics';
import { RugDetectors } from './RugDetectors';
import { RiskAnalysisResult } from './types';
import { alphaScoringQueue, momentumScoringQueue } from '../../queue/queues';
import { TradeReconstructionEngine } from '../tradeReconstruction/TradeReconstructionEngine';
import { CacheManager } from '../../shared/cache';

export class RiskEngine {
  /**
   * Run all risk detectors and compute a final Rug Probability Score (0-100).
   */
  public async analyzeToken(mint: string, forceFull = false): Promise<RiskAnalysisResult | null> {
    try {
      if (forceFull) {
        const cached = CacheManager.fullRiskCache.get(mint);
        if (cached) {
          logger.info(`[RISK_ENGINE] Returning Cached Full Risk Result for ${mint}`);
          return cached;
        }
      }

      let token = await Token.findOne({ mint });
      if (!token) {
        // Defensive upsert: token should exist (HybridRequestManager saves it first),
        // but race conditions or legacy events can cause it to be missing here.
        logger.warn(`[RISK_ENGINE] Token not found for ${mint}. Creating placeholder for analysis.`);
        token = await Token.create({
          mint,
          name: `Token-${mint.slice(0, 6)}`,
          symbol: '???',
          creator: 'unknown',
          source: 'pumpportal',
          status: 'new',
          alphaScore: 0,
          riskScore: 0,
          buyVelocity: 0,
          momentum: 0,
          marketcap: 0,
          liquidity: 0,
          holders: 0,
          metrics: [],
        });
      }

      // Reconstruct trades to ensure fresh data in MongoDB for detectors
      await TradeReconstructionEngine.reconstructTrades(mint);

      // ── Compute HHI & creator sells from trades (shared between light & full packs) ──
      const allTrades = await Trade.find({ mint }).sort({ timestamp: 1 }).lean();
      let buyerHHI = 1.0;
      let creatorSells = 0;
      if (allTrades.length > 0) {
        const creatorAddr = token.creator || '';
        const buyerVolumes: Record<string, number> = {};
        let totalBuyVol = 0;
        for (const t of allTrades) {
          if (t.side === 'sell' && creatorAddr && t.wallet === creatorAddr) {
            creatorSells++;
          }
          if (t.side === 'buy') {
            const vol = t.amountSol || 0;
            buyerVolumes[t.wallet] = (buyerVolumes[t.wallet] || 0) + vol;
            totalBuyVol += vol;
          }
        }
        if (totalBuyVol > 0 && Object.keys(buyerVolumes).length > 0) {
          buyerHHI = Object.values(buyerVolumes).reduce((sum, vol) => sum + Math.pow(vol / totalBuyVol, 2), 0);
        }
      }

      let bundledSupply = 0;
      let fakeLiquidity = 0;
      let creatorConcentration = 0;
      let recycledDeployer = 0;
      let washTrading = 0;
      let sniperOnlyActivity = 0;
      let fakeMomentum = 0;
      let instantDumps = 0;
      let suspiciousHolderDist = 0;
      let sameFundingWallets = 0;

      const shouldRunFull = forceFull || (token.status !== 'candidate' && token.status !== 'promising');

      if (!shouldRunFull) {
        logger.info(`[RISK_ENGINE] Running Lightweight Screening Risk Pack for ${token.symbol || mint}`);
        const [bs, cc, rd, fm, wt, sf] = await Promise.all([
          RugDetectors.bundledSupply(mint),
          RugDetectors.creatorConcentration(mint, token.creator),
          RugDetectors.recycledDeployer(token.creator),
          RugDetectors.fakeMomentum(mint),
          RugDetectors.washTrading(mint),
          RugDetectors.sameFundingWallets(mint),
        ]);
        bundledSupply = bs;
        creatorConcentration = cc;
        recycledDeployer = rd;
        fakeMomentum = fm;
        washTrading = wt;
        sameFundingWallets = sf;
      } else {
        logger.info(`[RISK_ENGINE] Running Full Risk Pack for ${token.symbol || mint}`);
        const [
          bs,
          fl,
          cc,
          rd,
          wt,
          so,
          fm,
          id,
          sh,
          sf,
        ] = await Promise.all([
          RugDetectors.bundledSupply(mint),
          RugDetectors.fakeLiquidity(mint),
          RugDetectors.creatorConcentration(mint, token.creator),
          RugDetectors.recycledDeployer(token.creator),
          RugDetectors.washTrading(mint),
          RugDetectors.sniperOnlyActivity(mint),
          RugDetectors.fakeMomentum(mint),
          RugDetectors.instantDumps(mint, token.creator),
          RugDetectors.suspiciousHolderDist(mint),
          RugDetectors.sameFundingWallets(mint),
        ]);
        bundledSupply = bs;
        fakeLiquidity = fl;
        creatorConcentration = cc;
        recycledDeployer = rd;
        washTrading = wt;
        sniperOnlyActivity = so;
        fakeMomentum = fm;
        instantDumps = id;
        suspiciousHolderDist = sh;
        sameFundingWallets = sf;
      }

      // Calculate weighted score
      const weightedScore = 
        (bundledSupply * 0.20) +
        (fakeLiquidity * 0.15) +
        (creatorConcentration * 0.15) +
        (recycledDeployer * 0.15) +
        (washTrading * 0.10) +
        (sniperOnlyActivity * 0.08) +
        (fakeMomentum * 0.07) +
        (instantDumps * 0.05) +
        (suspiciousHolderDist * 0.03) +
        (sameFundingWallets * 0.02);

      const rugProbability = Math.round(weightedScore * 100);

      // Save to MongoDB
      token.riskScore = rugProbability;

      // V3: Persist full detector breakdown for Alpha Engine (Gating Capa 0 + hard blocks)
      token.riskBreakdown = {
        bundledSupply,
        fakeLiquidity,
        creatorConcentration,
        recycledDeployer,
        washTrading,
        sniperOnlyActivity,
        fakeMomentum,
        instantDumps,
        suspiciousHolderDist,
        sameFundingWallets,
        buyerHHI,
        creatorSells,
      };

      // If rug probability is extremely high, mark token status accordingly
      if (rugProbability > 85) {
        token.status = 'rugged';
        try {
          const { MicrostructureAnalyzer } = require('../alpha/MicrostructureAnalyzer');
          MicrostructureAnalyzer.registerRuggedToken(mint).catch((e: any) => {
            logger.error(`[RISK_ENGINE] Failed to register rugged wallets for ${mint}: ${e.message}`);
          });
        } catch (importErr: any) {
          logger.error(`[RISK_ENGINE] Failed to import MicrostructureAnalyzer: ${importErr.message}`);
        }
      }

      token.lastUpdatedAt = new Date();
      await token.save();
      
      // Call metrics collector to mark this token as analyzed
      await MetricsCollector.incrementTokensAnalyzed();
      
      logger.info(`[RISK_ENGINE] Token ${token.symbol} (${mint}) analyzed. Rug Probability: ${rugProbability}%`);

      // Enqueue to Alpha scoring (ML pipeline for survivor detection)
      await alphaScoringQueue.add('alpha-scoring', { mint });
      
      // Enqueue to Momentum scoring with 60s delay
      await momentumScoringQueue.add('momentum-scoring', { mint }, { delay: 60000 });

      const result: RiskAnalysisResult = {
        mint,
        rugProbability,
        breakdown: {
          bundledSupply,
          fakeLiquidity,
          creatorConcentration,
          recycledDeployer,
          washTrading,
          sniperOnlyActivity,
          fakeMomentum,
          instantDumps,
          suspiciousHolderDist,
          sameFundingWallets,
          buyerHHI,
          creatorSells,
        }
      };

      if (shouldRunFull) {
        CacheManager.fullRiskCache.set(mint, result);
      }

      return result;
    } catch (error: any) {
      logger.error(`[RISK_ENGINE] Error analyzing risk for ${mint}:`, error.message);
      return null;
    }
  }
}
