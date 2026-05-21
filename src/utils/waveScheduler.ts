import { WalletAllocation } from './allocationEngine';

// ─── TYPES ────────────────────────────────────────────────────────────────────
export interface Wave {
  index: number;
  allocations: WalletAllocation[];
  delayMsBeforeWave: number;
}

// ─── CONSTANTS ────────────────────────────────────────────────────────────────
const DEFAULT_WAVE_SIZE = 3;

// Adaptive delay ranges in ms
const DELAY_HEALTHY_MIN_MS  = 1000;
const DELAY_HEALTHY_MAX_MS  = 3000;
const DELAY_DEGRADED_MIN_MS = 5000;
const DELAY_DEGRADED_MAX_MS = 10000;

// ─── MAIN ─────────────────────────────────────────────────────────────────────

/**
 * Splits allocations into waves and assigns adaptive pre-wave delays based on
 * current RPC health state.
 *
 * @param allocations  Ordered list of wallet allocations
 * @param rpcHealthy   True when RPC latency < 2000ms AND errors429 < 3
 * @param waveSize     Number of wallets per wave (default: 3)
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
  const EXECUTION_EST_MS_PER_WAVE = 1500;
  const totalMs = waves.reduce((sum, w) => sum + w.delayMsBeforeWave + EXECUTION_EST_MS_PER_WAVE, 0);
  if (totalMs < 60000) return `~${Math.round(totalMs / 1000)}s`;
  return `~${(totalMs / 60000).toFixed(1)} min`;
}
