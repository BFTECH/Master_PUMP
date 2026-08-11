import { Connection, PublicKey } from '@solana/web3.js';
import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { FomoWalletIndex } from './FomoWalletIndex';
import { FomoBuyEvent, FomoTrackedWallet } from './types';

class FomoWalletMonitor extends EventEmitter {
  private ws: WebSocket | null = null;
  private pollInterval: NodeJS.Timeout | null = null;
  private refreshInterval: NodeJS.Timeout | null = null;

  private activeWallets: Map<string, FomoTrackedWallet> = new Map();
  private processedSignatures: Map<string, number> = new Map(); // signature → timestamp
  private dedupWindowMs = 300_000; // 5 minutes

  private connection: Connection | null = null;
  private usingWebSocket = false;

  private readonly HELIUS_WS_URL = config.heliusRpcUrl
    ? config.heliusRpcUrl.replace('https://', 'wss://').replace('/?api-key=', '/?api-key=')
    : '';

  /**
   * Start monitoring. Emits 'buy' events with FomoBuyEvent payload.
   */
  public async start(): Promise<void> {
    logger.info('[FOMO_MONITOR] Starting FomoWalletMonitor...');

    // Initialize RPC connection
    try {
      this.connection = new Connection(config.heliusRpcUrl || config.solanaRpcUrl, {
        commitment: 'confirmed',
        wsEndpoint: this.HELIUS_WS_URL || undefined,
      });
    } catch (err: any) {
      logger.warn(`[FOMO_MONITOR] Could not create Connection: ${err.message}. Using polling fallback.`);
    }

    // Load initial wallet list
    await this.refreshWalletList();

    // Try WebSocket first, fall back to polling
    if (this.HELIUS_WS_URL) {
      this.startWebSocket();
    } else {
      logger.warn('[FOMO_MONITOR] No Helius WebSocket URL configured. Using polling fallback.');
      this.startPolling();
    }

    // Periodic wallet refresh (every 60s)
    this.refreshInterval = setInterval(() => {
      this.refreshWalletList().catch(err =>
        logger.error(`[FOMO_MONITOR] Wallet refresh error: ${err.message}`)
      );
    }, 60_000);

    // Periodic dedup cache cleanup
    setInterval(() => this.cleanDedupCache(), 300_000);

    logger.info('[FOMO_MONITOR] Started successfully');
  }

