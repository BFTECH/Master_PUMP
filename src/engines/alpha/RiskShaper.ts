import { IToken } from '../../models/Token';
import { logger } from '../../shared/logger';

export interface RiskShaperResult {
  riskScore: number; // ∈ [0,1] — higher = more dangerous, penalizes finalScore
  components: {
    holderRisk: number;        // low holder count → high risk
    concentrationRisk: number; // top wallet HHI → high risk
    liquidityRisk: number;     // shallow liquidity depth → high risk
    ageRisk: number;           // very new tokens → high risk
    volatilityRisk: number;    // instant buy-sell reversals → high risk
  };
}

/**
 * CAPA 2 — RISK SHAPING
 *
 * Models the probability of manipulation or structural fragility.
 * Produces a soft penalty score — NO blocking, NO early returns.
 * Everything is penalization weight. riskScore ∈ [0,1].
 *
 * riskScore = weightedSum(
 *   holderRisk, concentrationRisk, liquidityRisk, ageRisk, volatilityRisk
 * )
 *
 * The riskScore is then applied in Capa 3 as:
 *   finalScore = alphaScore * (1 - riskScore)
 */
export class RiskShaper {
  // Weights must sum to 1.0
  private static readonly W_HOLDER        = 0.15;
  private static readonly W_CONCENTRATION = 0.35;
  private static readonly W_LIQUIDITY     = 0.20;
  private static readonly W_AGE           = 0.10;
  private static readonly W_VOLATILITY    = 0.20;

  // Thresholds (soft, all produce gradual penalties)
  private static readonly HOLDER_SAFE_THRESHOLD    = 100;  // 100+ holders → no penalty
  private static readonly LIQUIDITY_SAFE_THRESHOLD = 50;   // $50K liquidity → no penalty (SOL units)
  private static readonly AGE_SAFE_MS              = 10 * 60 * 1000; // 10 min → fully trusted

