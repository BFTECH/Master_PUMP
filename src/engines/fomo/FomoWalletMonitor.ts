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
    rpc429: 0,
    coalescedEvents: 0,
    concurrentPollPrevented: 0,
    watermarkRetries: 0,
    watermarkGaps: 0,
    walletsScheduled: 0,
    walletsPolled: 0,
  };

  private activePolls = new Set<string>();
  private pendingPolls = new Set<string>();
  private walletQueue: string[] = [];
  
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
    this.pollingStarted = false;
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
            this.safePollWallet(addr, false).catch(err =>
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
    if (this.pollingStarted) return;
    this.pollingStarted = true;
    this.walletQueue = Array.from(this.activeWallets.keys());
    this.backgroundPollLoop().catch(err => logger.error(`[FOMO_MONITOR] Background loop error: ${err.message}`));
    logger.info('[FOMO_MONITOR] Polling started (Fair background scheduler)');
  }

  private async backgroundPollLoop(): Promise<void> {
    while (this.pollingStarted) {
      if (this.activeWallets.size === 0) {
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }

      const address = this.walletQueue.shift();
      if (!address) {
        this.walletQueue = Array.from(this.activeWallets.keys());
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }

      if (this.activeWallets.has(address)) {
        this.walletQueue.push(address); // Round-robin rotate
        this.metrics.walletsScheduled++;
        try {
          await this.safePollWallet(address, true);
        } catch (err) {
          // ignore, logged inside
        }
      }

      await new Promise(r => setTimeout(r, config.fomoPollIntervalMs)); // Rate limit fair loop
    }
  }

  public async safePollWallet(address: string, isBackground: boolean = false): Promise<void> {
    if (this.activePolls.has(address)) {
      this.metrics.concurrentPollPrevented++;
      if (!isBackground) {
        this.metrics.coalescedEvents++;
        this.pendingPolls.add(address);
      }
      return;
    }

    this.activePolls.add(address);
    try {
      this.metrics.walletsPolled++;
      await this.doPollWallet(address);
    } catch (err: any) {
      logger.debug(`[FOMO_MONITOR] Poll error for ${address}: ${err.message}`);
    } finally {
      this.activePolls.delete(address);
      if (this.pendingPolls.has(address)) {
        this.pendingPolls.delete(address);
        // Execute exactly ONE retry asynchronously for the coalesced events
        setTimeout(() => this.safePollWallet(address, false).catch(() => {}), 100);
      }
    }
  }

  private async doPollWallet(address: string): Promise<void> {
    let signatures: any[] = [];
    const MAX_PAGES = 5;
    const LIMIT_PER_PAGE = 20;

    let watermarkIndex = -1;
    let fetchedAll = false;
    let beforeSig: string | undefined = undefined;
    const watermark = txDeduplicator.getWatermark(address);
    
    // Pagination loop to find watermark
    for (let page = 0; page < MAX_PAGES; page++) {
      let pageSigs: any[] = [];
      try {
        pageSigs = await RpcPoolManager.executeWithTierFallback('monitoring', async (conn) => {
          const opts: any = { limit: LIMIT_PER_PAGE };
          if (beforeSig) opts.before = beforeSig;
          return await conn.getSignaturesForAddress(new PublicKey(address), opts, 'confirmed');
        });
      } catch (err: any) {
        if (err.message?.includes('429')) this.metrics.rpc429++;
        throw err;
      }
      
      if (pageSigs.length === 0) {
        fetchedAll = true; // No more signatures available
        break;
      }
      
      signatures.push(...pageSigs);
      
      if (!watermark) {
        // Bootstrap mode: just need the first page
        break;
      }
      
      watermarkIndex = signatures.findIndex(s => s.signature === watermark);
      if (watermarkIndex !== -1) {
        // Found it!
        break;
      }
      
      if (pageSigs.length < LIMIT_PER_PAGE) {
        // We reached the end of the wallet's history
        fetchedAll = true;
        break;
      }
      
      beforeSig = pageSigs[pageSigs.length - 1].signature;
    }

    this.pollStats.cycles++;
    this.pollStats.txnsChecked += signatures.length;

    let newSigs: any[] = [];

    if (!watermark) {
      // Bootstrap mode: set watermark to the absolute newest valid signature
      const latest = signatures.find(s => !s.err);
      if (latest) {
        txDeduplicator.advanceWatermark(address, latest.signature);
        logger.info(`[FOMO_DEDUP] Wallet ${address.substring(0, 8)} bootstrapped.`);
      }
      return;
    }

    if (watermarkIndex === -1 && !fetchedAll) {
      // Unrecoverable gap! Watermark not found after MAX_PAGES.
      this.metrics.watermarkGaps++;
      logger.warn(`[FOMO_MONITOR] Unrecoverable watermark gap for ${address}. Old watermark: ${watermark}, newest: ${signatures[0]?.signature}, pages fetched: ${MAX_PAGES}, sigs fetched: ${signatures.length}, attempts: ${MAX_PAGES}`);
      // Leave wallet retryable. DO NOT advance watermark.
      return; 
    }

    if (watermarkIndex === -1 && fetchedAll) {
      // Reached the end of history and didn't find watermark. 
      // Could happen if RPC dropped the tx or node pruned it.
      // We process all available signatures.
      this.metrics.watermarkGaps++;
      newSigs = signatures.filter(s => !s.err).reverse();
    } else {
      newSigs = signatures.slice(0, watermarkIndex).filter(s => !s.err).reverse();
    }

    // Process chronologically
    for (const sig of newSigs) {
      this.metrics.transactionsObserved++;
      const success = await this.processTransactionSignature(sig.signature, address);
      if (!success) {
        this.metrics.watermarkRetries++;
        // Halt processing newer signatures for this wallet.
        // The watermark stays strictly behind this failed signature.
        break;
      }
    }

    if (Date.now() - this.pollStats.lastLogTime > 60_000) {
      logger.info(
        `[FOMO_MONITOR] Poll: ${this.pollStats.cycles}c/${this.pollStats.txnsChecked}tx ` +
        `| buys:${this.metrics.confirmedBuys} rejects(tr:${this.metrics.rejectedTransfers} ` +
        `sell:${this.metrics.rejectedSells} noBase:${this.metrics.rejectedNoBaseAsset} ` +
        `unk:${this.metrics.rejectedUnknown}) dup:${this.metrics.duplicateTransactions} ` +
        `histSkip:${this.metrics.historicalTransactionsSkipped} alerts:${this.metrics.telegramAlertsSent} ` +
        `429s:${this.metrics.rpc429} coal:${this.metrics.coalescedEvents} gaps:${this.metrics.watermarkGaps}`
      );
      this.pollStats.cycles = 0;
      this.pollStats.txnsChecked = 0;
      this.pollStats.lastLogTime = Date.now();
    }
  }

  // ── Transaction processing (PIPELINE) ────────────────────────────────

  // POLLING
  //   │
  //   ├── 1. Deduplication (signature already seen?)
  //   ├── 2. Fetch + parse transaction
  //   ├── 3. StrictBuyDetector → isBuy?
  //   ├── 4. Advance watermark
  //   └── 5. Emit FomoBuyEvent → AlertService → Telegram

  private async processTransactionSignature(signature: string, monitoredWallet: string): Promise<boolean> {
    // ── Step 1: Deduplication (memory + Redis) ──────────────────────
    const isDup = await txDeduplicator.isDuplicate(signature);
    if (isDup) {
      this.metrics.duplicateTransactions++;
      txDeduplicator.advanceWatermark(monitoredWallet, signature);
      return true;
    }

    const detectionStart = Date.now();
    let tx;

    try {
      tx = await RpcPoolManager.executeWithTierFallback('parsing', async (conn) => {
        return await conn.getParsedTransaction(signature, {
          maxSupportedTransactionVersion: 0,
          commitment: 'confirmed',
        });
      }, 2);
    } catch (err: any) {
      if (err.message?.includes('429')) this.metrics.rpc429++;
      logger.debug(`[FOMO_MONITOR] RPC error fetching tx ${signature}: ${err.message}`);
      return false; // Retryable failure: DO NOT advance watermark
    }

    if (!tx) {
      // RPC hasn't indexed the tx yet
      return false; // Retryable failure: DO NOT advance watermark
    }
    
    this.metrics.transactionsParsed++;

    // ── Step 2: Mark as seen immediately (prevent race) ─────────────
    await txDeduplicator.markProcessed(signature);
    
    // Confirmed processing up to this point -> advance watermark
    txDeduplicator.advanceWatermark(monitoredWallet, signature);

    try {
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
        return true; 
      }

      // ── Step 4: Emit BUY event ────────────────────────────────────
      const wallet = this.activeWallets.get(monitoredWallet);
      if (!wallet) return true;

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
        walletConfidence: wallet.ourPerformance?.confidence,
        winRate: wallet.ourPerformance?.winRate,
        roi7d: wallet.ourPerformance?.roi7d,
        roi30d: wallet.ourPerformance?.roi30d,
        detectionLatencyMs: Date.now() - detectionStart,
      };

      this.emit('buy', buyEvent);

    } catch (err: any) {
      logger.error(`[FOMO_MONITOR] Parsing error for tx ${signature}: ${err.message}`);
    }
    return true; // Successfully processed regardless of whether it's a buy or parsing failed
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
