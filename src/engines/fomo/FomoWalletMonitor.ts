import { Connection, PublicKey } from '@solana/web3.js';
import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { RpcPoolManager } from '../../providers/RpcPoolManager';
import { FomoWalletIndex } from './FomoWalletIndex';
import { FomoBuyEvent, FomoTrackedWallet } from './types';

class FomoWalletMonitor extends EventEmitter {
  private ws: WebSocket | null = null;
  private pollInterval: NodeJS.Timeout | null = null;
  private refreshInterval: NodeJS.Timeout | null = null;

  private activeWallets: Map<string, FomoTrackedWallet> = new Map();
  private processedSignatures: Map<string, number> = new Map(); // signature → timestamp
  private dedupWindowMs = 300_000; // 5 minutes

  private usingWebSocket = false;
  private wsReconnectAttempts = 0;
  private lastWsEventTime = 0;
  private pollingStarted = false;

  // ── Pick the best available WSS endpoint (priority order) ─────────────
  private getBestWssUrl(): string | null {
    // Priority: QuickNode WSS → ValidationCloud WSS → GetBlock WSS
    if (config.quicknodeWssUrl) return config.quicknodeWssUrl;
    if (config.validationCloudWssUrl) return config.validationCloudWssUrl;
    if (config.getblockWssUrl) return config.getblockWssUrl;
    return null;
  }

  /**
   * Start monitoring. Emits 'buy' events with FomoBuyEvent payload.
   */
  public async start(): Promise<void> {
    logger.info('[FOMO_MONITOR] Starting FomoWalletMonitor...');

    // Load initial wallet list
    await this.refreshWalletList();

    // Try WebSocket first, then immediate polling fallback (both run in parallel for reliability)
    const wssUrl = this.getBestWssUrl();
    if (wssUrl) {
      this.startWebSocket(wssUrl);
    } else {
      logger.warn('[FOMO_MONITOR] No WSS endpoint configured. Using polling only.');
    }

    // Always run polling as a safety net (WebSocket can miss events during reconnects)
    this.startPolling();

    // Periodic wallet refresh (every 60s)
    this.refreshInterval = setInterval(() => {
      this.refreshWalletList().catch(err =>
        logger.error(`[FOMO_MONITOR] Wallet refresh error: ${err.message}`)
      );
    }, 60_000);

    // Periodic dedup cache cleanup
    setInterval(() => this.cleanDedupCache(), 300_000);

    // WebSocket liveness check: if no events for 2 minutes, force reconnect
    setInterval(() => {
      if (this.usingWebSocket && this.lastWsEventTime > 0) {
        const idleMs = Date.now() - this.lastWsEventTime;
        if (idleMs > 120_000) {
          logger.warn(`[FOMO_MONITOR] WebSocket idle for ${Math.round(idleMs/1000)}s — reconnecting...`);
          this.closeWebSocket();
          const wss = this.getBestWssUrl();
          if (wss) this.startWebSocket(wss);
        }
      }
    }, 60_000);

    logger.info('[FOMO_MONITOR] Started successfully (polling active, WS: ' + (wssUrl ? 'enabled' : 'disabled') + ')');
  }