  /**
   * Stop monitoring. Clean up all subscriptions and timers.
   */
  public stop(): void {
    logger.info('[FOMO_MONITOR] Stopping...');
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = null;
    }
    this.activeWallets.clear();
  }

  // ─── WebSocket path ─────────────────────────────────────────────────────

  private startWebSocket(): void {
    if (!this.HELIUS_WS_URL) return;

    logger.info(`[FOMO_MONITOR] Connecting WebSocket: ${this.HELIUS_WS_URL.substring(0, 60)}...`);
    this.ws = new WebSocket(this.HELIUS_WS_URL);

    this.ws.on('open', () => {
      logger.info('[FOMO_MONITOR] WebSocket connected. Subscribing to wallets...');
      this.usingWebSocket = true;
      this.subscribeAllWallets();
    });

    this.ws.on('message', (data: WebSocket.Data) => {
      try {
        const msg = JSON.parse(data.toString());
        this.handleWebSocketMessage(msg);
      } catch {
        // Non-JSON message, ignore
      }
    });

    this.ws.on('error', (err) => {
      logger.error(`[FOMO_MONITOR] WebSocket error: ${err.message}`);
    });

    this.ws.on('close', (code) => {
      logger.warn(`[FOMO_MONITOR] WebSocket closed (code=${code}). Falling back to polling...`);
      this.usingWebSocket = false;
      this.startPolling();

      // Reconnect after 30s
      setTimeout(() => {
        if (this.HELIUS_WS_URL) this.startWebSocket();
      }, 30_000);
    });
  }

  private subscribeAllWallets(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const addresses = Array.from(this.activeWallets.keys());

    for (const addr of addresses) {
      const subMsg = {
        jsonrpc: '2.0',
        id: `sub_${addr.substring(0, 8)}`,
        method: 'logsSubscribe',
        params: [
          { mentions: [addr] },
          { commitment: 'confirmed' }
        ],
      };
      this.ws.send(JSON.stringify(subMsg));
    }

    logger.info(`[FOMO_MONITOR] Subscribed to ${addresses.length} wallets via WebSocket`);
  }

  private handleWebSocketMessage(msg: any): void {
    // Helius logsSubscribe notification
    if (msg.method === 'logsNotification') {
      const { signature, err } = msg.params.result.value;
      if (err) return; // Skip failed transactions

      this.processTransactionSignature(signature);
    }
  }

  // ─── Polling fallback path ──────────────────────────────────────────────

  private startPolling(): void {
    if (this.pollInterval) clearInterval(this.pollInterval);

    this.pollInterval = setInterval(() => {
      this.pollRecentTransactions().catch(err =>
        logger.error(`[FOMO_MONITOR] Poll error: ${err.message}`)
      );
    }, 5000); // Poll every 5 seconds
  }

  private async pollRecentTransactions(): Promise<void> {
    if (!this.connection) return;

    for (const [address, wallet] of this.activeWallets) {
      try {
        const signatures = await this.connection.getSignaturesForAddress(
          new PublicKey(address),
          { limit: 5 },
          'confirmed'
        );

        for (const sig of signatures) {
          if (sig.err) continue;
          this.processTransactionSignature(sig.signature);
        }
      } catch (err: any) {
        // Rate limit or network error — skip this wallet
        if (err.message?.includes('429')) {
          break; // Stop polling this cycle
        }
      }
    }
  }

  // ─── Transaction processing ─────────────────────────────────────────────

  private async processTransactionSignature(signature: string): Promise<void> {
    // Deduplication
    if (this.processedSignatures.has(signature)) return;
    this.processedSignatures.set(signature, Date.now());

    if (!this.connection) return;

    const detectionStart = Date.now();

    try {
      const tx = await this.connection.getParsedTransaction(signature, {
        maxSupportedTransactionVersion: 0,
        commitment: 'confirmed',
      });

      if (!tx || !tx.meta || tx.meta.err) return;

      const accountKeys = tx.transaction.message.accountKeys;
      // accountKeys is ParsedMessageAccount[] — index 0 is fee payer
      if (!accountKeys || accountKeys.length === 0) return;
      const feePayerPubkey = accountKeys[0].pubkey;
      const feePayerStr = feePayerPubkey.toBase58();

      // Only process transactions from our tracked wallets
      const wallet = this.activeWallets.get(feePayerStr);
      if (!wallet) return;

      // Detect BUY: look for token transfers TO the wallet
      const preBalances = tx.meta.preTokenBalances || [];
      const postBalances = tx.meta.postTokenBalances || [];

      for (const post of postBalances) {
        if (post.owner !== feePayerStr) continue;

        const pre = preBalances.find(
          p => p.mint === post.mint && p.owner === feePayerStr
        );

        const preAmount = pre ? pre.uiTokenAmount.uiAmount || 0 : 0;
        const postAmount = post.uiTokenAmount.uiAmount || 0;

        // BUY detected: token balance increased
        if (postAmount > preAmount && preAmount === 0) {
          const detectionLatencyMs = Date.now() - detectionStart;

          const buyEvent: FomoBuyEvent = {
            wallet: feePayerStr,
            handle: wallet.handle,
            signature,
            slot: tx.slot,
            timestamp: new Date((tx.blockTime || 0) * 1000),
            tokenMint: post.mint,
            tokenAmount: postAmount - preAmount,
            tiers: wallet.tiers,
            fomoRank: wallet.fomoRank,
            detectionLatencyMs,
          };

          this.emit('buy', buyEvent);
          break; // One BUY event per transaction
        }
      }
    } catch (err: any) {
      logger.debug(`[FOMO_MONITOR] Error processing tx ${signature}: ${err.message}`);
    }
  }

  // ─── Wallet management ──────────────────────────────────────────────────

  private async refreshWalletList(): Promise<void> {
    try {
      const wallets = await FomoWalletIndex.getActiveFomoWallets();
      const oldCount = this.activeWallets.size;

      // Build new map
      const newMap = new Map<string, FomoTrackedWallet>();
      for (const w of wallets) {
        newMap.set(w.wallet, w);
      }

      // Detect changes
      const added = wallets.filter(w => !this.activeWallets.has(w.wallet));
      const removed = Array.from(this.activeWallets.keys()).filter(a => !newMap.has(a));

      this.activeWallets = newMap;

      if (added.length > 0) {
        logger.info(`[FOMO_MONITOR] +${added.length} wallets added (total: ${newMap.size})`);
      }
      if (removed.length > 0) {
        logger.info(`[FOMO_MONITOR] -${removed.length} wallets removed`);
      }

      // If using WebSocket, resubscribe to get new wallets
      if (this.usingWebSocket && added.length > 0) {
        this.subscribeAllWallets();
      }
    } catch (err: any) {
      logger.error(`[FOMO_MONITOR] Refresh error: ${err.message}`);
    }
  }

  private cleanDedupCache(): void {
    const cutoff = Date.now() - this.dedupWindowMs;
    for (const [sig, ts] of this.processedSignatures) {
      if (ts < cutoff) this.processedSignatures.delete(sig);
    }
  }
}

export const fomoWalletMonitor = new FomoWalletMonitor();
