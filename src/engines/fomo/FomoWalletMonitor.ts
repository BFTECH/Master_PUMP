import { PublicKey } from '@solana/web3.js';
import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { RpcPoolManager } from '../../providers/RpcPoolManager';
import { FomoWalletIndex } from './FomoWalletIndex';
import { StrictBuyDetector } from './StrictBuyDetector';
import { txDeduplicator } from './TransactionDeduplicator';
import { FomoBuyEvent, FomoTrackedWallet } from './types';

class FomoWalletMonitor extends EventEmitter {
  private ws: WebSocket | null = null;
  private pollInterval: NodeJS.Timeout | null = null;
  private refreshInterval: NodeJS.Timeout | null = null;

  private activeWallets: Map<string, FomoTrackedWallet> = new Map();
  private wsSubscriptions: Map<number, string> = new Map();
  private dedupWindowMs = 300_000;
  private pollStats = { cycles: 0, txnsChecked: 0, lastLogTime: 0 };

  // ── Metrics ──────────────────────────────────────────────────────────
  private metrics = {
    transactionsObserved: 0,
    transactionsParsed: 0,
    buyCandidates: 0,
    confirmedBuys: 0,
    rejectedTransfers: 0,
    rejectedSells: 0,
    rejectedNoBaseAsset: 0,
    rejectedUnknown: 0,
    duplicateTransactions: 0,
    historicalTransactionsSkipped: 0,
    telegramAlertsSent: 0,
  };

  private usingWebSocket = false;
  private wsReconnectAttempts = 0;
  private wsReconnectTimer: NodeJS.Timeout | null = null;
  private pollingStarted = false;

  // ── WSS ──────────────────────────────────────────────────────────────

  private getBestWssUrl(): string | null {
    if (config.validationCloudWssUrl) return config.validationCloudWssUrl;
    if (config.quicknodeWssUrl) return config.quicknodeWssUrl;
    if (config.getblockWssUrl) return config.getblockWssUrl;
    return null;
  }

  // ── Start / Stop ─────────────────────────────────────────────────────

  public async start(): Promise<void> {
    logger.info('[FOMO_MONITOR] Starting FomoWalletMonitor (strict mode)...');
    await this.refreshWalletList();

    const wssUrl = this.getBestWssUrl();
    if (wssUrl) this.startWebSocket(wssUrl);
    else logger.warn('[FOMO_MONITOR] No WSS endpoint. Polling only.');

    this.startPolling();

    this.refreshInterval = setInterval(() => {
      this.refreshWalletList().catch(err =>
        logger.error(`[FOMO_MONITOR] Refresh error: ${err.message}`)
      );
    }, 60_000);

    // Periodic cleanup
    setInterval(() => txDeduplicator.cleanMemory(), 600_000);

    logger.info('[FOMO_MONITOR] Started (strict buy detection, persistent dedup, watermark bootstrap)');
  }

  public stop(): void {
    logger.info('[FOMO_MONITOR] Stopping...');
    logger.info(`[FOMO_MONITOR] Metrics: ${JSON.stringify(this.metrics)}`);
    this.closeWebSocket();
    if (this.pollInterval) { clearInterval(this.pollInterval); this.pollInterval = null; }
    if (this.refreshInterval) { clearInterval(this.refreshInterval); this.refreshInterval = null; }
    this.activeWallets.clear();
    this.wsSubscriptions.clear();
  }

  private closeWebSocket(): void {
    if (this.wsReconnectTimer) { clearTimeout(this.wsReconnectTimer); this.wsReconnectTimer = null; }
    if (this.ws) { try { this.ws.close(); } catch {} this.ws = null; }
    this.usingWebSocket = false;
    this.wsSubscriptions.clear();
  }

  // ── WebSocket ────────────────────────────────────────────────────────

  private startWebSocket(wssUrl: string): void {
    if (this.wsReconnectTimer) return;
    this.closeWebSocket();

    this.ws = new WebSocket(wssUrl);

    this.ws.on('open', () => {
      this.usingWebSocket = true;
      this.wsReconnectAttempts = 0;
      this.subscribeAllWallets();
    });

    this.ws.on('message', (data: WebSocket.Data) => {
      try {
        const msg = JSON.parse(data.toString());
        // Handle subscription confirmation
        if (msg.result && typeof msg.result === 'number' && msg.id?.startsWith('sub_')) {
          const addr = msg.id.replace('sub_', '');
          this.wsSubscriptions.set(msg.result, addr);
        }
        // Handle notification
        else if (msg.method === 'accountNotification') {
          const subId = msg.params?.subscription;
          const addr = this.wsSubscriptions.get(subId);
          if (addr) {
            this.pollSingleWallet(addr).catch(err =>
              logger.debug(`[FOMO_MONITOR] Fast poll error for ${addr}: ${err.message}`)
            );
          }
        }
      } catch {}
    });

    this.ws.on('error', (err) => {
      logger.error(`[FOMO_MONITOR] WS error: ${err.message}`);
    });

    this.ws.on('close', (code) => {
      this.usingWebSocket = false;
      this.wsReconnectAttempts++;
      if (this.wsReconnectAttempts >= 3) {
        logger.warn('[FOMO_MONITOR] WS disabled after 3 failures. Polling only.');
        this.closeWebSocket();
        return;
      }
      const backoff = Math.min(5000 * this.wsReconnectAttempts, 30000);
      this.wsReconnectTimer = setTimeout(() => {
        this.wsReconnectTimer = null;
        const nextUrl = this.getBestWssUrl();
        if (nextUrl) this.startWebSocket(nextUrl);
      }, backoff);
    });
  }