  /**
   * Stop monitoring. Clean up all subscriptions and timers.
   */
  public stop(): void {
    logger.info('[FOMO_MONITOR] Stopping...');
    this.closeWebSocket();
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

  private closeWebSocket(): void {
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.usingWebSocket = false;
  }

  // ─── WebSocket path ─────────────────────────────────────────────────────

  private startWebSocket(wssUrl: string): void {
    logger.info(`[FOMO_MONITOR] Connecting WebSocket: ${wssUrl.substring(0, 60)}...`);
    this.closeWebSocket();

    this.ws = new WebSocket(wssUrl);

    this.ws.on('open', () => {
      logger.info('[FOMO_MONITOR] WebSocket connected. Subscribing to wallets...');
      this.usingWebSocket = true;
      this.wsReconnectAttempts = 0;
      this.lastWsEventTime = Date.now();
      this.subscribeAllWallets();
    });

    this.ws.on('message', (data: WebSocket.Data) => {
      this.lastWsEventTime = Date.now();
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
      this.wsReconnectAttempts++;
      const backoff = Math.min(5000 * this.wsReconnectAttempts, 60000);
      logger.warn(`[FOMO_MONITOR] WebSocket closed (code=${code}). Reconnecting in ${backoff/1000}s (attempt #${this.wsReconnectAttempts})...`);
      this.usingWebSocket = false;

      setTimeout(() => {
        const nextUrl = this.getBestWssUrl();
        if (nextUrl) this.startWebSocket(nextUrl);
      }, backoff);
    });
  }

  private subscribeAllWallets(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const addresses = Array.from(this.activeWallets.keys());

    if (addresses.length === 0) {
      logger.info('[FOMO_MONITOR] No wallets to subscribe to');
      return;
    }

    for (const addr of addresses) {
      const subMsg = {
        jsonrpc: '2.0',
        id: `sub_${addr.substring(0, 8)}`,
        method: 'logsSubscribe',
        params: [
          { mentions: [addr] },
          { commitment: 'confirmed' },
        ],
      };
      this.ws.send(JSON.stringify(subMsg));
    }

    logger.info(`[FOMO_MONITOR] Subscribed to ${addresses.length} wallets via WebSocket`);
  }

  private handleWebSocketMessage(msg: any): void {
    // Solana JSON-RPC logsSubscribe notification
    if (msg.method === 'logsNotification') {
      const { signature, err } = msg.params?.result?.value || {};
      if (err) return; // Skip failed transactions
      if (signature) {
        this.processTransactionSignature(signature);
      }
    }
  }

  // ─── Polling fallback path (runs ALWAYS for reliability) ────────────────

  private startPolling(): void {
    if (this.pollInterval) clearInterval(this.pollInterval);
    if (this.pollingStarted) return;
    this.pollingStarted = true;

    logger.info('[FOMO_MONITOR] Starting polling fallback (every 5s)...');

    this.pollInterval = setInterval(() => {
      this.pollRecentTransactions().catch(err =>
        logger.error(`[FOMO_MONITOR] Poll error: ${err.message}`)
      );
    }, 5000);
  }

  private async pollRecentTransactions(): Promise<void> {
    if (this.activeWallets.size === 0) return;

    try {
      const connection = RpcPoolManager.getConnectionSync('monitoring');

      for (const [address] of this.activeWallets) {
        try {
          const signatures = await connection.getSignaturesForAddress(
            new PublicKey(address),
            { limit: 5 },
            'confirmed'
          );

          for (const sig of signatures) {
            if (sig.err) continue;
            this.processTransactionSignature(sig.signature);
          }
        } catch (err: any) {
          if (err.message?.includes('429')) {
            break; // Rate limited — stop this cycle
          }
          // Other errors: try next wallet
        }
      }
    } catch {
      // RPC pool might be temporarily unavailable — retry next cycle
    }
  }

  // ─── Transaction processing ─────────────────────────────────────────────

  private async processTransactionSignature(signature: string): Promise<void> {
    // Deduplication
    if (this.processedSignatures.has(signature)) return;
    this.processedSignatures.set(signature, Date.now());

    const detectionStart = Date.now();

    try {
      const connection = RpcPoolManager.getConnectionSync('monitoring');

      const tx = await connection.getParsedTransaction(signature, {
        maxSupportedTransactionVersion: 0,
        commitment: 'confirmed',
      });

      if (!tx || !tx.meta || tx.meta.err) return;

      const accountKeys = tx.transaction.message.accountKeys;
      if (!accountKeys || accountKeys.length === 0) return;
      const feePayerPubkey = accountKeys[0].pubkey;
      const feePayerStr = feePayerPubkey.toBase58();

      // Only process transactions from our tracked wallets
      const wallet = this.activeWallets.get(feePayerStr);
      if (!wallet) return;

      // Detect BUY: look for token transfers INTO the wallet
      const preBalances = tx.meta.preTokenBalances || [];
      const postBalances = tx.meta.postTokenBalances || [];

      for (const post of postBalances) {
        if (post.owner !== feePayerStr) continue;

        const pre = preBalances.find(
          p => p.mint === post.mint && p.owner === feePayerStr
        );

        const preAmount = pre ? pre.uiTokenAmount.uiAmount || 0 : 0;
        const postAmount = post.uiTokenAmount.uiAmount || 0;

        // BUY detected: token balance increased from 0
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
      // Silently skip — tx parsing can fail for various reasons
      logger.debug(`[FOMO_MONITOR] Error processing tx ${signature}: ${err.message}`);
    }
  }

  // ─── Wallet management ──────────────────────────────────────────────────

  private async refreshWalletList(): Promise<void> {
    try {
      const wallets = await FomoWalletIndex.getActiveFomoWallets();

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

      // If using WebSocket, resubscribe to include new wallets
      if (this.usingWebSocket && (added.length > 0 || removed.length > 0)) {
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
