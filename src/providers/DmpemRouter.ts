import { logger } from '../shared/logger';
import { QueueManager } from '../queue/QueueManager';

export type CircuitBreakerState = 'HEALTHY' | 'DEGRADED' | 'PROBATION' | 'QUARANTINED';

export interface ProviderStats {
  name: string;
  latencyMs: number;
  failureRate: number;
  consecutiveFailures: number;
  budgetLimit: number;
  creditsUsed: number;
  state: CircuitBreakerState;
  lastStateTransition: number;
}

export class DmpemRouter {
  // Coefficients for health score: W = alpha*latency + beta*reliability + gamma*budget
  private static readonly ALPHA = -0.002; // Penalty for latency (higher latency -> lower score)
  private static readonly BETA = -5.0;    // Penalty for failure rate (reliability)
  private static readonly GAMMA = 2.0;    // Reward for remaining budget fraction
  
  private static readonly PROBATION_COOLDOWN_MS = 30000;
  private static readonly QUARANTINE_COOLDOWN_MS = 60000;
  private static readonly CONSECUTIVE_FAILURE_LIMIT = 3;

  /**
   * Calculates the dynamic health weight of a provider
   */
  public static calculateWeight(stats: ProviderStats): number {
    if (stats.state === 'QUARANTINED') {
      return 0.0;
    }

    const latencyTerm = stats.latencyMs; // ms
    const reliabilityTerm = stats.failureRate; // 0 to 1
    const budgetFraction = stats.budgetLimit > 0 ? (stats.budgetLimit - stats.creditsUsed) / stats.budgetLimit : 0;
    
    // Calculate raw weight exponent
    const rawWeight = (this.ALPHA * latencyTerm) + (this.BETA * reliabilityTerm) + (this.GAMMA * budgetFraction);
    
    // Apply state penalty if degraded/probation
    let modifier = 1.0;
    if (stats.state === 'DEGRADED') modifier = 0.5;
    if (stats.state === 'PROBATION') modifier = 0.2;

    return Math.exp(rawWeight) * modifier;
  }

  /**
   * Deterministic route selection (argmax W)
   */
  public static selectDeterministic(providers: ProviderStats[]): ProviderStats | null {
    let bestProvider: ProviderStats | null = null;
    let bestWeight = -1;

    for (const p of providers) {
      const w = this.calculateWeight(p);
      if (w > bestWeight) {
        bestWeight = w;
        bestProvider = p;
      }
    }
    return bestProvider;
  }

  /**
   * Softmax based selection for stochastic load balancing
   */
  public static selectSoftmax(providers: ProviderStats[]): ProviderStats | null {
    const active = providers.filter(p => p.state !== 'QUARANTINED');
    if (active.length === 0) return null;

    const weights = active.map(p => this.calculateWeight(p));
    const sum = weights.reduce((a, b) => a + b, 0);
    if (sum <= 0) {
      // Fallback to random if all weights are zero
      return active[Math.floor(Math.random() * active.length)];
    }

    const rand = Math.random() * sum;
    let cumulative = 0;
    for (let i = 0; i < active.length; i++) {
      cumulative += weights[i];
      if (rand <= cumulative) {
        return active[i];
      }
    }
    return active[active.length - 1];
  }

  /**
   * State Transition logic for the Adaptive Circuit Breaker
   */
  public static updateCircuitBreaker(stats: ProviderStats, success: boolean): void {
    const now = Date.now();
    
    if (success) {
      stats.consecutiveFailures = 0;
      if (stats.state === 'QUARANTINED') {
        if (now - stats.lastStateTransition > this.QUARANTINE_COOLDOWN_MS) {
          stats.state = 'PROBATION';
          stats.lastStateTransition = now;
          logger.info(`[DMPEM] Provider ${stats.name} moved to PROBATION.`);
        }
      } else if (stats.state === 'PROBATION') {
        if (now - stats.lastStateTransition > this.PROBATION_COOLDOWN_MS) {
          stats.state = 'HEALTHY';
          stats.lastStateTransition = now;
          logger.info(`[DMPEM] Provider ${stats.name} recovered to HEALTHY.`);
        }
      } else if (stats.state === 'DEGRADED') {
        if (stats.failureRate < 0.2) {
          stats.state = 'HEALTHY';
          stats.lastStateTransition = now;
          logger.info(`[DMPEM] Provider ${stats.name} recovered to HEALTHY.`);
        }
      }
    } else {
      stats.consecutiveFailures++;
      
      if (stats.consecutiveFailures >= this.CONSECUTIVE_FAILURE_LIMIT) {
        if (stats.state !== 'QUARANTINED') {
          stats.state = 'QUARANTINED';
          stats.lastStateTransition = now;
          logger.warn(`[DMPEM] Provider ${stats.name} QUARANTINED due to consecutive failures.`);
        }
      } else if (stats.failureRate > 0.4) {
        if (stats.state === 'HEALTHY') {
          stats.state = 'DEGRADED';
          stats.lastStateTransition = now;
          logger.warn(`[DMPEM] Provider ${stats.name} marked as DEGRADED due to failure rate ${stats.failureRate.toFixed(2)}.`);
        }
      }
    }
  }

  /**
   * Calculate routing entropy: H = - sum(p_i * log2(p_i))
   */
  public static calculateRoutingEntropy(providers: ProviderStats[]): number {
    const active = providers.filter(p => p.state !== 'QUARANTINED');
    if (active.length === 0) return 0;

    const weights = active.map(p => this.calculateWeight(p));
    const sum = weights.reduce((a, b) => a + b, 0);
    if (sum <= 0) return 0;

    let entropy = 0;
    for (const w of weights) {
      const p = w / sum;
      if (p > 0) {
        entropy -= p * Math.log2(p);
      }
    }
    return entropy;
  }
}
