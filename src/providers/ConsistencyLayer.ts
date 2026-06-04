import { Connection } from '@solana/web3.js';
import { logger } from '../shared/logger';
import { QueueManager } from '../queue/QueueManager';

export interface ConsistencyMetrics {
  canonicalSlot: number;
  canonicalAgreementRate: number; // CAR: percentage of nodes matching canonical state
  driftExposureIndex: number;      // DEI: mean slot drift across all active nodes
}

export class ConsistencyLayer {
  private static readonly MAX_DRIFT_THRESHOLD = 5; // Slots

  /**
   * Queries top N connections concurrently to determine the canonical slot/blockheight.
   */
  public static async resolveCanonicalSlot(connections: { name: string; connection: Connection }[]): Promise<ConsistencyMetrics> {
    if (connections.length === 0) {
      return { canonicalSlot: 0, canonicalAgreementRate: 1.0, driftExposureIndex: 0 };
    }

    const promises = connections.map(async ({ name, connection }) => {
      const start = Date.now();
      try {
        const slot = await connection.getSlot('confirmed');
        return { name, slot, success: true, latency: Date.now() - start };
      } catch (err: any) {
        return { name, slot: 0, success: false, latency: Date.now() - start };
      }
    });

    const results = await Promise.all(promises);
    const activeResults = results.filter(r => r.success);
    if (activeResults.length === 0) {
      return { canonicalSlot: 0, canonicalAgreementRate: 0.0, driftExposureIndex: 999 };
    }

    // Determine canonical slot as the maximum or median slot
    const slots = activeResults.map(r => r.slot).sort((a, b) => a - b);
    const canonicalSlot = slots[slots.length - 1]; // Use max slot as canonical since Solana slot height is monotonic and largest = most up-to-date

    // Calculate Canonical Agreement Rate (CAR): fraction of nodes within 1 slot of canonical
    const agreementCount = activeResults.filter(r => Math.abs(r.slot - canonicalSlot) <= 1).length;
    const canonicalAgreementRate = agreementCount / connections.length;

    // Calculate Drift Exposure Index (DEI): mean slot drift across all active nodes
    const totalDrift = activeResults.reduce((sum, r) => sum + Math.max(0, canonicalSlot - r.slot), 0);
    const driftExposureIndex = totalDrift / activeResults.length;

    // Record drift per provider in Redis for dynamic drift-aware scoring
    try {
      const redis = QueueManager.getRedisConnection();
      if (redis) {
        for (const res of activeResults) {
          const drift = canonicalSlot - res.slot;
          await redis.set(`pulse:dmpem:drift:${res.name}`, drift.toString(), 'EX', 60);
        }
        await redis.set('pulse:dmpem:metrics:car', canonicalAgreementRate.toString(), 'EX', 60);
        await redis.set('pulse:dmpem:metrics:dei', driftExposureIndex.toString(), 'EX', 60);
        await redis.set('pulse:dmpem:metrics:canonical_slot', canonicalSlot.toString(), 'EX', 60);
      }
    } catch (e: any) {
      logger.error('[ConsistencyLayer] Failed to store drift metrics in Redis:', e.message);
    }

    return {
      canonicalSlot,
      canonicalAgreementRate,
      driftExposureIndex
    };
  }

  /**
   * Determines if a node is drifted beyond safety threshold.
   */
  public static async isNodeDrifted(name: string, canonicalSlot: number, nodeConnection: Connection): Promise<boolean> {
    try {
      const slot = await nodeConnection.getSlot('confirmed');
      const drift = canonicalSlot - slot;
      return drift > this.MAX_DRIFT_THRESHOLD;
    } catch {
      return true; // Assume drifted/down if query fails
    }
  }
}