  private subscribeAllWallets(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.wsSubscriptions.clear();
    for (const addr of this.activeWallets.keys()) {
      this.ws.send(JSON.stringify({
        jsonrpc: '2.0', id: `sub_${addr}`,
        method: 'accountSubscribe',
        params: [addr, { encoding: 'jsonParsed', commitment: 'confirmed' }],
      }));
    }
    logger.info(`[FOMO_MONITOR] WS subscribed to ${this.activeWallets.size} wallets`);
  }

  // ── Polling ──────────────────────────────────────────────────────────

  private startPolling(): void {
    if (this.pollInterval) clearInterval(this.pollInterval);
    if (this.pollingStarted) return;
    this.pollingStarted = true;

    this.pollInterval = setInterval(() => {
      this.pollRecentTransactions().catch(err =>
        logger.error(`[FOMO_MONITOR] Poll error: ${err.message}`)
      );
    }, 5000);

    logger.info('[FOMO_MONITOR] Polling started (5s interval)');
  }

  private async pollSingleWallet(address: string): Promise<void> {
    try {
      const connection = RpcPoolManager.getConnectionSync('monitoring');
      const signatures = await connection.getSignaturesForAddress(
        new PublicKey(address), { limit: 5 }, 'confirmed'
      );

      const latestNewSig = signatures.find(s => !s.err);
      if (!latestNewSig) return;

      if (!txDeduplicator.isAfterWatermark(address, latestNewSig.signature)) {
        this.metrics.historicalTransactionsSkipped++;
        return;
      }

      this.metrics.transactionsObserved++;
      await this.processTransactionSignature(latestNewSig.signature);
    } catch (err: any) {
      logger.debug(`[FOMO_MONITOR] Single poll error for ${address}: ${err.message}`);
    }
  }

  private async pollRecentTransactions(): Promise<void> {
    if (this.activeWallets.size === 0) return;

    try {
      let cycleTxns = 0;
      // Shuffle addresses to prevent starvation if rate limited
      const addresses = Array.from(this.activeWallets.keys());
      for (let i = addresses.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [addresses[i], addresses[j]] = [addresses[j], addresses[i]];
      }

      for (const address of addresses) {
        try {
          const connection = RpcPoolManager.getConnectionSync('monitoring');
          const signatures = await connection.getSignaturesForAddress(
            new PublicKey(address), { limit: 5 }, 'confirmed'
          );

          const latestNewSig = signatures.find(s => !s.err);
          if (!latestNewSig) continue;

          if (!txDeduplicator.isAfterWatermark(address, latestNewSig.signature)) {
            this.metrics.historicalTransactionsSkipped++;
            continue;
          }

          cycleTxns++;
          this.metrics.transactionsObserved++;
          // Await to avoid flooding if there are many updates
          await this.processTransactionSignature(latestNewSig.signature);
        } catch (err: any) {
          if (err.message?.includes('429')) break; // Stop this cycle on rate limit
        }
      }

      this.pollStats.cycles++;
      this.pollStats.txnsChecked += cycleTxns;

      if (Date.now() - this.pollStats.lastLogTime > 60_000) {
        logger.info(
          `[FOMO_MONITOR] Poll: ${this.pollStats.cycles}c/${this.pollStats.txnsChecked}tx ` +
          `| buys:${this.metrics.confirmedBuys} rejects(tr:${this.metrics.rejectedTransfers} ` +
          `sell:${this.metrics.rejectedSells} noBase:${this.metrics.rejectedNoBaseAsset} ` +
          `unk:${this.metrics.rejectedUnknown}) dup:${this.metrics.duplicateTransactions} ` +
          `histSkip:${this.metrics.historicalTransactionsSkipped} alerts:${this.metrics.telegramAlertsSent}`
        );
        this.pollStats.cycles = 0;
        this.pollStats.txnsChecked = 0;
        this.pollStats.lastLogTime = Date.now();
      }
    } catch {}
  }

  // ── Transaction processing (PIPELINE) ────────────────────────────────

  // POLLING
  //   │
  //   ├── 1. Deduplication (signature already seen?)
  //   ├── 2. Watermark (is this a new transaction for this wallet?)
  //   ├── 3. Fetch + parse transaction
  //   ├── 4. StrictBuyDetector → isBuy?
  //   └── 5. Emit FomoBuyEvent → AlertService → Telegram

