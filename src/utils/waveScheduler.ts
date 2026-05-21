import { WalletAllocation } from './allocationEngine';

// ─── TYPES ────────────────────────────────────────────────────────────────────
export interface Wave {
  index: number;
  allocations: WalletAllocation[];
  delayMsBeforeWave: number;
}

// ─── CONSTANTS ────────────────────────────────────────────────────────────────
/**
 * Pump.fun Bonding Curve Optimization:
 * Wave size = 1 wallet per wave to prevent self-price-impact.
 * On a bonding curve, each buy pushes the price up for the next buyer.
 * Sending 3 wallets simultaneously means wallets 2 and 3 pay artificially
 * inflated prices caused by wallet 1's own purchase.
 * Sequential execution (size=1) ensures each wallet gets an honest JIT quote.
 */
const DEFAULT_WAVE_SIZE = 1;

// Adaptive delay ranges in ms
// Pump.fun bonding curve needs slightly wider spacing to let the curve
// state propagate across RPC nodes before the next wallet quotes.
const DELAY_HEALTHY_MIN_MS  = 2000;
const DELAY_HEALTHY_MAX_MS  = 4000;
const DELAY_DEGRADED_MIN_MS = 6000;
const DELAY_DEGRADED_MAX_MS = 12000;

// ─── MAIN ─────────────────────────────────────────────────────────────────────

/**
 * Splits allocations into waves and assigns adaptive pre-wave delays based on
 * current RPC health state.
 *
 * Pump.fun Strategy: Each wallet is its own wave (waveSize=1) to avoid
 * self-inflating the bonding curve price with parallel buys.
 * Allocations are executed IN ORDER — the first wallet (with the largest
 * budget in exponential mode) buys at the cheapest bonding curve price.
 *
 * @param allocations  Ordered list of wallet allocations
 * @param rpcHealthy   True when RPC latency < 2000ms AND errors429 < 3
 * @param waveSize     Number of wallets per wave (default: 1 for Pump.fun)
 */
export function buildWaves(
  allocations: WalletAllocation[],
  rpcHealthy: boolean,
  waveSize = DEFAULT_WAVE_SIZE
): Wave[] {
  const waves: Wave[] = [];
  const minDelay = rpcHealthy ? DELAY_HEALTHY_MIN_MS  : DELAY_DEGRADED_MIN_MS;
  const maxDelay = rpcHealthy ? DELAY_HEALTHY_MAX_MS  : DELAY_DEGRADED_MAX_MS;

  for (let i = 0; i < allocations.length; i += waveSize) {
    const slice = allocations.slice(i, i + waveSize);
    const randomDelay = minDelay + Math.random() * (maxDelay - minDelay);
    waves.push({
      index: waves.length,
      allocations: slice,
      // First wave has no delay — we start immediately
      delayMsBeforeWave: waves.length === 0 ? 0 : Math.floor(randomDelay),
    });
  }

  return waves;
}

/**
 * Returns a human-readable estimated duration string for the full execution.
 */
export function estimateDuration(waves: Wave[]): string {
  const EXECUTION_EST_MS_PER_WAVE = 2500; // Pump.fun tx confirmation time
  const totalMs = waves.reduce((sum, w) => sum + w.delayMsBeforeWave + EXECUTION_EST_MS_PER_WAVE, 0);
  if (totalMs < 60000) return `~${Math.round(totalMs / 1000)}s`;
  return `~${(totalMs / 60000).toFixed(1)} min`;
}
