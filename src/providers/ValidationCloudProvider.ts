import { PublicKey } from '@solana/web3.js';
import { RpcPoolManager } from './RpcPoolManager';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';

export class ValidationCloudProvider {
  /**
   * Fetch standard signatures for an address and wrap them to be compatible with trade reconstruction.
   */
  public static async getParsedTransactions(address: string, limit = 20): Promise<any[]> {
    if (!config.validationCloudRpcUrl) {
      return [];
    }

    try {
      // Execute standard getSignaturesForAddress via ValidationCloud connection specifically (if available) or the analysis pool
      const sigs = await RpcPoolManager.executeWithTierFallback('analysis', async (conn) => {
        // Ensure we are calling on a ValidationCloud endpoint if possible, but fallback is handled by executeWithTierFallback
        return await conn.getSignaturesForAddress(new PublicKey(address), { limit });
      });

      return sigs.map((s: any) => ({
        signature: s.signature,
        type: 'UNKNOWN',
        timestamp: s.blockTime ? new Date(s.blockTime * 1000) : new Date(),
        source: 'VALIDATION_CLOUD'
      }));
    } catch (error: any) {
      logger.error(`[VALIDATION_CLOUD_PROVIDER] Failed to fetch signatures for ${address}:`, error.message);
      MetricsCollector.incrementError('VALIDATION_CLOUD_PROVIDER');
      throw error;
    }
  }
}