  /**
   * Calculate Capa 2 risk shaping score.
   * Takes the already-computed riskBreakdown from RiskEngine + raw token fields.
   * Never blocks — always returns a score ∈ [0,1].
   */
  public static async calculate(
    token: IToken,
    trades: any[],
    instantReversalCount: number
  ): Promise<RiskShaperResult> {
    const mint = token.mint;

    // ── 1. Holder Risk ────────────────────────────────────────────────────────
    // Very few holders = likely snipers/bundlers only = high manipulation risk.
    // Uses a soft sigmoid to avoid binary cliffs.
    // Asymptote: 0 holders → risk=1.0, 100+ holders → risk≈0.0
    const holders = token.holders || 0;
    const holderRisk = Math.max(0, Math.min(1.0,
      1.0 - (Math.log(1 + holders) / Math.log(1 + this.HOLDER_SAFE_THRESHOLD))
    ));

    // ── 2. Concentration Risk (Herfindahl-Hirschman Index on recent trades) ──
    // High HHI = one or a few wallets dominate = manipulation signal.
    // Also absorbs bundledSupply and creatorConcentration from RiskEngine.
    const nowTime = Date.now();
    const recentWindowMs = 5 * 60 * 1000;
    const recentTrades = trades.filter(
      t => nowTime - t.timestamp.getTime() <= recentWindowMs
    );

    let hhi = 0;
    if (recentTrades.length > 0) {
      const walletVols = new Map<string, number>();
      let totalVolInWindow = 0;
      for (const t of recentTrades) {
        walletVols.set(t.wallet, (walletVols.get(t.wallet) || 0) + t.amountSol);
        totalVolInWindow += t.amountSol;
      }
      if (totalVolInWindow > 0) {
        for (const vol of walletVols.values()) {
          const share = vol / totalVolInWindow;
          hhi += share * share;
        }
      }
    }

    // Blend HHI with RiskEngine breakdown (bundledSupply, creatorConcentration)
    const bd = token.riskBreakdown || {};
    const bundledFactor    = bd.bundledSupply       || 0; // already ∈ [0,1]
    const creatorFactor    = bd.creatorConcentration || 0;
    const sniperFactor     = bd.sniperOnlyActivity  || 0;
    const sameFundingFactor = bd.sameFundingWallets || 0;

    // Weighted blend: raw HHI + detector signals
    const concentrationRisk = Math.min(1.0,
      0.30 * hhi +
      0.25 * bundledFactor +
      0.15 * creatorFactor +
      0.10 * sniperFactor +
      0.20 * sameFundingFactor
    );

    // ── 3. Liquidity Risk ─────────────────────────────────────────────────────
    // Shallow liquidity = price is easy to move = fragile structure.
    // Uses log normalization capped at LIQUIDITY_SAFE_THRESHOLD (in SOL).
    const liquidity = token.liquidity || 0;
    const fakeLiquidityPenalty = bd.fakeLiquidity || 0;
    const rawLiqRisk = Math.max(0, Math.min(1.0,
      1.0 - (Math.log(1 + liquidity) / Math.log(1 + this.LIQUIDITY_SAFE_THRESHOLD))
    ));
    // Blend: raw shallow liquidity + fake liquidity detector
    const liquidityRisk = Math.min(1.0, 0.70 * rawLiqRisk + 0.30 * fakeLiquidityPenalty);

    // ── 4. Age Risk ───────────────────────────────────────────────────────────
    // Very new tokens = no track record = high structural uncertainty.
    // Also absorbs recycledDeployer signal (pre-existing bad history).
    const ageMs = Date.now() - token.firstSeenAt.getTime();
    const recycledPenalty = bd.recycledDeployer || 0;
    // Raw age risk: 0ms → 1.0, AGE_SAFE_MS+ → 0.0
    const rawAgeRisk = Math.max(0, Math.min(1.0,
      1.0 - (ageMs / this.AGE_SAFE_MS)
    ));
    // Recycled deployer is a permanent structural risk, not age-dependent
    const ageRisk = Math.min(1.0, 0.70 * rawAgeRisk + 0.30 * recycledPenalty);

    // ── 5. Volatility / Manipulation Risk ─────────────────────────────────────
    // Instant reversals (buy-then-sell in <120s) are the clearest signal
    // of sniper manipulation or wash trading.
    const totalTradingWallets = new Set(trades.map(t => t.wallet)).size;
    const instantReversalRatio = totalTradingWallets > 0
      ? instantReversalCount / totalTradingWallets
      : 0;

    // Also absorb wash trading and instant dump detectors
    const washFactor    = bd.washTrading   || 0;
    const dumpFactor    = bd.instantDumps  || 0;
    const fakeMomFactor = bd.fakeMomentum  || 0;

    const volatilityRisk = Math.min(1.0,
      0.40 * instantReversalRatio +
      0.25 * washFactor +
      0.20 * dumpFactor +
      0.15 * fakeMomFactor
    );

    // ── Composite riskScore ───────────────────────────────────────────────────
    const riskScore = Math.max(0, Math.min(1.0,
      this.W_HOLDER        * holderRisk +
      this.W_CONCENTRATION * concentrationRisk +
      this.W_LIQUIDITY     * liquidityRisk +
      this.W_AGE           * ageRisk +
      this.W_VOLATILITY    * volatilityRisk
    ));

    logger.debug(
      `[RISK_SHAPER] ${token.symbol} | ` +
      `riskScore=${riskScore.toFixed(3)} | ` +
      `holder=${holderRisk.toFixed(3)} conc=${concentrationRisk.toFixed(3)} ` +
      `liq=${liquidityRisk.toFixed(3)} age=${ageRisk.toFixed(3)} ` +
      `vol=${volatilityRisk.toFixed(3)}`
    );

    return {
      riskScore,
      components: {
        holderRisk,
        concentrationRisk,
        liquidityRisk,
        ageRisk,
        volatilityRisk,
      },
    };
  }
}
