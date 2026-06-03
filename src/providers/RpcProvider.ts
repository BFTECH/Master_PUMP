import { Connection } from '@solana/web3.js';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { getPublicRpcStatus, getHeliusRpcStatus, enqueueRpcRequest } from '../utils/rpcHealth';

export class RpcProvider {
  private static publicConnection: Connection | null = null;
  private static heliusConnection: Connection | null = null;

  public static getPublicConnection(): Connection {
    if (!this.publicConnection) {
      const url = config.solanaRpcUrl || 'https://api.mainnet-beta.solana.com';
      this.publicConnection = new Connection(url, 'confirmed');
    }
    return this.publicConnection;
  }

  public static getHeliusConnection(): Connection {
    if (!this.heliusConnection) {
      const url = config.heliusRpcUrl || 'https://api.mainnet-beta.solana.com';
      this.heliusConnection = new Connection(url, 'confirmed');
    }
    return this.heliusConnection;
  }

  /**
   * Returns the most healthy connection available.
   * Strictly returns the public/alchemy connection to reserve Helius credits exclusively
   * for enhanced transaction enrichment/parsing.
   */
  public static getActiveConnection(): Connection {
    return this.getPublicConnection();
  }

  /**
   * Enqueues an RPC task using the active healthy connection, automatically rate-limited.
   */
  public static async execute<T>(
    task: (connection: Connection) => Promise<T>,
    priority: 'high' | 'normal' = 'normal'
  ): Promise<T> {
    return enqueueRpcRequest(() => {
      const conn = this.getActiveConnection();
      return task(conn);
    }, priority);
  }
}
