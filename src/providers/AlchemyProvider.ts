import { PublicKey } from '@solana/web3.js';
import { RpcProvider } from './RpcProvider';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';
import { HealthMonitor } from '../shared/HealthMonitor';

export class AlchemyProvider {
  /**
   * Fetches token metadata using Alchemy RPC
   */
  public static async getTokenMetadata(mint: string): Promise<any> {
    if (!config.alchemyRpcUrl) {
      return null;
    }

    const start = Date.now();
    try {
      const response = await fetch(config.alchemyRpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'alchemy-metadata',
          method: 'getAccountInfo',
          params: [mint, { encoding: 'jsonParsed' }]
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const json = await response.json() as any;
      if (json.error) {
        throw new Error(`Alchemy RPC error: ${json.error.message}`);
      }

      HealthMonitor.recordResult('alchemy', true, Date.now() - start);
      
      // Alchemy returns raw account info. To keep it compatible with Helius DAS,
      // we mock the expected structure or return raw for the normalizer to handle.
      return {
        id: mint,
        content: { metadata: { symbol: 'UNKNOWN', name: 'UNKNOWN' } }, // Requires metaplex parsing in reality, simplified for fallback
        raw: json.result
      };
    } catch (error: any) {
      logger.error(`[ALCHEMY_PROVIDER] Failed to fetch token metadata for ${mint}:`, error.message);
      MetricsCollector.incrementError('ALCHEMY_PROVIDER');
      HealthMonitor.recordResult('alchemy', false);
      return null;
    }
  }

  /**
   * Fetches priority fee estimates
   */
  public static async getPriorityFeeEstimate(accountKeys: string[]): Promise<number> {
    // Alchemy does not have an exact 1:1 for getPriorityFeeEstimate like Helius
    // Returning fallback value
    return 1000;
  }

  public static async getParsedTransactions(address: string, limit = 20): Promise<any[]> {
    if (!config.alchemyRpcUrl) {
      return [];
    }

    const start = Date.now();
    try {
      const sigs = await RpcProvider.execute(async (conn) => {
        return await conn.getSignaturesForAddress(new PublicKey(address), { limit });
      });

      HealthMonitor.recordResult('alchemy', true, Date.now() - start);
      
      return sigs.map((s: any) => ({
        signature: s.signature,
        type: 'UNKNOWN',
        timestamp: s.blockTime ? new Date(s.blockTime * 1000) : new Date(),
        source: 'ALCHEMY'
      }));
    } catch (error: any) {
      logger.error(`[ALCHEMY_PROVIDER] Failed to fetch parsed transactions for ${address}:`, error.message);
      MetricsCollector.incrementError('ALCHEMY_PROVIDER');
      HealthMonitor.recordResult('alchemy', false);
      throw error;
    }
  }
}
