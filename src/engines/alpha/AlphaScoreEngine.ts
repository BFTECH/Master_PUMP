import Token from '../../models/Token';
import Trade from '../../models/Trade';
import SmartWallet from '../../models/SmartWallet';
import Alert from '../../models/Alert';
import { logger } from '../../shared/logger';
import { ScoreWeightsManager } from './ScoreWeights';
import { getSystemConfig } from '../../models/SystemConfig';
import { alertsQueue } from '../../queue/queues';
import { RugDetectors } from '../risk/RugDetectors';
import { PollingScheduler } from '../pollingScheduler/PollingScheduler';
import { MetricsCollector } from '../../shared/metrics';
import { EntropyLayer } from './EntropyLayer';
import { MarketRegimeManager } from './MarketRegimeManager';

export class AlphaScoreEngine {
  /**
   * Calculate the final Alpha Score (0-100) for a token and trigger alerts if appropriate.
   * Version 3: Stateful Quantitative HFT-Grade Inference Engine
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
      const rugScore = token.riskScore || 0;

      // ───────────────────────────────────────────────────────────────────────
      // Capa 0 Gating con Explicabilidad y Snapshot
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

      // Enforce Hard Kill Switch threshold
      const hardKillThreshold = sysConfig.rugScoreHardKill ?? 90;
      if (rugScore > hardKillThreshold) {
        logger.info(`[ALPHA_SCORE_ENGINE] Rug probability (${rugScore}%) exceeds hard kill threshold (${hardKillThreshold}%). Score set to 0.`);
        MetricsCollector.incrementHardKillBlocked();
        token.alphaScore = 0;
        token.riskVelocity = 0;
        token.alphaVelocity = 0;
        await token.save();
        PollingScheduler.cancelReanalysis(mint);
        return 0;
      }

      // Load dynamic scoring weights
      const weights = await ScoreWeightsManager.getWeights();

      const uniqueBuyers = await Trade.distinct('wallet', { mint, side: 'buy' });
      let walletQuality: number | null = null;
      let smartMoneyCount = 0;
      if (token.status === 'high_conviction_candidate' && uniqueBuyers.length > 0) {
        const smartWallets = await SmartWallet.find({ wallet: { $in: uniqueBuyers } });
        smartMoneyCount = smartWallets.length;
        if (smartWallets.length > 0) {
          const sumScores = smartWallets.reduce((sum, w) => sum + (w.entryScore || 50), 0);
          walletQuality = (sumScores / smartWallets.length) / 100;
        }
      }

      // Factor B: Buy Velocity (log-scale)
      const buyVelocityNormalized = Math.min(1.0, Math.log(1 + (token.buyVelocity || 0)) / Math.log(1 + 50));

      // Factor D: Holder Distribution (Shannon Entropy of active balances)
      const trades = await Trade.find({ mint }).sort({ timestamp: 1 });
      let holderDistribution = 0.5; // default for 0-1 holders
      if (token.status === 'high_conviction_candidate') {
        const balances: Record<string, number> = {};
        for (const t of trades) {
          if (!balances[t.wallet]) balances[t.wallet] = 0;
          if (t.side === 'buy') {
            balances[t.wallet] += t.amountToken;
          } else {
            balances[t.wallet] -= t.amountToken;
          }
        }
        const activeBalances = Object.values(balances).filter(b => b > 0.01);
        const totalHeld = activeBalances.reduce((sum, b) => sum + b, 0);
        if (activeBalances.length >= 2 && totalHeld > 0) {
          let entropy = 0;
          for (const bal of activeBalances) {
            const p = bal / totalHeld;
            if (p > 0) entropy -= p * Math.log(p);
          }
          const maxEntropy = Math.log(activeBalances.length);
          holderDistribution = maxEntropy > 0 ? entropy / maxEntropy : 0;
        }
      }

      // Factor E: Momentum (Acceleration normalized via hyperbolic tangent, shifted baseline)
      const rawMomentum = token.momentum || 0;
      const momentumNormalized = Math.max(0, Math.min(1.0, Math.tanh(0.3 * rawMomentum)));

      // ───────────────────────────────────────────────────────────────────────
      // 🧭 Hybrid Regime Engine (R)
      // ───────────────────────────────────────────────────────────────────────
      const ageMs = Date.now() - token.firstSeenAt.getTime();
      const nowTime = Date.now();
      let regimeConfidence = 0;

      if (token.status === 'high_conviction_candidate') {
        const R_time = Math.min(1.0, ageMs / (600 * 1000)); // normalized to 10 mins (600s)

        // Capa 1: Short-term Entropy with decay
        let entropyVal = 0;
        if (trades.length > 0) {
          let totalWeight = 0;
          const walletWeights: Record<string, number> = {};
          for (const t of trades) {
            const ageSec = (nowTime - t.timestamp.getTime()) / 1000;
            const weight = Math.exp(-ageSec / 300); // 5 min decay constant
            if (!walletWeights[t.wallet]) {
              walletWeights[t.wallet] = 0;
            }
            walletWeights[t.wallet] += weight;
            totalWeight += weight;
          }
          if (totalWeight > 0) {
            let h = 0;
            const uniqueWallets = Object.keys(walletWeights).length;
            for (const wallet of Object.keys(walletWeights)) {
              const p = walletWeights[wallet] / totalWeight;
              if (p > 0) {
                h -= p * Math.log2(p);
              }
            }
            const maxEntropy = Math.log2(Math.max(2, uniqueWallets));
            entropyVal = maxEntropy > 0 ? h / maxEntropy : 0;
          }
        }

        // Capa 2: Medium-term Retention
        const walletsBuys: Record<string, { firstBuy: Date; bought: number; sold: number }> = {};
        for (const t of trades) {
          if (!walletsBuys[t.wallet]) {
            walletsBuys[t.wallet] = { firstBuy: t.timestamp, bought: 0, sold: 0 };
          }
          if (t.side === 'buy') {
            walletsBuys[t.wallet].bought += t.amountToken;
            if (t.timestamp < walletsBuys[t.wallet].firstBuy) {
              walletsBuys[t.wallet].firstBuy = t.timestamp;
            }
          } else {
            walletsBuys[t.wallet].sold += t.amountToken;
          }
        }

        let eligibleWallets = 0;
        let retainingWallets = 0;
        for (const wallet of Object.keys(walletsBuys)) {
          const info = walletsBuys[wallet];
          if (info.bought > 0 && (nowTime - info.firstBuy.getTime() >= 120 * 1000)) {
            eligibleWallets++;
            const net = info.bought - info.sold;
            if (net > 0.05 * info.bought) {
              retainingWallets++;
            }
          }
        }
        const retentionRatio = eligibleWallets > 0 ? retainingWallets / eligibleWallets : 0.0;

        const R_structure = 0.5 * entropyVal + 0.5 * retentionRatio;
        regimeConfidence = 0.5 * R_time + 0.5 * R_structure;
      }
      token.regimeConfidence = regimeConfidence;

      // ───────────────────────────────────────────────────────────────────────
      // 📊 Orthogonal Market Score (S_market)
      // ───────────────────────────────────────────────────────────────────────
      const recentWindowMs = 5 * 60 * 1000;
      const recentTrades = trades.filter(t => nowTime - t.timestamp.getTime() <= recentWindowMs);
      let buyVolSol = 0, sellVolSol = 0;
      for (const t of recentTrades) {
        if (t.side === 'buy') buyVolSol += t.amountSol;
        else sellVolSol += t.amountSol;
      }
      const totalVol = buyVolSol + sellVolSol;
      const buyPressure = totalVol > 0 ? buyVolSol / totalVol : 0.5;
      const marketVelocity = 0.7 * buyVelocityNormalized + 0.3 * buyPressure;

      // P2: Log-scale uniqueGrowth — require 80 unique buyers for full score (was 30 linear)
      const uniqueGrowth = Math.min(1.0, Math.log(1 + uniqueBuyers.length) / Math.log(1 + 80));

      // P4: Smart money signal — participant quality dimension
      const smartMoneySignal = smartMoneyCount > 0
        ? Math.min(1.0, smartMoneyCount / 5) * (walletQuality || 0.5)
        : 0;

      const marketScore = Math.round(100 * (
        0.30 * marketVelocity +
        0.25 * holderDistribution +
        0.25 * uniqueGrowth +
        0.20 * smartMoneySignal    // Quality-of-participants dimension
      ));
      token.marketScore = marketScore;

      // ───────────────────────────────────────────────────────────────────────
      // ⚠️ Sniper and Manipulation Score (S_sniper)
      // ───────────────────────────────────────────────────────────────────────
      const velocityShock = Math.min(1.0, (token.buyVelocity || 0) / 120);
      let sniperScore = 0;
      let instantReversalCount = 0;

      // Propagation latency signal: high delta means higher likelihood of manipulation/bot clustering
      let propagationLatencyFactor = 0;
      if (token.latencyDeltaMs !== undefined) {
        const absDelta = Math.abs(token.latencyDeltaMs);
        // Normalized factor: 0 at 0ms, scaling up to 1.0 at 1500ms
        propagationLatencyFactor = Math.min(1.0, absDelta / 1500);
      }

      if (token.status === 'high_conviction_candidate') {
        const walletClustering = Math.max(
          token.riskBreakdown?.sameFundingWallets || 0,
          token.riskBreakdown?.bundledSupply || 0,
          token.riskBreakdown?.sniperOnlyActivity || 0
        );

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
            if (diff >= 0 && diff < 120 * 1000) {
              instantReversalCount++;
            }
          }
        }
        const totalTradingWallets = Object.keys(walletTxTimes).length;
        const instantReversalRatio = totalTradingWallets > 0 ? instantReversalCount / totalTradingWallets : 0.0;

        sniperScore = Math.round(100 * (
          0.3 * velocityShock +
          0.25 * walletClustering +
          0.25 * instantReversalRatio +
          0.2 * propagationLatencyFactor
        ));
      } else {
        sniperScore = Math.round(100 * (
          0.7 * velocityShock +
          0.3 * propagationLatencyFactor
        ));
      }
      token.sniperScore = sniperScore;

      // ───────────────────────────────────────────────────────────────────────
      // 🧮 Integration and Softcap Penalty
      // ───────────────────────────────────────────────────────────────────────
      // P2: Deflated anti-sniper baseline for cold start (cap 60 instead of 100)
      const antiSniperBase = Math.max(0, 60 - sniperScore);
      const positiveBase = regimeConfidence * marketScore + (1 - regimeConfidence) * antiSniperBase;

      // P1: Quality amplifier — break the P90=P95=75 ceiling for genuinely strong tokens
      const qualityBoost = (marketScore > 70 && sniperScore < 20)
        ? 1.0 + 0.25 * ((marketScore - 70) / 30)  // up to 1.25x for marketScore=100
        : 1.0;

      const combinedPositive = Math.min(100, positiveBase * qualityBoost);
      const penaltyFactor = 1.0 - 0.7 * Math.tanh(sniperScore / 40) * (1 - regimeConfidence);

      // ───────────────────────────────────────────────────────────────────────
      // Escalar de Riesgo de Mercado Unificado (ρ = 1 - p̂)
      // ───────────────────────────────────────────────────────────────────────
      let p_hat = 0.5; // Prior default survival rate (50%)
      try {
        const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000);
        const recentAlerts = await Alert.find({
          createdAt: { $gte: sixHoursAgo },
          'roiSnapshots.roi1h': { $exists: true }
        });
        
        const n = recentAlerts.length;
        const alpha = 2; // Laplace smoothing parameter
        
        if (n >= 1) {
          const survivors = recentAlerts.filter(a => (a.roiSnapshots?.roi1h ?? 0) > -90).length;
          p_hat = (survivors + alpha) / (n + 2 * alpha);
        }
      } catch (err: any) {
        logger.warn(`[ALPHA_SCORE_ENGINE] Dynamic gamma calc failed: ${err.message}`);
      }

      const rho = Math.max(0.0, Math.min(1.0, 1.0 - p_hat));

      // ───────────────────────────────────────────────────────────────────────
      // Prior Bayesiano Estructural (Cold Start Adaptativo)
      // ───────────────────────────────────────────────────────────────────────
      const w_empirical = Math.min(1.0, ageMs / (5 * 60 * 1000)); // 1.0 after 5 minutes
      // P2: Higher prior for unknown tokens — "guilty until proven innocent"
      const R_prior = 0.35 + (0.30 * rho);
      const R_empirical = rugScore / 100;
      const R_raw = (w_empirical * R_empirical) + ((1 - w_empirical) * R_prior);

      // ───────────────────────────────────────────────────────────────────────
      // Calibración Sigmoide Directa de Riesgo (R_calibrated)
      // ───────────────────────────────────────────────────────────────────────
      const kSigmoid = sysConfig.riskSigmoidSensitivity ?? 8;
      const x0 = sysConfig.riskSigmoidCenter ?? 0.45;
      const R_calibrated = Math.max(0, Math.min(1.0, 1 / (1 + Math.exp(-kSigmoid * (R_raw - x0)))));

      // ───────────────────────────────────────────────────────────────────────
      // Gamma Bayesiano Adaptativo Clamped [0.8, 4.5]
      // ───────────────────────────────────────────────────────────────────────
      const baseGamma = sysConfig.riskGamma ?? 2.0;
      const rawGamma = baseGamma * (0.75 + rho);
      const dynamicGamma = Math.max(0.8, Math.min(4.5, rawGamma));

      // 🧮 V4.5 Confidence + Momentum Dual-Score Model
      let Vacc = 0;
      let Hgrowth = 0;
      if (token.metrics && token.metrics.length >= 2) {
        const curr = token.metrics[token.metrics.length - 1];
        const prev = token.metrics[token.metrics.length - 2];
        const volDelta = curr.volume - prev.volume;
        Vacc = Math.max(0, Math.min(1.0, volDelta / (prev.volume + 0.1)));
        const holderDelta = curr.holders - prev.holders;
        Hgrowth = Math.max(0, Math.min(1.0, holderDelta / (prev.holders + 1)));
      }

      const Bnetflow = Math.max(0, Math.min(1.0, totalVol > 0 ? buyVolSol / totalVol : 0.5));
      const Pacc = Math.max(0, Math.min(1.0, Math.tanh(0.3 * (token.momentum || 0))));

      const M_raw = Math.max(0, Math.min(1.0, 0.3 * Vacc + 0.25 * Hgrowth + 0.25 * Bnetflow + 0.2 * Pacc));

      const R_noise = Math.max(0, Math.min(0.8, 1.0 - ((token.holders || 0) / 50)));
      const R_manipulation = Math.min(1.0, sniperScore / 100);
      const prevM = token.momentumScore !== undefined ? token.momentumScore : 0.0;
      const R_instability = Math.min(0.5, Math.abs(M_raw - prevM) / (prevM + 0.01));

      // Structural Blending for C
      const C_signal = Math.max(0, Math.min(1.0, 1.0 - (R_noise + R_manipulation + R_instability)));
      const regimeParams = await MarketRegimeManager.getActiveParameters();
      const baseRegimePrior = regimeParams.regime === 'CHOP' ? 0.30 : (regimeParams.regime === 'MANIPULATION' ? 0.15 : 0.40);
      const C_structural = baseRegimePrior;

      const logit = (x: number) => {
        const clamped = Math.max(0.0001, Math.min(0.9999, x));
        return Math.log(clamped / (1 - clamped));
      };
      const sigmoid = (x: number) => {
        return 1 / (1 + Math.exp(-x));
      };

      let C_raw = sigmoid(logit(C_signal) + logit(C_structural));
      C_raw = Math.max(0.1, C_raw); // Floors at 0.1

      // ── Layer 2: Sustainability & Exit Prediction Engine (SEPE) ────────────
      // 1. Momentum Decay Model (MDM)
      const deltaM = M_raw - prevM;
      const D_norm = Math.max(0, -deltaM / (prevM + 0.01));

      // 2. Holder Retention Curve (HRC)
      let prevHolders = token.holders || 1;
      if (token.metrics && token.metrics.length >= 2) {
        prevHolders = token.metrics[token.metrics.length - 2].holders || 1;
      }
      const HRC = token.holders / prevHolders;
      const HRC_norm = Math.max(0, Math.min(1.0, 1.0 / (1.0 + Math.exp(-(HRC - 0.97) * 25.0))));

      // 3. Volume Exhaustion Index (VEI)
      const VEI_raw = Math.max(0, Math.min(1.0, (buyVolSol - sellVolSol) / (totalVol + 1.0)));
      
      let HHI = 0.0;
      if (recentTrades.length > 0) {
        const walletVols = new Map<string, number>();
        let totalVolInCycle = 0;
        for (const t of recentTrades) {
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
      const WalletDiversity = Math.max(0.0, Math.min(1.0, 1.0 - HHI));
      const VEI = VEI_raw * WalletDiversity;

      // 4. Entropy-Weighted Whale Exit Signal (W)
      const TradeModel = require('../../models/Trade').default;
      const tenMinsAgo = new Date(Date.now() - 10 * 60 * 1000);
      const recentTradesList = await TradeModel.find({ mint, timestamp: { $gte: tenMinsAgo } }).lean();
      
      let W = 0.0;
      if (recentTradesList.length > 0) {
        const walletVolumes = new Map<string, { buy: number; sell: number }>();
        let totalTradeVol = 0;
        for (const t of recentTradesList) {
          const v = walletVolumes.get(t.wallet) || { buy: 0, sell: 0 };
          if (t.side === 'buy') v.buy += t.amountSol;
          else v.sell += t.amountSol;
          totalTradeVol += t.amountSol;
          walletVolumes.set(t.wallet, v);
        }
        
        let weightedSellSum = 0;
        let totalWeight = 0;
        for (const [wallet, v] of walletVolumes.entries()) {
          const walletTotal = v.buy + v.sell;
          if (walletTotal > 0) {
            const sellRatio = v.sell / walletTotal;
            const weight = walletTotal / (totalTradeVol + 0.001);
            weightedSellSum += sellRatio * weight;
            totalWeight += weight;
          }
        }
        W = totalWeight > 0 ? (weightedSellSum / totalWeight) : 0.0;
      }

      // 5. Sustainability Score (S_raw)
      const S_raw = Math.max(0, Math.min(1.0, 0.35 * HRC_norm + 0.35 * VEI + 0.30 * (1.0 - D_norm)));

      // 6. Exit Pressure (E_raw)
      let prevVolume = totalVol;
      if (token.metrics && token.metrics.length >= 2) {
        prevVolume = token.metrics[token.metrics.length - 2].volume || 0.0;
      }
      const LS = prevVolume > 0 ? Math.min(1.0, Math.abs(totalVol - prevVolume) / prevVolume) : 0.0;
      const E_raw = Math.max(0.0, Math.min(1.0, 1.0 - S_raw + LS + W));

      // ── Damping Layer, Coupled Derivatives, and Global State Sync ───────────
      const prevS = token.sustainabilityScore !== undefined ? token.sustainabilityScore : 1.0;
      const prevE = token.exitPressure !== undefined ? token.exitPressure : 0.0;
      const prevC = token.confidenceScore !== undefined ? token.confidenceScore : C_raw;

      let dM = M_raw - prevM;
      let dS = S_raw - prevS;
      let dE = E_raw - prevE;
      let dC = C_raw - prevC;

      let prev_dM = 0;
      let prev_dS = 0;
      let prev_dE = 0;
      if (token.metrics && token.metrics.length >= 2) {
        const lastM = token.metrics[token.metrics.length - 2];
        const prevMScore = lastM.momentumScore ?? 0.0;
        const prevSScore = lastM.sustainabilityScore ?? 1.0;
        const prevEScore = lastM.exitPressure ?? 0.0;
        
        let prev2M = 0.0;
        let prev2S = 1.0;
        let prev2E = 0.0;
        if (token.metrics.length >= 3) {
          const secondLastM = token.metrics[token.metrics.length - 3];
          prev2M = secondLastM.momentumScore ?? 0.0;
          prev2S = secondLastM.sustainabilityScore ?? 1.0;
          prev2E = secondLastM.exitPressure ?? 0.0;
        }
        prev_dM = prevMScore - prev2M;
        prev_dS = prevSScore - prev2S;
        prev_dE = prevEScore - prev2E;
      }

      let d2M = dM - prev_dM;
      let d2S = dS - prev_dS;
      let d2E = dE - prev_dE;

      // Apply low observability overlay damping (including cross-derivative couplings and SPC)
      let lowInfoDamping = 1.0;
      if (regimeParams.lowInfoOverlay) {
        lowInfoDamping = 0.75;
        
        // Coupled first-order derivatives
        const dM_coupled = dM * lowInfoDamping + 0.1 * dS * (1 - lowInfoDamping);
        const dS_coupled = dS * lowInfoDamping + 0.1 * dE * (1 - lowInfoDamping);
        const dE_coupled = dE * lowInfoDamping + 0.1 * dM * (1 - lowInfoDamping);

        dM = dM_coupled;
        dS = dS_coupled;
        dE = dE_coupled;

        // Second-order acceleration terms damping
        d2M *= lowInfoDamping;
        d2S *= lowInfoDamping;
        d2E *= lowInfoDamping;
        
        dC *= lowInfoDamping;
      }

      // Reconstruct state variables
      let M = Math.max(0, Math.min(1.0, prevM + dM + 0.5 * d2M));
      let S = Math.max(0, Math.min(1.0, prevS + dS + 0.5 * d2S));
      let E = Math.max(0, Math.min(1.0, prevE + dE + 0.5 * d2E));
      let C = Math.max(0.1, Math.min(1.0, prevC + dC));

      // Global State Coherence Validator (GSCV)
      const gscvDivergence = Math.abs(M - S) + Math.abs(S - (1.0 - E));
      if (gscvDivergence > 0.35) {
        logger.warn(`[GSCV] State divergence detected for ${token.symbol} (${mint}): ${gscvDivergence.toFixed(3)}. Resetting inferred state variables to priors.`);
        C = Math.max(0.1, C_structural);
        M = 0.5;
        S = 0.5;
        E = 0.5;
      }

      // Global Signal Preservation Constraint (SPC) Log-Space Calculation & Layer Clamps
      const mrlDamp = Math.max(0.85, Math.min(1.0, regimeParams.regimeMultiplier));
      const sslDamp = Math.max(0.85, Math.min(1.0, lowInfoDamping));
      const sepeDamp = 0.95; // local layer clamp
      const execDamp = 0.98; // local layer clamp
      const dmpemDamp = 0.99; // local layer clamp

      const sumLogs = Math.log(mrlDamp) + Math.log(sslDamp) + Math.log(sepeDamp) + Math.log(execDamp) + Math.log(dmpemDamp);
      const cumulativeSPC = Math.exp(sumLogs);
      
      let spcCorrection = 1.0;
      if (cumulativeSPC < 0.70) {
        spcCorrection = 0.70 / cumulativeSPC;
        logger.debug(`[SPC] Cumulative damping correction applied: ${spcCorrection.toFixed(3)}`);
      }

      // Apply lowInfoOverlay overlay damping to final inputs
      const C_prime = Math.max(0, Math.min(1.0, C * regimeParams.regimeMultiplier * spcCorrection));

      // Non-linear logistic gate with dynamic weights and bias (Layer 1: Decision Score)
      const P_conviction = 1.0 / (1.0 + Math.exp(-(
        regimeParams.alpha * M + 
        regimeParams.beta * C_prime + 
        regimeParams.gamma * M * C_prime - 
        2.0 + 
        regimeParams.lambda_R
      )));
      const finalScore = Math.round(P_conviction * 100);

      // 7. Time To Peak (TTP)
      let peakAlreadyPassed = false;
      if (token.metrics && token.metrics.length >= 2) {
        const prevMetric = token.metrics[token.metrics.length - 2];
        const prevMScore = prevMetric.momentumScore || 0.0;
        const prevEScore = prevMetric.exitPressure || 0.0;
        const dM_val = M - prevMScore;
        const dE_val = E - prevEScore;
        
        if (dM_val < 0 && dE_val > 0) {
          peakAlreadyPassed = true;
        }
      }
      
      let TTP = 0.0;
      if (peakAlreadyPassed) {
        TTP = 1.0;
      } else {
        const ttpRaw = 1.0 / (1.0 + Math.exp(-(3.0 * M + 2.0 * S - 4.0 * E)));
        TTP = 1.0 + 9.0 * ttpRaw;
      }

      // ───────────────────────────────────────────────────────────────────────
      // Memoria de Estado y Cálculo de Velocidades de Primer Orden
      // ───────────────────────────────────────────────────────────────────────
      let dR_dt = 0;
      let dAlpha_dt = 0;

      if (token.metrics && token.metrics.length > 0) {
        const lastMetric = token.metrics[token.metrics.length - 1];
        const timeDiffSec = (Date.now() - lastMetric.timestamp.getTime()) / 1000;
        
        if (timeDiffSec > 0) {
          const prevR = lastMetric.riskScore ?? 0;
          const prevAlpha = lastMetric.alphaScore ?? 0;
          
          dR_dt = ((rugScore - prevR) / (prevR + 1)) / timeDiffSec;
          dAlpha_dt = ((finalScore - prevAlpha) / (prevAlpha + 1)) / timeDiffSec;
        }
      }

      // Telemetry: track transition from Alpha 0 -> Alpha 40+
      const prevAlphaScore = token.alphaScore || 0;
      if (prevAlphaScore === 0 && finalScore >= 40) {
        logger.info(
          `[TELEMETRY] 🚀 Token ${token.symbol} (${mint}) transitioned from Alpha 0 -> Alpha ${finalScore}! ` +
          `MC: $${token.marketcap}, Liq: $${token.liquidity}, Holders: ${token.holders}, Buys: ${token.buyVelocity}`
        );
      }

      // 🔄 State Transition Machine
      const oldStatus = token.status || 'candidate';
      if (oldStatus === 'candidate') {
        token.screeningCycles = (token.screeningCycles || 0) + 1;
      }

      // Cold-start bypass: if screeningCycles <= 1 (first run), P_prev defaults to 0.55 to pass the threshold of 0.50.
      const P_prev = (token.screeningCycles || 1) <= 1 ? 0.55 : prevAlphaScore / 100;

      // 1. Dead Early Rule (only for candidate, requires 2 cycles)
      if (token.status === 'candidate' && (token.screeningCycles || 0) >= 2) {
        if (C_prime < 0.25 && M < 0.3) {
          logger.info(`[STATE_TRANSITION] Token ${token.symbol} (${mint}) marked as dead_early (Cycles: ${token.screeningCycles}, M: ${M.toFixed(2)}, C': ${C_prime.toFixed(2)})`);
          token.status = 'dead_early';
          await MetricsCollector.incrementTokensDeadEarly();
        }
      }

      // Dynamic CHOP threshold adjustment
      const chopPressureFactor = (regimeParams.regime === 'CHOP' || regimeParams.regime === 'MANIPULATION_CHOP') ? 0.05 : 0;
      const dynamicThresholdPromising = regimeParams.thresholdPromising - chopPressureFactor;

      // 2. Transition from Candidate -> Promising (Fase 2)
      if (token.status === 'candidate') {
        const conds = [
          { name: 'p_conviction', value: P_conviction, threshold: dynamicThresholdPromising, operator: 'gt' },
          { name: 'p_prev', value: P_prev, threshold: 0.5, operator: 'gt' },
          { name: 'c_prime', value: C_prime, threshold: 0.4, operator: 'gt' }
        ];

        const failures = conds
          .map(c => {
            const deficit = c.operator === 'gt' ? c.threshold - c.value : c.value - c.threshold;
            return { ...c, deficit };
          })
          .filter(f => f.deficit > 0);

        if (failures.length === 0) {
          logger.info(`[STATE_TRANSITION] Token ${token.symbol} (${mint}) promoted candidate -> promising (P: ${P_conviction.toFixed(2)}, P_prev: ${P_prev.toFixed(2)}, C': ${C_prime.toFixed(2)})`);
          token.status = 'promising';
          await MetricsCollector.incrementProgressionsEarlyTotal();
        } else {
          const primary = failures.reduce((max, f) => f.deficit > max.deficit ? f : max, failures[0]);
          token.lastRejection = {
            stage: 'candidate_to_promising',
            primaryReason: primary.name,
            value: primary.value,
            threshold: primary.threshold,
            deficit: primary.deficit,
            timestamp: new Date()
          };

          for (const f of failures) {
            await MetricsCollector.incrementRejection('candidate_to_promising', f.name);
            if (f.deficit <= 0.05) {
              await MetricsCollector.incrementNearMiss('candidate_to_promising', f.name);
            }
          }
        }
      }

      // 3. Transition to High Conviction Candidate (Fase 3)
      if (token.status === 'promising') {
        const conds = [
          { name: 'p_conviction', value: P_conviction, threshold: regimeParams.thresholdHighConviction, operator: 'gt' },
          { name: 'sustainability', value: S, threshold: 0.65, operator: 'gt' },
          { name: 'exit_pressure', value: E, threshold: 0.4, operator: 'lt' },
          { name: 'momentum', value: M, threshold: 0.7, operator: 'gt' },
          { name: 'c_prime', value: C_prime, threshold: 0.6, operator: 'gt' },
          { name: 'momentum_growth', value: M - prevM, threshold: 0, operator: 'gt' }
        ];

        const failures = conds
          .map(c => {
            const deficit = c.operator === 'gt' ? c.threshold - c.value : c.value - c.threshold;
            return { ...c, deficit };
          })
          .filter(f => f.deficit > 0);

        if (failures.length === 0) {
          logger.info(`[STATE_TRANSITION] Token ${token.symbol} (${mint}) promoted promising -> high_conviction_candidate (P: ${P_conviction.toFixed(2)}, M: ${M.toFixed(2)}, C': ${C_prime.toFixed(2)}, S: ${S.toFixed(2)}, E: ${E.toFixed(2)})`);
          token.status = 'high_conviction_candidate';
          await MetricsCollector.incrementProgressionsLateTotal();
        } else {
          const primary = failures.reduce((max, f) => f.deficit > max.deficit ? f : max, failures[0]);
          token.lastRejection = {
            stage: 'promising_to_high_conviction',
            primaryReason: primary.name,
            value: primary.value,
            threshold: primary.threshold,
            deficit: primary.deficit,
            timestamp: new Date()
          };

          for (const f of failures) {
            await MetricsCollector.incrementRejection('promising_to_high_conviction', f.name);
            if (f.deficit <= 0.05) {
              await MetricsCollector.incrementNearMiss('promising_to_high_conviction', f.name);
            }
          }
        }
      }

      // 4. Promising timeout and invalidation rules
      if (token.status === 'promising') {
        // Promising timeout rule (Fase 2 timeout: 30 mins)
        const ageMs = Date.now() - token.firstSeenAt.getTime();
        if (ageMs > 30 * 60 * 1000) {
          logger.info(`[STATE_TRANSITION] Token ${token.symbol} (${mint}) failed to improve in 30 mins. Marking as dead.`);
          token.status = 'dead';
          await MetricsCollector.incrementFalseProgressionsEarly();
        } else if (token.metrics && token.metrics.length >= 3) {
          // PROMISING invalidation: S drops 2 cycles consecutively
          const m_t1 = token.metrics[token.metrics.length - 2];
          const m_t2 = token.metrics[token.metrics.length - 3];
          const s_t1 = m_t1.sustainabilityScore !== undefined ? m_t1.sustainabilityScore : 1.0;
          const s_t2 = m_t2.sustainabilityScore !== undefined ? m_t2.sustainabilityScore : 1.0;
          
          if (S < s_t1 && s_t1 < s_t2) {
            logger.info(`[STATE_TRANSITION] Token ${token.symbol} (${mint}) demoted promising -> candidate due to consecutive Sustainability decay (S: ${S.toFixed(2)} < ${s_t1.toFixed(2)} < ${s_t2.toFixed(2)})`);
            token.status = 'candidate';
          }
        }
      }

      // 5. High Conviction Exit Hysteresis System
      if (token.status === 'high_conviction_candidate') {
        let dE_dt = 0;
        if (token.metrics && token.metrics.length >= 2) {
          const prevMetric = token.metrics[token.metrics.length - 2];
          const prevE = prevMetric.exitPressure !== undefined ? prevMetric.exitPressure : 0.0;
          const timeDiffSec = (Date.now() - prevMetric.timestamp.getTime()) / 1000;
          if (timeDiffSec > 0) {
            dE_dt = (E - prevE) / timeDiffSec;
          }
        }

        let didExit = false;
        if (E > 0.75) {
          logger.info(`[STATE_TRANSITION] Token ${token.symbol} (${mint}) hard exited due to Exit Pressure (E: ${E.toFixed(2)} > 0.75). Marking as dead.`);
          token.status = 'dead';
          PollingScheduler.cancelReanalysis(mint);
          didExit = true;
        } else if (E > 0.60 && dE_dt > 0) {
          logger.info(`[STATE_TRANSITION] Token ${token.symbol} (${mint}) soft exited/downgraded due to Exit Pressure and positive change rate (E: ${E.toFixed(2)} > 0.60, dE/dt: ${dE_dt.toFixed(4)}). Downgrading to promising.`);
          token.status = 'promising';
          didExit = true;
        }

        if (didExit) {
          try {
            const AlertModel = require('../../models/Alert').default;
            const alert = await AlertModel.findOne({ tokenMint: mint, alertType: 'high_conviction' }).sort({ createdAt: -1 });
            if (alert && alert.marketcapAtAlert && alert.exitRoi === undefined) {
              const currentExitRoi = ((token.marketcap - alert.marketcapAtAlert) / alert.marketcapAtAlert) * 100;
              alert.exitRoi = currentExitRoi;
              await alert.save();
              logger.info(`[STATE_TRANSITION] Saved exitRoi for ${token.symbol} (${mint}) at ${currentExitRoi.toFixed(2)}%`);
            }
          } catch (exitErr: any) {
            logger.error(`[STATE_TRANSITION] Error saving exitRoi: ${exitErr.message}`);
          }
        }
      }

      // Synchronized commit step: Save state memory to Token document
      token.riskVelocity = dR_dt;
      token.alphaVelocity = dAlpha_dt;
      token.alphaScore = finalScore;
      token.momentumScore = M;
      token.confidenceScore = C;
      token.sustainabilityScore = S;
      token.exitPressure = E;
      token.timeToPeak = TTP;
      token.decayRate = deltaM;
      
      // Update the current metrics snapshot if one exists
      if (token.metrics && token.metrics.length > 0) {
        const lastIndex = token.metrics.length - 1;
        token.metrics[lastIndex].alphaScore = finalScore;
        token.metrics[lastIndex].riskScore = rugScore;
        token.metrics[lastIndex].sustainabilityScore = S;
        token.metrics[lastIndex].exitPressure = E;
        token.metrics[lastIndex].momentumScore = M;
      }

      await token.save();

      try {
        const { ExecutionEngine } = await import('./ExecutionEngine');
        await ExecutionEngine.updateTrade(token, M, S, E, regimeParams.regime);
      } catch (execErr: any) {
        logger.error(`[ALPHA_SCORE_ENGINE] Error updating execution trade: ${execErr.message}`);
      }

      logger.info(
        `[ALPHA_SCORE_ENGINE] Token ${token.symbol} V5.0 calculated. ` +
        `Score: ${finalScore} (M=${M.toFixed(3)}, C=${C.toFixed(3)}, S=${S.toFixed(3)}, E=${E.toFixed(3)}, TTP=${TTP.toFixed(2)}, dα/dt=${dAlpha_dt.toFixed(3)})`
      );

      // Update reanalysis interval based on new score
      PollingScheduler.reschedule(mint, finalScore, token.status);

      // ───────────────────────────────────────────────────────────────────────
      // 🚨 Guardrails de Seguridad y Compuertas de Alerta
      // ───────────────────────────────────────────────────────────────────────
      
      // Kill Switch Duro: sniperScore > 90 & ageMs < 120s
      if (sniperScore > 90 && (ageMs < 120 * 1000)) {
        logger.info(`[ALPHA_SCORE_ENGINE] Kill Switch triggered for ${token.symbol} (${mint}) due to sniperScore=${sniperScore} & age=${(ageMs/1000).toFixed(0)}s. Aborting alert.`);
        token.alphaScore = 0;
        token.riskVelocity = 0;
        token.alphaVelocity = 0;
        await token.save();
        PollingScheduler.cancelReanalysis(mint);
        return 0;
      }

      // Calculate wallet dispersion slope
      let walletDispersionSlope = 1; // default to positive if no history
      if (token.metrics && token.metrics.length >= 2) {
        const latest = token.metrics[token.metrics.length - 1];
        const prev = token.metrics[token.metrics.length - 2];
        const timeDiff = (latest.timestamp.getTime() - prev.timestamp.getTime()) / 1000;
        if (timeDiff > 0) {
          walletDispersionSlope = (latest.holders - prev.holders) / timeDiff;
        } else {
          walletDispersionSlope = latest.holders - prev.holders;
        }
      }

      let alertType: 'high_conviction' | 'early_alpha' | null = null;
      
      const meetsHighConviction = regimeConfidence >= 0.5 && marketScore >= 60 && sniperScore <= 35;
      const meetsEarlyConviction = regimeConfidence < 0.5 && marketScore >= 50 && sniperScore <= 45 && instantReversalCount === 0 && walletDispersionSlope > 0;
      
      if (meetsHighConviction) {
        alertType = 'high_conviction';
      } else if (meetsEarlyConviction) {
        alertType = 'early_alpha';
      } else {
        // Evaluate rejection details
        if (token.status === 'high_conviction_candidate') {
          const hcConds = [
            { name: 'regime_confidence', value: regimeConfidence, threshold: 0.5, operator: 'gt' },
            { name: 'market_score', value: marketScore, threshold: 60, operator: 'gt' },
            { name: 'sniper_score', value: sniperScore, threshold: 35, operator: 'lt' }
          ];

          const hcFailures = hcConds
            .map(c => {
              const deficit = c.operator === 'gt' ? c.threshold - c.value : c.value - c.threshold;
              return { ...c, deficit };
            })
            .filter(f => f.deficit > 0);

          if (hcFailures.length > 0) {
            const primary = hcFailures.reduce((max, f) => f.deficit > max.deficit ? f : max, hcFailures[0]);
            token.lastRejection = {
              stage: 'high_conviction_alert',
              primaryReason: primary.name,
              value: primary.value,
              threshold: primary.threshold,
              deficit: primary.deficit,
              timestamp: new Date()
            };

            for (const f of hcFailures) {
              await MetricsCollector.incrementRejection('high_conviction_alert', f.name);
              if (f.deficit <= 0.05) {
                await MetricsCollector.incrementNearMiss('high_conviction_alert', f.name);
              }
            }
          }
        } else if (token.status === 'candidate' || token.status === 'promising') {
          const eaConds = [
            { name: 'regime_confidence', value: regimeConfidence, threshold: 0.5, operator: 'lt' },
            { name: 'market_score', value: marketScore, threshold: 50, operator: 'gt' },
            { name: 'sniper_score', value: sniperScore, threshold: 45, operator: 'lt' },
            { name: 'instant_reversals', value: instantReversalCount, threshold: 0, operator: 'eq' },
            { name: 'wallet_dispersion', value: walletDispersionSlope, threshold: 0, operator: 'gt' }
          ];

          const eaFailures = eaConds
            .map(c => {
              let deficit = 0;
              if (c.operator === 'gt') {
                deficit = c.threshold - c.value;
              } else if (c.operator === 'lt') {
                deficit = c.value - c.threshold;
              } else if (c.operator === 'eq') {
                deficit = c.value !== c.threshold ? Math.abs(c.value - c.threshold) : 0;
              }
              return { ...c, deficit };
            })
            .filter(f => f.deficit > 0);

          if (eaFailures.length > 0) {
            const wasTransitionRejected = token.lastRejection && 
              (token.lastRejection.stage === 'candidate_to_promising' || token.lastRejection.stage === 'promising_to_high_conviction');
            
            if (!wasTransitionRejected) {
              const primary = eaFailures.reduce((max, f) => f.deficit > max.deficit ? f : max, eaFailures[0]);
              token.lastRejection = {
                stage: 'early_alpha_alert',
                primaryReason: primary.name,
                value: primary.value,
                threshold: primary.threshold,
                deficit: primary.deficit,
                timestamp: new Date()
              };
            }

            for (const f of eaFailures) {
              await MetricsCollector.incrementRejection('early_alpha_alert', f.name);
              if (f.deficit <= 0.05) {
                await MetricsCollector.incrementNearMiss('early_alpha_alert', f.name);
              }
            }
          }
        }
      }

      if (alertType) {
        // Evaluate cooldown: max 1 alert per token every 5 minutes
        const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
        const recentAlert = await Alert.findOne({
          tokenMint: mint,
          createdAt: { $gte: fiveMinutesAgo }
        });

        if (!recentAlert) {
          logger.info(`[ALPHA_SCORE_ENGINE] Alert threshold met for ${token.symbol} (${mint}). Queueing alert (Type: ${alertType}, Score: ${finalScore}).`);
          MetricsCollector.incrementSignalsGenerated();
          
          const alertDoc = new Alert({
            tokenMint: mint,
            alertType,
            scoreSnapshot: {
              alphaScore: finalScore,
              riskScore: rugScore,
              momentumScore: Math.round(combinedPositive),
              buyVelocity: token.buyVelocity || 0,
              smartMoneyCount: smartMoneyCount,
              regimeConfidence,
              marketScore,
              sniperScore,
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

          // Enqueue job to alert worker
          await alertsQueue.add('send-telegram-alert', {
            alertId: alertDoc._id.toString()
          });
        } else {
          logger.debug(`[ALPHA_SCORE_ENGINE] Alert suppressed due to cooldown for ${token.symbol}`);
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
