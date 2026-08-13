import { Connection } from '@solana/web3.js';
import { RpcPoolManager } from './RpcPoolManager';

export class RpcProvider {
  public static getPublicConnection(): Connection {
    return RpcPoolManager.getConnectionSync('monitoring');
  }

  public static getHeliusConnection(): Connection {
    return RpcPoolManager.getConnectionSync('helius_only');
  }

  /**
   * Returns the most healthy connection available.
   * Strictly returns the public/alchemy connection to reserve Helius credits exclusively
   * for enhanced transaction enrichment/parsing.
   */
  public static getActiveConnection(): Connection {
    return RpcPoolManager.getConnectionSync('monitoring');
  }

  /**
   * Enqueues an RPC task using the active healthy connection, automatically rate-limited.
   */
  public static async execute<T>(
    task: (connection: Connection) => Promise<T>,
    priority: 'high' | 'normal' | 'parsing' = 'normal'
  ): Promise<T> {
    const tier = priority === 'high' ? 'critical' : priority === 'parsing' ? 'parsing' : 'monitoring';
    return RpcPoolManager.executeWithTierFallback(tier, task, 1);
  }
}
