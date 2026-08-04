import { EventEmitter } from 'events';
import { WebSocketManager } from './WebSocketManager';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { EventNormalizer } from './EventNormalizer';
import { NormalizedEvent } from './types';

export class PumpPortalClient extends EventEmitter {
  private wsManager: WebSocketManager | null = null;
  
  // Track active dynamic subscriptions
  private subscribedTokens = new Set<string>();
  private subscribedAccounts = new Set<string>();

  private maxTokenSubscriptions = 200;
  private maxAccountSubscriptions = 100;

  constructor() {
    super();
  }

  public connect() {
    const wsUrl = config.pumpPortalApiKey
      ? `${config.pumpPortalWsUrl}?api-key=${config.pumpPortalApiKey}`
      : config.pumpPortalWsUrl;

    this.wsManager = new WebSocketManager(wsUrl);

    this.wsManager.on('connected', () => {
      logger.info('[PUMPPORTAL_CLIENT] WebSocket connected, sending initial subscriptions...');
      this.subscribeInitial();
    });

    this.wsManager.on('message', (message: any) => {
      this.handleMessage(message);
    });

    this.wsManager.on('disconnected', (code, reason) => {
      logger.warn(`[PUMPPORTAL_CLIENT] WebSocket disconnected. Code: ${code}`);
    });

    this.wsManager.on('error', (err) => {
      logger.error('[PUMPPORTAL_CLIENT] WebSocket error:', err.message);
    });

    this.wsManager.connect();
  }

  private subscribeInitial() {
    if (!this.wsManager) return;

    // 1. Subscribe to new token creations
    logger.info('[PUMPPORTAL_CLIENT] Subscribing to subscribeNewToken');
    this.wsManager.send({ method: 'subscribeNewToken' });

    // 2. Subscribe to raydium migrations
    logger.info('[PUMPPORTAL_CLIENT] Subscribing to subscribeMigration');
    this.wsManager.send({ method: 'subscribeMigration' });

    // Re-subscribe to any previously subscribed tokens and accounts if reconnecting
    if (this.subscribedTokens.size > 0) {
      logger.info(`[PUMPPORTAL_CLIENT] Re-subscribing to ${this.subscribedTokens.size} tokens`);
      this.wsManager.send({
        method: 'subscribeTokenTrade',
        keys: Array.from(this.subscribedTokens)
      });
    }

    if (this.subscribedAccounts.size > 0) {
      logger.info(`[PUMPPORTAL_CLIENT] Re-subscribing to ${this.subscribedAccounts.size} accounts`);
      this.wsManager.send({
        method: 'subscribeAccountTrade',
        keys: Array.from(this.subscribedAccounts)
      });
    }
  }

  private handleMessage(message: any) {
    // Normalizer translates raw messages into unified formats
    const normalized: NormalizedEvent | null = EventNormalizer.normalize(message, 'pumpportal');
    if (!normalized) return;

    this.emit(normalized.type, normalized);
  }

  /**
   * Subscribe to trades for a specific token mint dynamically.
   * Maintains a maximum size limit using LRU eviction.
   */
  public subscribeToken(mint: string) {
    if (!this.wsManager) return;

    if (this.subscribedTokens.has(mint)) {
      // LRU refresh: move mint to end of Set
      this.subscribedTokens.delete(mint);
      this.subscribedTokens.add(mint);
      return;
    }

    // Evict oldest if limit exceeded
    if (this.subscribedTokens.size >= this.maxTokenSubscriptions) {
      const oldest = this.subscribedTokens.values().next().value;
      if (oldest) {
        this.unsubscribeToken(oldest);
      }
    }

    this.subscribedTokens.add(mint);
    logger.debug(`[PUMPPORTAL_CLIENT] Subscribing to trades for token: ${mint}`);
    this.wsManager.send({
      method: 'subscribeTokenTrade',
      keys: [mint]
    });
  }

  public unsubscribeToken(mint: string) {
    if (!this.wsManager || !this.subscribedTokens.has(mint)) return;

    this.subscribedTokens.delete(mint);
    logger.debug(`[PUMPPORTAL_CLIENT] Unsubscribing from trades for token: ${mint}`);
    this.wsManager.send({
      method: 'unsubscribeTokenTrade',
      keys: [mint]
    });
  }

  /**
   * Subscribe to trades performed by a specific account/wallet.
   * Maintains a maximum size limit.
   */
  public subscribeAccount(wallet: string) {
    if (!this.wsManager) return;

    if (this.subscribedAccounts.has(wallet)) {
      // LRU refresh: move wallet to end of Set
      this.subscribedAccounts.delete(wallet);
      this.subscribedAccounts.add(wallet);
      return;
    }

    if (this.subscribedAccounts.size >= this.maxAccountSubscriptions) {
      const oldest = this.subscribedAccounts.values().next().value;
      if (oldest) {
        this.unsubscribeAccount(oldest);
      }
    }

    this.subscribedAccounts.add(wallet);
    logger.info(`[PUMPPORTAL_CLIENT] Subscribing to account trades for: ${wallet}`);
    this.wsManager.send({
      method: 'subscribeAccountTrade',
      keys: [wallet]
    });
  }

  public unsubscribeAccount(wallet: string) {
    if (!this.wsManager || !this.subscribedAccounts.has(wallet)) return;

    this.subscribedAccounts.delete(wallet);
    logger.info(`[PUMPPORTAL_CLIENT] Unsubscribing from account trades for: ${wallet}`);
    this.wsManager.send({
      method: 'unsubscribeAccountTrade',
      keys: [wallet]
    });
  }

  public getSubscribedTokens(): string[] {
    return Array.from(this.subscribedTokens);
  }

  public getSubscribedAccounts(): string[] {
    return Array.from(this.subscribedAccounts);
  }

  public disconnect() {
    this.removeAllListeners();
    if (this.wsManager) {
      this.wsManager.close();
      this.wsManager = null;
    }
  }
}
