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
  private wsReconnectTimer: NodeJS.Timeout | null = null;
  private pollingStarted = false;
  private pollStats = { cycles: 0, txnsChecked: 0, lastLogTime: 0 };

  // ── Pick the best available WSS endpoint (priority order) ─────────────
  private getBestWssUrl(): string | null {
    if (config.validationCloudWssUrl) return config.validationCloudWssUrl;
    if (config.quicknodeWssUrl) return config.quicknodeWssUrl;
    if (config.getblockWssUrl) return config.getblockWssUrl;
    return null;
  }

  public async start(): Promise<void> {
    logger.info('[FOMO_MONITOR] Starting FomoWalletMonitor...');

    await this.refreshWalletList();

    // Try WebSocket (accountSubscribe is lighter than logsSubscribe and works on more providers)
    const wssUrl = this.getBestWssUrl();
    if (wssUrl) {
      this.startWebSocket(wssUrl);
    } else {
      logger.warn('[FOMO_MONITOR] No WSS endpoint configured. Using polling only.');
    }

    // Polling always runs as the primary detection mechanism
    this.startPolling();

    // Periodic wallet refresh
    this.refreshInterval = setInterval(() => {
      this.refreshWalletList().catch(err =>
        logger.error(`[FOMO_MONITOR] Wallet refresh error: ${err.message}`)
      );
    }, 60_000);

    // Periodic dedup cleanup
    setInterval(() => this.cleanDedupCache(), 300_000);

    logger.info('[FOMO_MONITOR] Started (polling: active, WS: ' + (wssUrl ? 'attempting' : 'disabled') + ')');
  }

  public stop(): void {
    logger.info('[FOMO_MONITOR] Stopping...');
    this.closeWebSocket();
    if (this.pollInterval) { clearInterval(this.pollInterval); this.pollInterval = null; }
    if (this.refreshInterval) { clearInterval(this.refreshInterval); this.refreshInterval = null; }
    this.activeWallets.clear();
  }

  private closeWebSocket(): void {
    if (this.wsReconnectTimer) { clearTimeout(this.wsReconnectTimer); this.wsReconnectTimer = null; }
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.usingWebSocket = false;
  }

  // ─── WebSocket (accountSubscribe — works on more providers) ────────────

  private startWebSocket(wssUrl: string): void {
    // Prevent overlapping reconnect attempts
    if (this.wsReconnectTimer) return;
    this.closeWebSocket();

    logger.info(`[FOMO_MONITOR] WS connecting: ${wssUrl.substring(0, 50)}...`);
    this.ws = new WebSocket(wssUrl);

    this.ws.on('open', () => {
      logger.info('[FOMO_MONITOR] WS connected. Sending accountSubscribe...');
      this.usingWebSocket = true;
      this.wsReconnectAttempts = 0;
      this.subscribeAllWallets();
    });

    this.ws.on('message', (data: WebSocket.Data) => {
      try {
        const msg = JSON.parse(data.toString());
        this.handleWebSocketMessage(msg);
      } catch { /* ignore non-JSON */ }
    });

    this.ws.on('error', (err) => {
      logger.error(`[FOMO_MONITOR] WS error: ${err.message}`);
    });

    this.ws.on('close', (code) => {
      this.usingWebSocket = false;
      this.wsReconnectAttempts++;

      // accountSubscribe also rejected? Fall back to polling-only
      if (this.wsReconnectAttempts >= 3) {
        logger.warn(`[FOMO_MONITOR] WS failed ${this.wsReconnectAttempts} times (code=${code}). Disabling WS, polling only.`);
        this.closeWebSocket();
        return;
      }

      const backoff = Math.min(5000 * this.wsReconnectAttempts, 30000);
      logger.warn(`[FOMO_MONITOR] WS closed (code=${code}). Reconnecting in ${backoff/1000}s (${this.wsReconnectAttempts}/3)...`);
      this.wsReconnectTimer = setTimeout(() => {
        this.wsReconnectTimer = null;
        const nextUrl = this.getBestWssUrl();
        if (nextUrl) this.startWebSocket(nextUrl);
      }, backoff);
    });
  }

  private subscribeAllWallets(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const addresses = Array.from(this.activeWallets.keys());
    if (addresses.length === 0) return;

    // Use accountSubscribe instead of logsSubscribe (better compatibility)
    for (const addr of addresses) {
      this.ws.send(JSON.stringify({
        jsonrpc: '2.0',
        id: `acct_${addr.substring(0, 8)}`,
        method: 'accountSubscribe',
        params: [addr, { encoding: 'jsonParsed', commitment: 'confirmed' }],
      }));
    }
    logger.info(`[FOMO_MONITOR] WS subscribed to ${addresses.length} wallets (accountSubscribe)`);
  }

  private handleWebSocketMessage(msg: any): void {
    // accountSubscribe notification — wallet state changed, poll for new txns
    if (msg.method === 'accountNotification') {
      // The account changed — trigger an immediate poll for this wallet
      this.pollAllWalletsNow().catch(err =>
        logger.error(`[FOMO_MONITOR] Fast poll error: ${err.message}`)
      );
    }
  }

  // ─── Polling (primary detection mechanism) ─────────────────────────────

  private startPolling(): void {
    if (this.pollInterval) clearInterval(this.pollInterval);
    if (this.pollingStarted) return;
    this.pollingStarted = true;

    this.pollInterval = setInterval(() => {
      this.pollRecentTransactions().catch(err =>
        logger.error(`[FOMO_MONITOR] Poll error: ${err.message}`)
      );
    }, 5000);

    logger.info('[FOMO_MONITOR] Polling started (every 5s)');
  }

  private async pollAllWalletsNow(): Promise<void> {
    await this.pollRecentTransactions();
  }

  private async pollRecentTransactions(): Promise<void> {
    if (this.activeWallets.size === 0) return;

    try {
      const connection = RpcPoolManager.getConnectionSync('monitoring');
      let cycleTxns = 0;

      for (const [address] of this.activeWallets) {
        try {
          const signatures = await connection.getSignaturesForAddress(
            new PublicKey(address),
            { limit: 5 },
            'confirmed'
          );

          for (const sig of signatures) {
            if (sig.err) continue;
            cycleTxns++;
            this.processTransactionSignature(sig.signature);
          }
        } catch (err: any) {
          if (err.message?.includes('429')) break;
        }
      }

      this.pollStats.cycles++;
      this.pollStats.txnsChecked += cycleTxns;

      // Log every 60 seconds (12 cycles)
      if (Date.now() - this.pollStats.lastLogTime > 60_000) {
        logger.info(
          `[FOMO_MONITOR] Polling OK: ${this.pollStats.cycles} cycles, ` +
          `${this.pollStats.txnsChecked} txn signatures checked, ` +
          `${this.activeWallets.size} wallets monitored`
        );
        this.pollStats.cycles = 0;
        this.pollStats.txnsChecked = 0;
        this.pollStats.lastLogTime = Date.now();
      }
    } catch {
      // RPC pool temporarily unavailable
    }
  }

  // ─── Transaction processing ─────────────────────────────────────────────

  private async processTransactionSignature(signature: string): Promise<void> {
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
      const feePayerStr = accountKeys[0].pubkey.toBase58();

      const wallet = this.activeWallets.get(feePayerStr);
      if (!wallet) return;

      // Detect BUY: token balance increased from 0
      const preBalances = tx.meta.preTokenBalances || [];
      const postBalances = tx.meta.postTokenBalances || [];

      for (const post of postBalances) {
        if (post.owner !== feePayerStr) continue;

        const pre = preBalances.find(
          p => p.mint === post.mint && p.owner === feePayerStr
        );

        const preAmount = pre ? pre.uiTokenAmount.uiAmount || 0 : 0;
        const postAmount = post.uiTokenAmount.uiAmount || 0;

        if (postAmount > preAmount && preAmount === 0) {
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
            detectionLatencyMs: Date.now() - detectionStart,
          };

          this.emit('buy', buyEvent);
          break;
        }
      }
    } catch (err: any) {
      logger.debug(`[FOMO_MONITOR] Tx parse error ${signature}: ${err.message}`);
    }
  }

  // ─── Wallet management ──────────────────────────────────────────────────

  private async refreshWalletList(): Promise<void> {
    try {
      const wallets = await FomoWalletIndex.getActiveFomoWallets();
      const newMap = new Map<string, FomoTrackedWallet>();
      for (const w of wallets) newMap.set(w.wallet, w);

      const added = wallets.filter(w => !this.activeWallets.has(w.wallet));
      const removed = Array.from(this.activeWallets.keys()).filter(a => !newMap.has(a));

      this.activeWallets = newMap;

      if (added.length > 0) {
        logger.info(`[FOMO_MONITOR] +${added.length} wallets: ${added.map(w => '@'+w.handle).join(', ')} (total: ${newMap.size})`);
      }
      if (removed.length > 0) {
        logger.info(`[FOMO_MONITOR] -${removed.length} wallets removed`);
      }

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
