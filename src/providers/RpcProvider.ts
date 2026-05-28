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
   * Prefers public/alchemy unless it's down or slow, in which case it rotates to Helius.
   */
  public static getActiveConnection(): Connection {
    const pubStatus = getPublicRpcStatus();
    const helStatus = getHeliusRpcStatus();

    if (pubStatus.status === 'down' && helStatus.status !== 'down') {
      logger.warn('[RPC_PROVIDER] Rotating to Helius RPC because Alchemy/Public RPC is down');
      return this.getHeliusConnection();
    }

    if (pubStatus.status === 'slow' && helStatus.status === 'ok') {
      logger.warn('[RPC_PROVIDER] Rotating to Helius RPC because Alchemy/Public RPC is slow');
      return this.getHeliusConnection();
    }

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
