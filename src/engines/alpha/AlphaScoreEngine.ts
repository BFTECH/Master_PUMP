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
import { MicrostructureAnalyzer } from './MicrostructureAnalyzer';
import DecisionTrace, { ITraceFeatures, ITraceGates, ITraceThresholds, ISnapshot, RejectReason } from '../../models/DecisionTrace';
import { DefiLlamaStub } from '../../providers/DefiLlamaStub';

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

const ORGANIC_GROWTH_CONFIG = {
  scale5m: 5,
  scale15m: 10,
  scale30m: 15
};

export class AlphaScoreEngine {
  private static cachedSolPrice = 150;
  private static lastSolPriceFetch = 0;
  private static isFetchingSolPrice = false;

  private static async getCachedSolPrice(): Promise<number> {
    const now = Date.now();
    if (now - this.lastSolPriceFetch > 60 * 1000 && !this.isFetchingSolPrice) {
      this.isFetchingSolPrice = true;
      DefiLlamaStub.getMarketConditions()
        .then(conditions => {
          if (conditions && conditions.solPriceUsd) {
            this.cachedSolPrice = conditions.solPriceUsd;
            this.lastSolPriceFetch = Date.now();
            logger.info(`[ALPHA_SCORE_ENGINE] SOL price cache updated in background: $${this.cachedSolPrice}`);
          }
        })
        .catch(err => {
          logger.error(`[ALPHA_SCORE_ENGINE] Failed to update SOL price cache: ${err.message}`);
        })
        .finally(() => {
          this.isFetchingSolPrice = false;
        });
    }
    return this.cachedSolPrice;
  }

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
    const startTime = Date.now();
    let alertDocSaved: any = null;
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
       // Smart money lookup is done using optimized gating to prevent selecion bias while avoiding database overhead on raw spam:
      const MIN_BUY_VELOCITY = 2;
      const shouldCheckSmartMoney = (
        ['promising', 'high_conviction_candidate'].includes(token.status || '') ||
        (token.alphaScore || 0) > 8 ||
        (token.holders || 0) > 15 ||
        (token.buyVelocity || 0) > MIN_BUY_VELOCITY
      ) && token.status !== 'dead_early';

