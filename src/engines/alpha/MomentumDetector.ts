import Trade from '../../models/Trade';
import { IToken } from '../../models/Token';
import { EntropyLayer } from './EntropyLayer';
import { logger } from '../../shared/logger';

export interface MomentumDetectorResult {
  momentumScore: number; // ∈ [0,1]
  components: {
    relativeVolume: number;    // Δvol / baseline — how anomalous is this activity?
    tradingSpeed: number;      // tx/sec normalized (buyVelocity log-scale)
    priceAcceleration: number; // tanh(momentum raw) — direction + force
    liquidityInflow: number;   // net buy pressure over sell pressure
    walletBurst: number;       // unique buyer growth log-normalized
  };
}

/**
 * CAPA 1 — MOMENTUM DETECTION
 *
 * Detects explosive initial market activity WITHOUT judging quality.
 * No holder gates. No security filters. No early returns.
 * Only measures raw market energy.
 *
 * Output: momentumScore ∈ [0,1]
 */
export class MomentumDetector {
  // Weights must sum to 1.0
  private static readonly W_REL_VOL        = 0.30;
  private static readonly W_TRADING_SPEED  = 0.25;
  private static readonly W_PRICE_ACCEL    = 0.20;
  private static readonly W_LIQ_INFLOW     = 0.15;
  private static readonly W_WALLET_BURST   = 0.10;

  // Normalization constants
  private static readonly BUY_VELOCITY_SATURATION = 50;  // tx/interval for full score
  private static readonly UNIQUE_BUYERS_SATURATION = 80; // buyers for full log score
  private static readonly RECENT_WINDOW_MS         = 5 * 60 * 1000; // 5 min

  /**
   * Calculate Capa 1 momentum score from raw token activity.
   * Never blocks, never returns early — all paths produce a score.
   */
  public static async calculate(token: IToken, trades: any[]): Promise<MomentumDetectorResult> {
    const nowTime = Date.now();
    const mint = token.mint;

    // ── 1. Relative Volume (Surprise-based via EntropyLayer Welford stats) ───
    // How anomalous is the current volume vs historical baseline?
    let relativeVolume = 0;
    try {
      const recentTrades = trades.filter(
        t => nowTime - t.timestamp.getTime() <= this.RECENT_WINDOW_MS
      );
      const currentVol = recentTrades.reduce((s, t) => s + t.amountSol, 0);
      const rawSurprise = await EntropyLayer.updateAndGetSurprise(
        `vol_${mint}`,
        currentVol,
        500
      );
      // Surprise in std-dev units: 0 = normal, 3+ = very anomalous
      // Normalize: 0 → 0, 4 sigma → 1.0
      relativeVolume = Math.min(1.0, rawSurprise / 4.0);
    } catch (err: any) {
      logger.warn(`[MOMENTUM_DETECTOR] relativeVolume calc failed for ${mint}: ${err.message}`);
      relativeVolume = 0;
    }

    // ── 2. Trading Speed (buy velocity log-normalized) ────────────────────────
    // Log scale avoids over-rewarding hyper-velocity (common in wash trading)
    const tradingSpeed = Math.min(
      1.0,
      Math.log(1 + (token.buyVelocity || 0)) / Math.log(1 + this.BUY_VELOCITY_SATURATION)
    );

    // ── 3. Price Acceleration (hyperbolic tangent of raw momentum) ────────────
    // tanh is bounded [0,1] after shift, smoothly caps extreme values
    const rawMomentum = token.momentum || 0;
    const priceAcceleration = Math.max(0, Math.min(1.0, Math.tanh(0.3 * rawMomentum)));

    // ── 4. Liquidity Inflow (net buy pressure in recent window) ──────────────
    const recentTrades5m = trades.filter(
      t => nowTime - t.timestamp.getTime() <= this.RECENT_WINDOW_MS
    );
    let buyVolSol = 0;
    let sellVolSol = 0;
    for (const t of recentTrades5m) {
      if (t.side === 'buy') buyVolSol += t.amountSol;
      else sellVolSol += t.amountSol;
    }
    const totalVol = buyVolSol + sellVolSol;
    // buyPressure: 0.5 = balanced, 1.0 = all buys, 0.0 = all sells
    const buyPressure = totalVol > 0 ? buyVolSol / totalVol : 0.5;
    // Scale to [0,1] — pure sell pressure (0.0) → 0, pure buy → 1
    const liquidityInflow = buyPressure;

    // ── 5. Wallet Activity Burst (unique buyer growth, log-normalized) ────────
    // Measures breadth of participation — distributed activity vs single whale. Exclude quick scalpers (balance <= 0.01).
    const balances: Record<string, number> = {};
    for (const t of trades) {
      if (!balances[t.wallet]) balances[t.wallet] = 0;
      if (t.side === 'buy') {
        balances[t.wallet] += t.amountToken;
      } else {
        balances[t.wallet] -= t.amountToken;
      }
    }
    const uniqueBuyers = Object.keys(balances).filter(w => balances[w] > 0.01).length;
    const walletBurst = Math.min(
      1.0,
      Math.log(1 + uniqueBuyers) / Math.log(1 + this.UNIQUE_BUYERS_SATURATION)
    );

    // ── Composite momentumScore ───────────────────────────────────────────────
    const momentumScore = Math.max(0, Math.min(1.0,
      this.W_REL_VOL        * relativeVolume +
      this.W_TRADING_SPEED  * tradingSpeed +
      this.W_PRICE_ACCEL    * priceAcceleration +
      this.W_LIQ_INFLOW     * liquidityInflow +
      this.W_WALLET_BURST   * walletBurst
    ));

    logger.debug(
      `[MOMENTUM_DETECTOR] ${token.symbol} | ` +
      `score=${momentumScore.toFixed(3)} | ` +
      `relVol=${relativeVolume.toFixed(3)} spd=${tradingSpeed.toFixed(3)} ` +
      `accel=${priceAcceleration.toFixed(3)} inflow=${liquidityInflow.toFixed(3)} ` +
      `burst=${walletBurst.toFixed(3)}`
    );

    return {
      momentumScore,
      components: {
        relativeVolume,
        tradingSpeed,
        priceAcceleration,
        liquidityInflow,
        walletBurst,
      },
    };
  }
}