  private async processTransactionSignature(signature: string): Promise<void> {
    // ── Step 1: Deduplication (memory + Redis) ──────────────────────
    const isDup = await txDeduplicator.isDuplicate(signature);
    if (isDup) {
      this.metrics.duplicateTransactions++;
      return;
    }

    const detectionStart = Date.now();

    try {
      const connection = RpcPoolManager.getConnectionSync('monitoring');
      const tx = await connection.getParsedTransaction(signature, {
        maxSupportedTransactionVersion: 0,
        commitment: 'confirmed',
      });

      if (!tx) {
        // RPC hasn't indexed the tx yet (common with fast WebSockets).
        // DO NOT mark as processed so it can be retried in the next polling cycle.
        return;
      }
      this.metrics.transactionsParsed++;

      // ── Step 2: Mark as seen immediately (prevent race) ─────────────
      // Only mark processed AFTER we successfully retrieved the transaction.
      await txDeduplicator.markProcessed(signature);

      // Find the monitored wallet in this transaction
      const accountKeys = tx.transaction.message.accountKeys;
      if (!accountKeys?.length) return;

      let monitoredWallet: string | null = null;
      for (const key of accountKeys) {
        const addr = key.pubkey.toBase58();
        if (this.activeWallets.has(addr)) {
          monitoredWallet = addr;
          break;
        }
      }
      
      // Advance watermark for ANY successfully parsed transaction from a monitored wallet.
      // This prevents the poller from infinitely reprocessing sells or transfers.
      if (monitoredWallet) {
        txDeduplicator.advanceWatermark(monitoredWallet, signature);
      } else {
        return;
      }

      // ── Step 3: Strict BUY detection ──────────────────────────────
      const result = StrictBuyDetector.detect(tx, monitoredWallet);
      this.metrics.buyCandidates++;

      if (!result.isBuy) {
        // Track rejection reasons
        if (result.txType === 'TRANSFER') this.metrics.rejectedTransfers++;
        else if (result.txType === 'SWAP_SELL') this.metrics.rejectedSells++;
        else if (result.reason === 'NO_BASE_ASSET_SPENT' || result.reason === 'FEE_ONLY')
          this.metrics.rejectedNoBaseAsset++;
        else this.metrics.rejectedUnknown++;
        return;
      }

      // ── Step 4: Emit BUY event ────────────────────────────────────
      const wallet = this.activeWallets.get(monitoredWallet);
      if (!wallet) return;

      this.metrics.confirmedBuys++;

      const buyEvent: FomoBuyEvent = {
        wallet: monitoredWallet,
        handle: wallet.handle,
        signature,
        slot: tx.slot,
        timestamp: new Date((tx.blockTime || 0) * 1000),
        tokenMint: result.tokenMint || '',
        tokenAmount: result.tokenAmount,
        baseAmount: result.baseAmount,
        tiers: wallet.tiers,
        fomoRank: wallet.fomoRank,
        // ── Detector context (for BuyEventStore) ──────────────────────
        confidence: result.confidence,
        detectionReason: result.reason,
        swapProgramDetected: result.swapProgramDetected,
        swapProgram: this.resolveSwapProgramName(result.programIds),
        // ── Identity context (from in-memory wallet data) ─────────────
        fomoVerified: wallet.verified,
        smartWalletReputation: wallet.ourPerformance?.reputation,
        qualityScore: wallet.ourPerformance?.qualityScore,
        detectionLatencyMs: Date.now() - detectionStart,
      };

      this.emit('buy', buyEvent);

    } catch (err: any) {
      logger.debug(`[FOMO_MONITOR] Tx parse error ${signature}: ${err.message}`);
    }
  }

  // Called by AlertService after successful Telegram send
  public incrementAlertsSent(): void {
    this.metrics.telegramAlertsSent++;
  }

  // ── Swap program name resolution (for BuyEventStore) ────────────────

  private static readonly SWAP_PROGRAM_NAMES: Record<string, string> = {
    '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P': 'PumpFun',
    'JUP6LkbZbjS1jKKwapdH5gNgVG6nUvVfNLnEmyEs8sn': 'Jupiter_v6',
    'JUP2jzNBg6eFquBPNTV7Th1RAAgBhudYJc7sTixx1oh': 'Jupiter_old',
    '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'Raydium_AMM_v4',
    'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK': 'Raydium_CLMM',
    'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C': 'Raydium_CPMM',
    'LBUZKhRxMRw7jLkyKYZFgx8B3mM2LazHjp4JHyFSc3A': 'Meteora_DLMM',
    'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB': 'Meteora',
    'whirLbMiicVd2ack5bCmqGoCb9KYUYLxLBsXiNPjQ9T': 'Orca_Whirlpool',
    '9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP': 'Orca_v2',
    'FLUXubRgkFjVu5D8gEBAK7FUTJcHq1YEGfxB9apL6Ak5': 'FluxBeam',
  };

  private resolveSwapProgramName(programIds: string[]): string | undefined {
    for (const pid of programIds) {
      const name = FomoWalletMonitor.SWAP_PROGRAM_NAMES[pid];
      if (name) return name;
    }
    return undefined;
  }

  // ── Wallet management ───────────────────────────────────────────────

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
        // Watermarks will be established on first poll cycle — no alerts for historical txns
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
}

export const fomoWalletMonitor = new FomoWalletMonitor();
