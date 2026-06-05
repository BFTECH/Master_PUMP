import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';
import { HealthMonitor } from '../shared/HealthMonitor';
import { RpcPoolManager } from './RpcPoolManager';

export class HeliusProvider {
  /**
   * Fetches token metadata using the Helius DAS API (getAsset).
   */
  public static async getTokenMetadata(mint: string): Promise<any> {
    const url = RpcPoolManager.getHeliusUrl();
    if (!url) {
      logger.warn('[HELIUS_PROVIDER] Helius RPC URL not configured');
      return null;
    }

    const start = Date.now();
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'das-metadata',
          method: 'getAsset',
          params: { id: mint }
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const json = await response.json() as any;
      if (json.error) {
        throw new Error(`DAS error! code: ${json.error.code}, message: ${json.error.message}`);
      }

      HealthMonitor.recordResult('helius', true, Date.now() - start);
      return json.result;
    } catch (error: any) {
      logger.error(`[HELIUS_PROVIDER] Failed to fetch token metadata for ${mint}:`, error.message);
      MetricsCollector.incrementError('HELIUS_PROVIDER');
      HealthMonitor.recordResult('helius', false);
      return null;
    }
  }

  /**
   * Fetches token account info using standard getAccountInfo on Helius RPC.
   */
  public static async getTokenAccountInfo(mint: string): Promise<any> {
    const url = RpcPoolManager.getHeliusUrl();
    if (!url) {
      return null;
    }
    const start = Date.now();
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'get-account-info',
          method: 'getAccountInfo',
          params: [mint, { encoding: 'jsonParsed' }]
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const json = await response.json() as any;
      if (json.error) {
        throw new Error(`Helius RPC error: ${json.error.message}`);
      }

      HealthMonitor.recordResult('helius', true, Date.now() - start);
      return json.result?.value;
    } catch (error: any) {
      logger.error(`[HELIUS_PROVIDER] Failed to fetch token account info for ${mint}:`, error.message);
      MetricsCollector.incrementError('HELIUS_PROVIDER');
      HealthMonitor.recordResult('helius', false);
      return null;
    }
  }

  /**
   * Fetches priority fee estimates from Helius.
   */
  public static async getPriorityFeeEstimate(accountKeys: string[]): Promise<number> {
    const url = RpcPoolManager.getHeliusUrl();
    if (!url) {
      return 1000; // default micro-lamports fallback
    }

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'priority-fee',
          method: 'getPriorityFeeEstimate',
          params: [{
            accountKeys,
            options: { recommended: true }
          }]
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const json = await response.json() as any;
      if (json.error) {
        throw new Error(`Helius RPC error: ${json.error.message}`);
      }

      return json.result?.priorityFeeEstimate || 1000;
    } catch (error: any) {
      logger.warn('[HELIUS_PROVIDER] Failed to fetch priority fee estimate, using default:', error.message);
      return 1000;
    }
  }

  /**
   * Fetches enhanced transactions for a token/address to detect bundles or dev activity.
   */
  public static async getParsedTransactions(address: string, limit = 20): Promise<any[]> {
    const url = RpcPoolManager.getHeliusUrl();
    if (!url) {
      return [];
    }

    const apiKey = url.split('api-key=')[1]?.split('&')[0];
    if (!apiKey) {
      logger.warn('[HELIUS_PROVIDER] API key not found in Helius RPC URL');
      return [];
    }

    const start = Date.now();
    try {
      const apiUrl = `https://api-mainnet.helius-rpc.com/v0/addresses/${address}/transactions?api-key=${apiKey}&limit=${limit}`;
      const response = await fetch(apiUrl);
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const data = await response.json() as any[];
      HealthMonitor.recordResult('helius', true, Date.now() - start);
      return data;
    } catch (error: any) {
      logger.error(`[HELIUS_PROVIDER] Failed to fetch parsed transactions for ${address}:`, error.message);
      MetricsCollector.incrementError('HELIUS_PROVIDER');
      HealthMonitor.recordResult('helius', false);
      throw error;
    }
  }
}