      if (shouldCheckSmartMoney && uniqueBuyerWallets.length > 0) {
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

      // --- Phase 1: Reconstructed Quality-Based scoring V6 ---
      // A. Reconstruct balances and compute retainedRatio
      const balances: Record<string, { purchased: number; current: number }> = {};
      for (const t of trades) {
        const wallet = t.wallet;
        if (t.side === 'buy') {
          if (!balances[wallet]) {
            balances[wallet] = { purchased: 0, current: 0 };
          }
          balances[wallet].purchased += t.amountToken;
          balances[wallet].current += t.amountToken;
        } else if (t.side === 'sell') {
          if (balances[wallet]) {
            balances[wallet].current -= t.amountToken;
          }
        }
      }

      let holdersStillHolding = 0;
      const uniqueBuyersList = Object.keys(balances);
      for (const wallet of uniqueBuyersList) {
        const b = balances[wallet];
        const minThreshold = Math.max(b.purchased * 0.25, 10000);
        if (b.current >= minThreshold) {
          holdersStillHolding++;
        }
      }
      const retainedRatio = uniqueBuyersList.length > 0 ? holdersStillHolding / uniqueBuyersList.length : 1.0;

      // Temporal retention buckets
      const getTemporalRetention = (windowMs: number) => {
        const windowStart = new Date(Date.now() - windowMs);
        const buyerFirstBuy: Record<string, Date> = {};
        for (const t of trades) {
          if (t.side === 'buy' && !buyerFirstBuy[t.wallet]) {
            buyerFirstBuy[t.wallet] = t.timestamp;
          }
        }
        const windowBuyers = Object.keys(balances).filter(w => buyerFirstBuy[w] && buyerFirstBuy[w] >= windowStart);
        if (windowBuyers.length === 0) return 1.0;
        let heldCount = 0;
        for (const w of windowBuyers) {
          const b = balances[w];
          const minThreshold = Math.max(b.purchased * 0.25, 10000);
          if (b.current >= minThreshold) {
            heldCount++;
          }
        }
        return heldCount / windowBuyers.length;
      };
      const holderRetention_5m = getTemporalRetention(5 * 60 * 1000);
      const holderRetention_15m = getTemporalRetention(15 * 60 * 1000);
      const holderRetention_30m = getTemporalRetention(30 * 60 * 1000);

      // B. Sell Pressure Sigmoid Penalty
      const sellPressure = totalVol5m > 0 ? sellVolSol / totalVol5m : 0.0;
      
      const SELL_PRESSURE_CENTER = 0.45;
      const SELL_PRESSURE_STEEPNESS = 10;
      const sellPressurePenalty = 1.0 / (1.0 + Math.exp(-(sellPressure - SELL_PRESSURE_CENTER) * SELL_PRESSURE_STEEPNESS));
      const pressureMultiplier = 1.0 - sellPressurePenalty;

      // C. Early Holder Churn & Confidence Dampener
      const launchTime = trades[0]?.timestamp || token.firstSeenAt;
      const endOfFirst15m = new Date(launchTime.getTime() + 15 * 60 * 1000);
      const tradesFirst15m = trades.filter(t => t.timestamp.getTime() <= endOfFirst15m.getTime());
      
      const balancesFirst15m: Record<string, { purchased: number; current: number }> = {};
      for (const t of tradesFirst15m) {
        const wallet = t.wallet;
        if (t.side === 'buy') {
          if (!balancesFirst15m[wallet]) {
            balancesFirst15m[wallet] = { purchased: 0, current: 0 };
          }
          balancesFirst15m[wallet].purchased += t.amountToken;
          balancesFirst15m[wallet].current += t.amountToken;
        } else if (t.side === 'sell') {
          if (balancesFirst15m[wallet]) {
            balancesFirst15m[wallet].current -= t.amountToken;
          }
        }
      }
      
      const walletsEnteredFirst15m = Object.keys(balancesFirst15m).length;
      let walletsExitedFirst15m = 0;
      for (const w of Object.keys(balancesFirst15m)) {
        const b = balancesFirst15m[w];
        const minThreshold = Math.max(b.purchased * 0.25, 10000);
        if (b.current < minThreshold) {
          walletsExitedFirst15m++;
        }
      }
      
      const earlyChurn = walletsExitedFirst15m / Math.max(walletsEnteredFirst15m, 10);
      let churnConfidence = 1.0;
      if (walletsEnteredFirst15m < 10) {
        churnConfidence = 0.7;
      }

      // D. Dev Instant Dump Detector
      const creator = token.creator;
      const endOfFirst10m = new Date(launchTime.getTime() + 10 * 60 * 1000);
      const creatorTrades10m = trades.filter(t => t.wallet === creator && t.timestamp.getTime() <= endOfFirst10m.getTime());
      
      let creatorPurchased = 0;
      let creatorSold = 0;
      for (const t of creatorTrades10m) {
        if (t.side === 'buy') {
          creatorPurchased += t.amountToken;
        } else if (t.side === 'sell') {
          creatorSold += t.amountToken;
        }
      }
      const creatorInitialHolding = creatorPurchased > 0 ? creatorPurchased : 1000000000;
      const devSoldPercent = creatorSold / creatorInitialHolding;
      let isDevInstantDump = false;
      if (creatorPurchased > 0) {
        isDevInstantDump = (creatorSold / creatorPurchased) > 0.5;
      } else {
        isDevInstantDump = creatorSold > 100000000; // 100M tokens
      }

      // Net Holder Growth & Organic Growth (Phase 2)
      const getNetHolderGrowth = (windowMs: number) => {
        const windowStart = nowTime - windowMs;
        const startBalances: Record<string, { purchased: number; current: number }> = {};
        const endBalances: Record<string, { purchased: number; current: number }> = {};

        for (const t of trades) {
          const wallet = t.wallet;
          const isBeforeStart = t.timestamp.getTime() < windowStart;

          if (t.side === 'buy') {
            if (isBeforeStart) {
              if (!startBalances[wallet]) startBalances[wallet] = { purchased: 0, current: 0 };
              startBalances[wallet].purchased += t.amountToken;
              startBalances[wallet].current += t.amountToken;
            }
            if (!endBalances[wallet]) endBalances[wallet] = { purchased: 0, current: 0 };
            endBalances[wallet].purchased += t.amountToken;
            endBalances[wallet].current += t.amountToken;
          } else if (t.side === 'sell') {
            if (isBeforeStart) {
              if (startBalances[wallet]) startBalances[wallet].current -= t.amountToken;
            }
            if (endBalances[wallet]) endBalances[wallet].current -= t.amountToken;
          }
        }

        let newHolders = 0;
        let exitedHolders = 0;

        const holdersAtStart = new Set<string>();
        for (const wallet of Object.keys(startBalances)) {
          const b = startBalances[wallet];
          const minThreshold = Math.max(b.purchased * 0.25, 10000);
          if (b.current >= minThreshold) {
            holdersAtStart.add(wallet);
          }
        }

        for (const wallet of Object.keys(endBalances)) {
          const b = endBalances[wallet];
          const minThreshold = Math.max(b.purchased * 0.25, 10000);
          const isHolderAtEnd = b.current >= minThreshold;

          const wasHolderAtStart = holdersAtStart.has(wallet);

          if (isHolderAtEnd && !wasHolderAtStart) {
            newHolders++;
          } else if (!isHolderAtEnd && wasHolderAtStart) {
            exitedHolders++;
          }
        }

        return newHolders - exitedHolders;
      };

      const netHolderGrowth5m = getNetHolderGrowth(5 * 60 * 1000);
      const netHolderGrowth15m = getNetHolderGrowth(15 * 60 * 1000);
      const netHolderGrowth30m = getNetHolderGrowth(30 * 60 * 1000);

      const g5 = 1 / (1 + Math.exp(-netHolderGrowth5m / ORGANIC_GROWTH_CONFIG.scale5m));
      const g15 = 1 / (1 + Math.exp(-netHolderGrowth15m / ORGANIC_GROWTH_CONFIG.scale15m));
      const g30 = 1 / (1 + Math.exp(-netHolderGrowth30m / ORGANIC_GROWTH_CONFIG.scale30m));

      const organicGrowth = 0.5 * g5 + 0.3 * g15 + 0.2 * g30;
      const devScore = Math.max(0, 1.0 - devSoldPercent);

      // V7 Dev Reputation Model
      let creatorHistoricalSuccess = 0.20; // Default baseline for new creators
      try {
        const totalCreated = await Token.countDocuments({ creator });
        const graduatedCreated = await Token.countDocuments({ creator, status: 'graduated' });
        if (totalCreated > 0) {
          creatorHistoricalSuccess = graduatedCreated / totalCreated;
        }
      } catch (err: any) {
        logger.error(`[ALPHA_SCORE_ENGINE] Error calculating creator historical success: ${err.message}`);
      }

      const creatorHoldingBehavior = isDevInstantDump ? 0.0 : Math.max(0, 1.0 - devSoldPercent);

      let creatorWalletAge = 0.5; // Default baseline
      try {
        const earliestCreatorTrade = await Trade.findOne({ wallet: creator }).sort({ timestamp: 1 }).select('timestamp').lean();
        if (earliestCreatorTrade && earliestCreatorTrade.timestamp) {
          const ageDays = (Date.now() - earliestCreatorTrade.timestamp.getTime()) / (1000 * 60 * 60 * 24);
          creatorWalletAge = Math.min(1.0, ageDays / 30);
        }
      } catch (err: any) {
        logger.error(`[ALPHA_SCORE_ENGINE] Error calculating creator wallet age: ${err.message}`);
      }

      const devTrustScore = 0.50 * creatorHistoricalSuccess + 0.30 * creatorHoldingBehavior + 0.20 * creatorWalletAge;

      // E. final V6 score calculations
      let qualityScore = retainedRatio;
      qualityScore = qualityScore * (1.0 - earlyChurn * churnConfidence);
      if (isDevInstantDump) {
        qualityScore = 0.0;
        token.status = 'rugged';
      }
      
      const sustainabilityScore = (holderRetention_5m + holderRetention_15m + holderRetention_30m) / 3;

      // Classic V6.0 formula (no organic growth)
      const alphaScoreClassic = (
        momentumScore * 0.45 +
        qualityScore * 0.30 +
        sustainabilityScore * 0.25
      ) * pressureMultiplier;

      // Organic V6.0 formula (experimental 20% organic growth)
      const alphaScoreOrganic = (
        momentumScore * 0.40 +
        organicGrowth * 0.20 +
        qualityScore * 0.20 +
        sustainabilityScore * 0.20
      ) * pressureMultiplier;

      const alphaScore = alphaScoreClassic;
      let finalScore01 = alphaScoreClassic;
      let finalScore01Organic = alphaScoreOrganic;

      // Soft Overlap Penalty
      let crossTokenOverlap = 0;
      try {
        crossTokenOverlap = await MicrostructureAnalyzer.calculateCrossTokenOverlap(uniqueBuyerWallets);
      } catch (err: any) {
        logger.error(`[ALPHA_SCORE_ENGINE] Failed to calculate cross-token overlap: ${err.message}`);
      }

      const k_regime = (regimeParams.regime === 'CHOP' || regimeParams.regime === 'MANIPULATION_CHOP' || regimeParams.regime === 'MANIPULATION') ? 3.5 : 1.5;
      
      finalScore01 = finalScore01 * Math.exp(-k_regime * crossTokenOverlap);
      finalScore01 = Math.max(0, Math.min(1.0, finalScore01));

      finalScore01Organic = finalScore01Organic * Math.exp(-k_regime * crossTokenOverlap);
      finalScore01Organic = Math.max(0, Math.min(1.0, finalScore01Organic));

      // V7 Cluster Reputation Overlay
      let clusterQualityScore = 0.20;
      let clusterToxicityScore = 0.35;
      try {
        const { WalletQualityEngine } = require('../reputation/WalletQualityEngine');
        const clusterRep = await WalletQualityEngine.evaluateCluster(uniqueBuyerWallets);
        clusterQualityScore = clusterRep.clusterQualityScore;
        clusterToxicityScore = clusterRep.clusterToxicityScore;
      } catch (err: any) {
        logger.error(`[ALPHA_SCORE_ENGINE] WalletQualityEngine evaluation failed: ${err.message}`);
      }

      // Map clusterQualityScore to [-15, 15] range using a sigmoid (centered around 0.4)
      const clusterTrustScore = (1 / (1 + Math.exp(-(clusterQualityScore - 0.4) * 10)) - 0.5) * 30;
      
      let toxicityPenalty = 0;
      if (clusterToxicityScore > 0.45) {
        toxicityPenalty = (clusterToxicityScore - 0.45) * 50;
      }

      const walletQualityDelta = clusterTrustScore - toxicityPenalty;

      // Apply the V7 reputation overlay
      const finalDelta01 = walletQualityDelta / 100;
      finalScore01 = Math.max(0, Math.min(1.0, finalScore01 + finalDelta01));
      finalScore01Organic = Math.max(0, Math.min(1.0, finalScore01Organic + finalDelta01));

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
      const lowerBoundScoreOrganic = Math.max(0, finalScore01Organic - 1.96 * sigma);

      // ───────────────────────────────────────────────────────────────────────
      // CÁLCULO EN PARALELO (SHADOW SCORING ENGINE V2)
      // ───────────────────────────────────────────────────────────────────────
      const momentumQuality = momentumScore * (1.0 - clusterToxicityScore);

      const alphaScoreNew = (
        momentumQuality * 0.20 + 
        qualityScore * 0.20 + 
        sustainabilityScore * 0.35 + 
        devTrustScore * 0.25
      ) * pressureMultiplier;

      let finalScore01New = alphaScoreNew;
      finalScore01New = finalScore01New * Math.exp(-k_regime * crossTokenOverlap);

      if (walletQualityDelta < 0) {
        finalScore01New += walletQualityDelta / 100;
      }

      if (devTrustScore < 0.15) {
        finalScore01New -= 0.05;
      }
      if (sustainabilityScore < 0.90) {
        finalScore01New -= 0.05;
      }

      finalScore01New = Math.max(0, Math.min(1.0, finalScore01New));
      const lowerBoundScoreNew = Math.max(0, finalScore01New - 0.25 * sigma);
      const finalScoreNew = Math.round(finalScore01New * 100);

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

      // V6.0 Phase 2: persist quality and organic growth metrics
      token.netHolderGrowth5m   = netHolderGrowth5m;
      token.netHolderGrowth15m  = netHolderGrowth15m;
      token.netHolderGrowth30m  = netHolderGrowth30m;
      token.organicGrowth       = organicGrowth;
      token.retentionRatio      = retainedRatio;
      token.sellPressure        = sellPressure;
      token.earlyChurn          = earlyChurn;
      token.devBehaviorScore    = devScore;
      token.devTrustScore       = devTrustScore;
      token.clusterTrustScore   = walletQualityDelta;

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
      // ── Emission-Only Age Gate (Phase 2) ──────────────────────────────────
      const MIN_EVALUATION_AGE_MS = 180 * 1000; // Baseline: 180 seconds (3 minutes)
      const ageMs = Date.now() - (token.firstSeenAt || token.lastUpdatedAt || new Date()).getTime();
      const isAgeValid = ageMs >= MIN_EVALUATION_AGE_MS;

      const solPriceUsd = await AlphaScoreEngine.getCachedSolPrice();
      const tokenLiquiditySol = (token.liquidity || 0) / solPriceUsd; // Normalize USD liquidity using cached SOL price

      const meetsHcExcludingAge =
        !absolutelyBlockHC &&               // Global hard constraint: riskScore > 0.6 → never HC
        lowerBoundScore >= hcThreshold &&
        momentumScore >= 0.35 &&            // Baseline momentum gate
        tokenLiquiditySol >= 5.0 &&         // Baseline liquidity gate (5.0 SOL)
        riskScore <= 0.50 &&
        instantReversalCount === 0 &&
        walletDispersionSlope > 0;

      const meetsHighConviction = isAgeValid && meetsHcExcludingAge;

      const meetsEaExcludingAge =
        !meetsHighConviction &&              // Don't double-emit
        finalScore01 >= eaThreshold &&
        momentumScore >= 0.20 &&            // Baseline momentum gate for EA
        tokenLiquiditySol >= 2.0 &&         // Baseline liquidity gate for EA (2.0 SOL)
        riskScore <= 0.55 &&
        instantReversalCount === 0 &&
        walletDispersionSlope > 0;

      const meetsEarlyAlpha = isAgeValid && meetsEaExcludingAge;

      // ── SHADOW_V2 gates (Optimizado Sombra V2) ──
      // Dynamic maxEntryMarketCap (fallback to 20,000 if not defined globally)
      const maxEntryMarketCap = (global as any).maxEntryMarketCap ?? 20000;
      const mcFloorNew = (token.marketcap || 0) <= maxEntryMarketCap;

      const meetsHcNewExcludingAge =
        !absolutelyBlockHC &&
        lowerBoundScoreNew >= (regimeParams.thresholdHighConviction ?? 0.40) &&
        momentumScore >= 0.20 &&
        devTrustScore >= 0.15 &&
        mcFloorNew &&
        riskScore <= 0.50 &&
        instantReversalCount === 0 &&
        walletDispersionSlope > 0;

      const meetsHcNew = isAgeValid && meetsHcNewExcludingAge;

      const meetsEaNewExcludingAge =
        !meetsHcNew &&
        finalScore01New >= (EA_THRESHOLD_BY_REGIME[regime] ?? 0.30) &&
        momentumScore >= 0.15 &&
        devTrustScore >= 0.15 &&
        mcFloorNew &&
        riskScore <= 0.55 &&
        instantReversalCount === 0 &&
        walletDispersionSlope > 0;

      const meetsEaNew = isAgeValid && meetsEaNewExcludingAge;

      if (!isAgeValid && (meetsHcExcludingAge || meetsEaExcludingAge)) {
        logger.debug(
          `[AGE_GATE] Token ${token.symbol} (${mint}) would trigger alert but is too young: ` +
          `age=${(ageMs / 60000).toFixed(1)}m. Blocked from emitting alert until >= 3m.`
        );
      }

      // Log failure reasons if the token does not meet High Conviction requirements
      if (!meetsHighConviction) {
        const hcReasons: string[] = [];
        if (!isAgeValid) {
          hcReasons.push(`tooYoung (${(ageMs / 1000).toFixed(1)}s < 180s)`);
        }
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
        if (!isAgeValid) {
          eaReasons.push(`tooYoung (${(ageMs / 1000).toFixed(1)}s < 180s)`);
        }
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

      const legacyDecision: 'high_conviction' | 'early_alpha' | 'none' = meetsHighConviction ? 'high_conviction' : (meetsEarlyAlpha ? 'early_alpha' : 'none');
      const shadowDecision: 'shadow_high_conviction' | 'shadow_early_alpha' | 'none' = meetsHcNew ? 'shadow_high_conviction' : (meetsEaNew ? 'shadow_early_alpha' : 'none');

      const currentSignalGenerated: 'none' | 'early' | 'high' = legacyDecision === 'high_conviction' ? 'high' : (legacyDecision === 'early_alpha' ? 'early' : 'none');

      if (legacyDecision !== 'none' || shadowDecision !== 'none') {
        const isShadow = legacyDecision === 'none';
        const finalAlertType = !isShadow 
          ? legacyDecision 
          : (shadowDecision === 'shadow_high_conviction' ? 'shadow_high_conviction' as any : 'shadow_early_alpha' as any);
        const finalEngineName = isShadow ? 'shadow_v2' : 'legacy';

        // ── Per-token cooldown: max 1 alert per token per 5 minutes ──────────
        const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
        const recentAlert = await Alert.findOne({
          tokenMint: mint,
          isShadow,
          createdAt: { $gte: fiveMinutesAgo }
        });

        if (!recentAlert) {
          // ── Daily throttle check (Only for real/legacy signals) ──────────────────────────
          let throttleAllowed = true;
          if (!isShadow) {
            throttleAllowed = await SignalThrottler.canEmit(mint, finalScore01, finalAlertType);
          }

          if (throttleAllowed) {
            let committed = true;
            if (!isShadow) {
              committed = await SignalThrottler.commit(mint, finalScore01, token.symbol || mint.slice(0, 6), finalAlertType);
            }

            if (committed) {
              if (!isShadow) {
                logger.info(
                  `[ALPHA_SCORE_ENGINE] 🔔 Alert EMITTED | ${token.symbol} | type=${finalAlertType} | ` +
                  `score=${finalScore01.toFixed(3)} momentum=${momentumScore.toFixed(3)} risk=${riskScore.toFixed(3)} | ` +
                  `regime=${regime}`
                );
                MetricsCollector.incrementSignalsGenerated();
              } else {
                logger.info(
                  `[SHADOW_ENGINE] 👻 Shadow Alert Triggered | ${token.symbol} | type=${shadowDecision} | ` +
                  `scoreNew=${finalScoreNew} scoreOld=${finalScore} | MC=${token.marketcap}`
                );
              }

              const alertDoc = new Alert({
                tokenMint: mint,
                alertType: finalAlertType,
                scoreSnapshot: {
                  alphaScore:       isShadow ? finalScoreNew : finalScore,
                  riskScore:        rugScore,
                  momentumScore:    Math.round(momentumScore * 100),
                  buyVelocity:      token.buyVelocity || 0,
                  smartMoneyCount,
                  regimeConfidence: regimeParams.infoScoreInferred ?? 1.0,
                  marketScore:      Math.round((isShadow ? alphaScoreNew : alphaScore) * 100),
                  sniperScore:      Math.round(riskScore * 100),
                },
                marketcapAtAlert: token.marketcap || 0,
                telegramSent: false,
                createdAt: new Date(),
                ttpEstimated: TTP,
                
                // NUEVOS CAMPOS SHADOW E HIGIENE EXPERIMENTAL
                isShadow,
                engineVersion: isShadow ? 'shadow_v2' : 'legacy',
                engineName: finalEngineName,
                legacyScore: finalScore,
                shadowScore: finalScoreNew,
                legacyDecision,
                shadowDecision
              });
              await alertDoc.save();
              alertDocSaved = alertDoc;

              // ── Feature Attribution Logging & Persistent Save (Phase 2) ──
              logger.info(
                `[FEATURE_ATTRIBUTION] ` +
                JSON.stringify({
                  mint,
                  alphaVersion: isShadow ? 'ShadowV2' : 'V6',
                  tokenAgeMin: Number((ageMs / 60000).toFixed(1)),
                  momentumScore: Number(momentumScore.toFixed(3)),
                  qualityScore: Number(qualityScore.toFixed(3)),
                  sustainabilityScore: Number(sustainabilityScore.toFixed(3)),
                  retention: Number(retainedRatio.toFixed(3)),
                  sellPressure: Number(sellPressure.toFixed(3)),
                  churn: Number(earlyChurn.toFixed(3)),
                  organicGrowth: Number(organicGrowth.toFixed(3)),
                  devScore: Number(devScore.toFixed(3)),
                  smartMoneyCount,
                  finalScore: Number((isShadow ? finalScore01New : finalScore01).toFixed(3)),
                  alertType: finalAlertType
                })
              );

              try {
                const FeatureSnapshot = require('../../models/FeatureSnapshot').default;
                const { MomentumV2Engine } = require('./MomentumV2Engine');
                const v2Features = await MomentumV2Engine.calculate(token, trades, new Date());

                const featureSnap = new FeatureSnapshot({
                  mint,
                  alertId: alertDoc._id,
                  timestamp: new Date(),
                  finalScore: isShadow ? finalScoreNew : finalScore,
                  alertType: finalAlertType,
                  features: {
                    momentumScore,
                    qualityScore,
                    sustainabilityScore,
                    retention: retainedRatio,
                    sellPressure,
                    churn: earlyChurn,
                    organicGrowth,
                    devScore,
                    smartMoneyCount,
                    devTrustScore,
                    clusterTrustScore: walletQualityDelta,
                    // Momentum V2 features
                    ...v2Features
                  }
                });
                await featureSnap.save();
                logger.info(`[ALPHA_SCORE_ENGINE] Feature snapshot persisted for alert ${alertDoc._id} (including Momentum V2 features)`);
              } catch (snapErr: any) {
                logger.error(`[ALPHA_SCORE_ENGINE] Failed to save FeatureSnapshot: ${snapErr.message}`);
              }

              if (!isShadow) {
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
                logger.info(`[SHADOW_ENGINE] Skipping trade execution and Telegram queue for shadow alert ${alertDoc._id}`);
              }
            }
          } else {
            logger.info(`[ALPHA_SCORE_ENGINE] [THROTTLE_DISCARD] Alert for ${token.symbol} (${mint}) of type ${finalAlertType} was throttled (daily cap reached and score did not beat worst ranking)`);
          }
        } else {
          logger.info(`[ALPHA_SCORE_ENGINE] [COOLDOWN_SUPPRESS] Alert for ${token.symbol} (${mint}) of type ${finalAlertType} suppressed due to 5-minute cooldown`);
          MetricsCollector.incrementSignalsCooldown();
        }
      }

      // ── EVALUAR CONFIGURACIONES SOMBRA EXPERIMENTALES (A, B, C1, C2, D) ──
      const shadowConfigs = [
        { name: 'A', age: 45 * 1000, liquidity: 1.5, momentum: 0.35 },
        { name: 'B', age: 90 * 1000, liquidity: 2.5, momentum: 0.35 },
        { name: 'C1', age: 75 * 1000, liquidity: 1.5, momentum: 0.20 },
        { name: 'C2', age: 75 * 1000, liquidity: 1.5, momentum: 0.20 },
        { name: 'D', age: 180 * 1000, liquidity: 5.0, momentum: 0.35 }
      ];

      const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
      for (const configOpt of shadowConfigs) {
        const isAgeValidConf = ageMs >= configOpt.age;
        const isLiquidityValidConf = tokenLiquiditySol >= configOpt.liquidity;
        const isMomentumValidConf = momentumScore >= configOpt.momentum;

        const currentScore01 = configOpt.name === 'C2' ? finalScore01Organic : finalScore01;
        const currentLowerBound = configOpt.name === 'C2' ? lowerBoundScoreOrganic : lowerBoundScore;

        const meetsHcConf =
          !absolutelyBlockHC &&
          currentLowerBound >= hcThreshold &&
          isMomentumValidConf &&
          isLiquidityValidConf &&
          riskScore <= 0.50 &&
          instantReversalCount === 0 &&
          walletDispersionSlope > 0 &&
          isAgeValidConf;

        const minEaLiq = configOpt.name === 'D' ? 2.0 : 1.0;
        const meetsEaConf =
          !meetsHcConf &&
          currentScore01 >= eaThreshold &&
          momentumScore >= 0.20 &&
          tokenLiquiditySol >= minEaLiq &&
          riskScore <= 0.55 &&
          instantReversalCount === 0 &&
          walletDispersionSlope > 0 &&
          isAgeValidConf &&
          isLiquidityValidConf;

        if (meetsHcConf || meetsEaConf) {
          const recentConfAlert = await Alert.findOne({
            tokenMint: mint,
            isShadow: true,
            shadowConfiguration: configOpt.name as any,
            createdAt: { $gte: fiveMinutesAgo }
          });

          if (!recentConfAlert) {
            const confAlertType = meetsHcConf ? 'shadow_high_conviction' : 'shadow_early_alpha';
            const alertDoc = new Alert({
              tokenMint: mint,
              alertType: confAlertType as any,
              scoreSnapshot: {
                alphaScore:       Math.round(currentScore01 * 100),
                riskScore:        rugScore,
                momentumScore:    Math.round(momentumScore * 100),
                buyVelocity:      token.buyVelocity || 0,
                smartMoneyCount,
                regimeConfidence: regimeParams.infoScoreInferred ?? 1.0,
                marketScore:      Math.round((configOpt.name === 'C2' ? alphaScoreOrganic : alphaScoreClassic) * 100),
                sniperScore:      Math.round(riskScore * 100),
              },
              marketcapAtAlert: token.marketcap || 0,
              telegramSent: false,
              createdAt: new Date(),
              ttpEstimated: TTP,
              isShadow: true,
              engineVersion: 'shadow_v2',
              engineName: 'shadow_v2',
              legacyScore: finalScore,
              shadowScore: Math.round(currentScore01 * 100),
              legacyDecision,
              shadowDecision: meetsHcConf ? 'shadow_high_conviction' as any : 'shadow_early_alpha' as any,
              shadowConfiguration: configOpt.name as any
            });
            await alertDoc.save();
            logger.info(`[SHADOW_ENGINE] 👻 Shadow Configuration ${configOpt.name} Alert Saved | ${token.symbol} | type=${confAlertType}`);
          }
        }
      }

      // Evaluate reject reasons
      const rejectReasons: RejectReason[] = [];
      if (absolutelyBlockHC || riskScore > 0.50 || instantReversalCount !== 0) {
        rejectReasons.push(RejectReason.RUG_RISK);
      }
      if (lowerBoundScore < hcThreshold) {
        rejectReasons.push(RejectReason.LOW_ALPHA);
      }
      if (momentumScore < 0.35) {
        rejectReasons.push(RejectReason.LOW_MOMENTUM);
      }
      if (walletDispersionSlope <= 0) {
        rejectReasons.push(RejectReason.BAD_DISTRIBUTION);
      }
      if (!isAgeValid) {
        rejectReasons.push(RejectReason.AGE_TOO_HIGH);
      }
      if (token.liquidity && token.liquidity < 10) {
        rejectReasons.push(RejectReason.LOW_LIQUIDITY);
      }

      try {
        const macroMetrics = await MarketRegimeManager.getActiveMetrics().catch(() => ({
          crossTokenCorrelation: 0,
          lateFpr: 0,
          walletOverlap: 0,
          marketMomentum: 0,
          volumeTrend: 0
        }));

        const features: ITraceFeatures = {
          walletScore: walletQuality || 0,
          qualityScore: qualityScore || 0,
          momentumScore: momentumScore || 0,
          socialScore: socialFlow || 0,
          liquidityScore: token.liquidity ? Math.min(1.0, token.liquidity / 100) : 0,
          distributionScore: WalletDiversity || 0,
          marketCapScore: token.marketcap > 0 ? Math.min(1.0, Math.max(0, Math.log10(token.marketcap / 5000) / 3)) : 0
        };

        const gates: ITraceGates = {
          momentumPassed: momentumScore >= 0.35,
          walletPassed: walletDispersionSlope > 0,
          rugPassed: riskScore <= 0.50 && !absolutelyBlockHC,
          liquidityPassed: (!bd || !bd.fakeLiquidity || bd.fakeLiquidity < 1.0) && (token.liquidity !== undefined && token.liquidity >= 5.0)
        };

        const thresholds: ITraceThresholds = {
          earlyThreshold: eaThreshold,
          hcThreshold: hcThreshold
        };

        const currentSnapshot: ISnapshot = {
          rawScore: Math.round(alphaScore * 100),
          finalScore: finalScore,
          timestamp: new Date(),
          features,
          gates,
          thresholds,
          regime,
          rejectReasons
        };

        const analysisLatencyMs = Date.now() - startTime;

        let trace = await DecisionTrace.findOne({ token: mint });
        if (!trace) {
          trace = new DecisionTrace({
            token: mint,
            timestamp: new Date(),
            needsRoiResolution: true,
            first: currentSnapshot,
            best: currentSnapshot,
            last: currentSnapshot,
            firstSignalGenerated: currentSignalGenerated,
            highestSignalReached: currentSignalGenerated,
            marketcapAtDecision: token.marketcap || 0,
            tokenAgeAtDecisionMs: ageMs,
            liquidityAtDecision: token.liquidity || 0,
            uniqueBuyersAtDecision: uniqueBuyerWallets.length,
            crossTokenCorrelation: macroMetrics.crossTokenCorrelation || 0,
            lateFpr: macroMetrics.lateFpr || 0,
            walletOverlap: macroMetrics.walletOverlap || 0,
            marketMomentum: macroMetrics.marketMomentum || 0,
            riskGamma: sysConfig.riskGamma ?? 2.0,
            rugProbability: rugScore,
            riskTier: rugScore > 75 ? 'HIGH' : (rugScore > 40 ? 'MEDIUM' : 'LOW'),
            analysisLatencyMs,
            ageAtBestScoreMs: 0
          });

          if (currentSignalGenerated !== 'none') {
            trace.timeToFirstAlertMs = Date.now() - (token.firstSeenAt || new Date()).getTime();
            if (currentSignalGenerated === 'high') {
              trace.timeToHighConvictionMs = trace.timeToFirstAlertMs;
            }
            if (alertDocSaved) {
              trace.alertId = alertDocSaved._id;
            }
          }
          await trace.save();
        } else {
          // Update last state
          trace.last = currentSnapshot;

          // Update best state if current finalScore is greater than previous best
          if (finalScore > trace.best.finalScore) {
            trace.best = currentSnapshot;
            trace.marketcapAtDecision = token.marketcap || 0;
            trace.tokenAgeAtDecisionMs = ageMs;
            trace.liquidityAtDecision = token.liquidity || 0;
            trace.uniqueBuyersAtDecision = uniqueBuyerWallets.length;
            trace.crossTokenCorrelation = macroMetrics.crossTokenCorrelation || 0;
            trace.lateFpr = macroMetrics.lateFpr || 0;
            trace.walletOverlap = macroMetrics.walletOverlap || 0;
            trace.marketMomentum = macroMetrics.marketMomentum || 0;
            trace.riskGamma = sysConfig.riskGamma ?? 2.0;
            trace.rugProbability = rugScore;
            trace.riskTier = rugScore > 75 ? 'HIGH' : (rugScore > 40 ? 'MEDIUM' : 'LOW');
            trace.ageAtBestScoreMs = Date.now() - trace.first.timestamp.getTime();
          }

          // Update signals tracking
          if (currentSignalGenerated !== 'none') {
            if (trace.firstSignalGenerated === 'none') {
              trace.firstSignalGenerated = currentSignalGenerated;
            }

            const currentTier = currentSignalGenerated === 'high' ? 2 : (currentSignalGenerated === 'early' ? 1 : 0);
            const highestTier = trace.highestSignalReached === 'high' ? 2 : (trace.highestSignalReached === 'early' ? 1 : 0);

            if (currentTier > highestTier) {
              trace.highestSignalReached = currentSignalGenerated;
            }

            if (!trace.timeToFirstAlertMs) {
              trace.timeToFirstAlertMs = Date.now() - trace.first.timestamp.getTime();
            }
            if (currentSignalGenerated === 'high' && !trace.timeToHighConvictionMs) {
              trace.timeToHighConvictionMs = Date.now() - trace.first.timestamp.getTime();
            }
            if (alertDocSaved) {
              trace.alertId = alertDocSaved._id;
            }
          }
          await trace.save();
        }
      } catch (traceErr: any) {
        logger.error(`[ALPHA_SCORE_ENGINE] Failed to persist DecisionTrace: ${traceErr.message}`);
      }

      return finalScore;
    } catch (error: any) {
      logger.error(`[ALPHA_SCORE_ENGINE] Error calculating score for ${mint}:`, error.message);
      return null;
    }
  }
}
