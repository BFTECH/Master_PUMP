import { PublicKey } from '@solana/web3.js';
import WebSocket from 'ws';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { writeScopeReport } from './MonitorScopeState';
import { RpcPoolManager, isNonRetryableRpcError } from '../../providers/RpcPoolManager';
import { FomoWalletIndex } from './FomoWalletIndex';
import { signalSourceModeService } from './SignalSourceModeService';
import { StrictBuyDetector } from './StrictBuyDetector';
import { QueueManager } from '../../queue/QueueManager';
import { txDeduplicator } from './TransactionDeduplicator';
import { FomoBuyEvent, FomoTrackedWallet } from './types';

/**
 * Wallet addresses of the curated Top Traders, resolved against a wallet index.
 *
 * Pure and exported so the matching rule is testable: handles are normalised on
 * BOTH sides because FomoIdentity stores them with an optional leading '@', and a
 * silent mismatch here is exactly the bug that left every Top Trader unobserved
 * (0/12 inside the scope), which made the authority evidence unreachable on the
 * monitor path.
 */
export function selectPinnedTopTraderWallets(
  all: Array<{ wallet: string; handle?: string }>,
  topTraders: string[]
): Set<string> {
  if (!Array.isArray(topTraders) || topTraders.length === 0) return new Set();
  const norm = (h: unknown) => String(h ?? '').toLowerCase().replace(/^@+/, '').trim();
  const wanted = new Set(topTraders.map(norm).filter(Boolean));
  if (wanted.size === 0) return new Set();
  return new Set(all.filter(w => wanted.has(norm(w.handle))).map(w => w.wallet));
}

class FomoWalletMonitor extends EventEmitter {
  private ws: WebSocket | null = null;
  private pollInterval: NodeJS.Timeout | null = null;
  private refreshInterval: NodeJS.Timeout | null = null;

  private activeWallets: Map<string, FomoTrackedWallet> = new Map();
  private wsSubscriptions: Map<number, string> = new Map();

  // ── Observation scope (Kolscan top traders) ──────────────────────────────
  // Monitoring every active FomoIdentity (1047, mostly dormant relay wallets)
  // starved the round-robin poll loop and wasted the WS/RPC budget. The Kolscan
  // leaderboard cron rewrites its active-wallet file every 2h, so the scope is
  // re-read whenever the file's mtime changes. That file is written with a
  // plain writeFileSync (NOT atomic), so a torn read is expected: on failure we
  // keep the last known-good scope instead of degrading to "watch everything".
  private scopeWallets: Set<string> | null = null;
  private scopeMtimeMs = 0;
  private scopeLastErrorAt = 0;
  private lastScopedCount = -1;
  private lastPinnedCount = -1;
  private static readonly SCOPE_PATH =
    process.env.KOLSCAN_ACTIVE_WALLETS_PATH ||
    path.resolve(__dirname, '../../../kolscan_active_wallets.json');

  // ── Poll window (see doPollWallet) ──────────────────────────────────────
  // Signatures fetched per poll cycle. getSignaturesForAddress(until: watermark)
  // stops exactly AT the watermark, so a page SHORTER than this means the whole
  // delta fits — i.e. nothing was left behind.
  // 100 signatures ≈ 1s of traffic even for the noisiest wallet (~100/s), which
  // covers the notification→poll latency so a wallet's OWN trade stays inside
  // the window when it lands.
  private static readonly SIGS_PER_POLL = 100;
  private static readonly BOOTSTRAP_SIGS = 10;
  // Background polls to skip after a backlog was detected for a wallet.
  //
  // The cooldown ESCALATES (doubling) while the wallet keeps flooding without
  // ever producing a buy, so a wallet that only gets mentioned ends up costing
  // almost nothing; it RESETS the moment a real buy lands (clearNoiseBackoff).
  // The notification path is NOT affected: a trade still polls immediately
  // regardless of the cooldown, so escalation can never hide a real signal.
  private static readonly BACKLOG_SKIP_BASE_COOLDOWN = 4;
  private static readonly BACKLOG_SKIP_MAX_COOLDOWN = 128; // ≈53 min of background cycles
  private noisyWallets = new Map<string, number>(); // wallet → background polls to skip
  private consecutiveSkips = new Map<string, number>(); // wallet → skipped cycles in a row, no buy

  // ── Noisy-wallet backoff persistence ────────────────────────────────────
  // Without this a restart was a clean slate: every wallet that had earned a
  // long cooldown was polled again at full cadence, so a permanently-spammed
  // wallet re-flooded the poll loop for the first minutes after each deploy.
  //
  // Written through a short debounce rather than flushed on shutdown: the
  // shutdown path is synchronous (process.exit right after stop()), so there is
  // no async window to flush in — the guarantee comes from writing eagerly as
  // the state changes, not from the final save.
  private static readonly NOISY_STATE_KEY = 'pulse:fomo:noisy-backoff';
  // Safety net against orphan entries (e.g. a wallet removed from the scope
  // mid-crash). Comfortably longer than the max cooldown (~53 min) so an
  // escalation can never expire while it is still being applied.
  private static readonly NOISY_STATE_TTL_SEC = 6 * 60 * 60;
  private static readonly NOISY_PERSIST_DEBOUNCE_MS = 3_000;
  private noisyPersistTimer: NodeJS.Timeout | null = null;

  private pollStats = { cycles: 0, txnsChecked: 0, lastLogTime: 0 };
  // Boot time, published with the scope so MonitorScopeHealthCron can allow a
  // short warm-up instead of paging on every deploy.
  private startedAtMs = 0;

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
    // Signatures dropped by the freshness gate: processed (cursor advanced) but
    // too old to be worth a signal (see doPollWallet).
    staleSignalsSkipped: 0,
    telegramAlertsSent: 0,
    rpc429: 0,
    coalescedEvents: 0,
    concurrentPollPrevented: 0,
    watermarkRetries: 0,
    // Signatures the RPC refuses to hand back at any transaction version
    // (permanently unreadable). Skipped — see isUnreadableSignatureError.
    unreadableSignatures: 0,
    // Poll cycles whose delta exceeded the per-cycle window: the oldest tail was
    // skipped because it is third-party mention noise (see doPollWallet).
    backlogSkips: 0,
    // Background polls skipped by the noisy-wallet backoff.
    backlogPollSkips: 0,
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

  // ── WS reconnect backoff ────────────────────────────────────────────────────
  // The socket used to be abandoned FOR THE PROCESS LIFETIME after 3 consecutive
  // closes (~15s of provider hiccup), leaving the monitor polling-only until the
  // next deploy — and with the socket down the noisy-wallet backoff is also
  // disabled, so every wallet was polled at full cadence for hours. We now keep
  // retrying forever with an exponential delay capped at 5 min: cheap when the
  // provider is down, and the realtime path comes back on its own.
  private static readonly WS_RECONNECT_BASE_MS = 5_000;
  private static readonly WS_RECONNECT_MAX_MS = 5 * 60_000;
  // A connection must stay open this long before it counts as "healthy" and
  // resets the attempt counter; otherwise a socket that flaps (open → close
  // within seconds) would restart the backoff from 5s on every open.
  private static readonly WS_STABLE_MS = 60_000;
  private wsOpenedAtMs = 0;

  // ── WSS ──────────────────────────────────────────────────────────────

  private getBestWssUrl(): string | null {
    if (config.validationCloudWssUrl) return config.validationCloudWssUrl;
    if (config.quicknodeWssUrl) return config.quicknodeWssUrl;
    if (config.getblockWssUrl) return config.getblockWssUrl;
    return null;
  }

  // ── Start / Stop ─────────────────────────────────────────────────────

  public async start(): Promise<void> {
    this.startedAtMs = Date.now();
    logger.info('[FOMO_MONITOR] Starting FomoWalletMonitor (strict mode)...');
    await this.refreshWalletList();
    // Restore the escalation earned before the last restart. Loaded AFTER the
    // scope refresh so entries for wallets no longer monitored are dropped.
    await this.loadNoisyState();
    // Restore the per-wallet cursors BEFORE the first poll. Without them every
    // wallet re-bootstraps on restart (adopting the newest signature and
    // processing nothing), so the trades that landed during the restart window
    // were silently skipped.
    const restoredCursors = await txDeduplicator.loadWatermarks();
    if (restoredCursors > 0) {
      logger.info(`[FOMO_MONITOR] Restored ${restoredCursors} wallet watermark(s) from Redis.`);
    }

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
    // Cancel the pending write FIRST: the maps below are cleared silently, so a
    // debounced persist firing after this point would see an empty state and
    // DEL the snapshot, erasing the escalation we are specifically trying to
    // survive the restart with. Writes are eager, so nothing is lost beyond the
    // debounce window (≤3s).
    if (this.noisyPersistTimer) { clearTimeout(this.noisyPersistTimer); this.noisyPersistTimer = null; }
    // Cleared silently (before closeWebSocket) because on shutdown there is
    // nothing left to poll: the "WebSocket down" warning belongs to an outage,
    // and logging it on every restart would mask the real thing.
    this.noisyWallets.clear();
    this.consecutiveSkips.clear();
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
    this.dropBackoffOnWsLoss();
  }

  /**
   * The websocket is our realtime trigger, and the backoff is only safe because
   * accountNotification bypasses it. Once the socket is gone, polling is the
   * only path a trade can travel, so every wallet must return to full cadence
   * immediately — otherwise one escalated to ~53 min of cooldown would stay
   * blind for the whole outage. (registerBacklogSkip also refuses to apply NEW
   * cooldowns while the socket is down, and keeps the streak history.)
   */
  private dropBackoffOnWsLoss(): void {
    if (this.noisyWallets.size === 0) return;
    logger.warn(
      `[FOMO_MONITOR] WebSocket down → clearing the backoff of ${this.noisyWallets.size} wallet(s); ` +
      `polling all at full cadence until it reconnects.`
    );
    this.noisyWallets.clear();
    // Persist the cleared cooldowns (the streaks survive) so a restart during
    // the outage does not restore a cooldown the outage already dropped.
    this.scheduleNoisyPersist();
  }

  // ── WebSocket ────────────────────────────────────────────────────────

  private startWebSocket(wssUrl: string): void {
    if (this.wsReconnectTimer) return;
    this.closeWebSocket();

    const socket = new WebSocket(wssUrl);
    this.ws = socket;

    this.ws.on('open', () => {
      this.usingWebSocket = true;
      this.wsOpenedAtMs = Date.now();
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
      // A socket we already replaced (closeWebSocket → new startWebSocket) must
      // not touch the live one's state nor schedule a reconnect of its own.
      if (this.ws !== null && this.ws !== socket) return;
      this.usingWebSocket = false;
      // Immediately, not on the next reconnect attempt: the reconnect may be
      // scheduled minutes out and until it runs the escalated wallets would
      // still be skipped by the background loop.
      this.dropBackoffOnWsLoss();
      if (!this.pollingStarted) return; // stop() in progress: do not reschedule
      // Only a connection that lived long enough resets the backoff.
      if (this.wsOpenedAtMs > 0 && Date.now() - this.wsOpenedAtMs >= FomoWalletMonitor.WS_STABLE_MS) {
        this.wsReconnectAttempts = 0;
      }
      this.wsOpenedAtMs = 0;
      this.wsReconnectAttempts++;
      const backoff = Math.min(
        FomoWalletMonitor.WS_RECONNECT_BASE_MS * Math.pow(2, this.wsReconnectAttempts - 1),
        FomoWalletMonitor.WS_RECONNECT_MAX_MS
      );
      logger.warn(
        `[FOMO_MONITOR] WS closed (code ${code}); attempt ${this.wsReconnectAttempts} — ` +
        `reconnecting in ${Math.round(backoff / 1000)}s (polling covers the gap).`
      );
      if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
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
    this.subscribeWallets(Array.from(this.activeWallets.keys()));
    logger.info(`[FOMO_MONITOR] WS subscribed to ${this.activeWallets.size} wallets`);
  }

  private subscribeWallets(addresses: string[]): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || addresses.length === 0) return;
    for (const addr of addresses) {
      this.ws.send(JSON.stringify({
        jsonrpc: '2.0', id: `sub_${addr}`,
        method: 'accountSubscribe',
        params: [addr, { encoding: 'jsonParsed', commitment: 'confirmed' }],
      }));
    }
  }

  /**
   * Explicitly drops wallets that left the observation scope. Without this the
   * server-side subscriptions leak: the Kolscan scope rotates ~14 wallets every
   * 2h, so re-subscribing the whole list on every rotation left the old
   * subscriptions alive forever (accumulating dead subs and their traffic).
   */
  private unsubscribeWallets(addresses: string[]): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || addresses.length === 0) return;
    const leaving = new Set(addresses);
    let n = 0;
    for (const [subId, addr] of this.wsSubscriptions.entries()) {
      if (!leaving.has(addr)) continue;
      this.ws.send(JSON.stringify({
        jsonrpc: '2.0', id: `unsub_${subId}`,
        method: 'accountUnsubscribe',
        params: [subId],
      }));
      this.wsSubscriptions.delete(subId);
      n++;
    }
    if (n > 0) logger.info(`[FOMO_MONITOR] WS unsubscribed ${n} wallet(s) that left the scope`);
  }

  /**
   * Re-reads the Kolscan scope file when its mtime changed. Returns the last
   * known-good wallet set, or null when it has never loaded successfully.
   */
  private ensureScopeLoaded(): Set<string> | null {
    const file = FomoWalletMonitor.SCOPE_PATH;
    try {
      const stat = fs.statSync(file);
      if (this.scopeWallets && stat.mtimeMs === this.scopeMtimeMs) return this.scopeWallets;

      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const addrs: string[] = Array.isArray(parsed?.wallets)
        ? parsed.wallets
            .map((w: any) => w?.wallet)
            .filter((a: any) => typeof a === 'string' && a.length > 0)
        : [];
      if (addrs.length === 0) throw new Error('scope file contains no wallets');

      this.scopeWallets = new Set(addrs);
      this.scopeMtimeMs = stat.mtimeMs;
      logger.info(`[FOMO_MONITOR] Observation scope loaded: ${this.scopeWallets.size} Kolscan wallets (${file})`);
      return this.scopeWallets;
    } catch (err: any) {
      // The refresh loop retries every 60s — rate-limit the noise to one line
      // per 5 min while keeping the failure visible.
      if (Date.now() - this.scopeLastErrorAt > 5 * 60_000) {
        this.scopeLastErrorAt = Date.now();
        logger.error(
          `[FOMO_MONITOR] Cannot read Kolscan scope (${file}): ${err.message}. ` +
          `Keeping the last known-good scope (${this.scopeWallets?.size ?? 0} wallets).`
        );
      }
      return this.scopeWallets;
    }
  }

  /**
   * The wallets the monitor should actually observe: the active FOMO identities
   * INTERSECTED with the Kolscan trader scope, UNION the curated Top Traders.
   *
   * WHY THE TOP TRADERS ARE PINNED IN
   * The classifier needs `hasTopTrader` to be reachable, and it is the only
   * evidence that can produce SUPER_MOON or a FOMO_TOP_TRADER-tier alert. But the
   * two universes are separate: Top Traders are selected from FOMO identities,
   * while the observed scope comes from the Kolscan leaderboard. Measured on
   * 2026-09-15 the overlap was 0/12 — no Top Trader was being watched at all, so
   * the authority evidence could not exist BY CONSTRUCTION on the monitor path.
   *
   * Pinning costs a handful of extra subscriptions and resolves a real unknown:
   * their 30-day trade history reaches us only through fomo_feed_signal, which
   * means we have never watched them on-chain and therefore cannot yet say whether
   * they trade there. Watching them is the only way to find out.
   *
   * NOTE: this removes just ONE of the two blockers. Over 30 days / 1730 tokens,
   * Top Traders appeared in only 7 tokens and ALWAYS alone (never a second
   * co-investor), while SUPER_MOON needs >= 2 Top Traders or 1 Top Trader + 1
   * other smart-money wallet inside the same 5-min window. Pinning makes the
   * evidence reachable; it does not, by itself, make SUPER_MOON fire.
   *
   * If the scope has never loaded we fall back to every active identity (legacy
   * behaviour) rather than monitoring nothing: a degraded-but-alive monitor
   * beats a silent outage, and ensureScopeLoaded() already logged the failure.
   */
  private async resolveMonitoredWallets(): Promise<FomoTrackedWallet[]> {
    const all = await FomoWalletIndex.getActiveFomoWallets();
    const scope = this.ensureScopeLoaded();
    if (!scope) {
      this.publishScopeReport(all.length, all.length, 0);
      return all;
    }

    const pinned = await this.resolvePinnedTopTraderWallets(all);

    const filtered = all.filter(w => scope.has(w.wallet) || pinned.has(w.wallet));

    // Heartbeat for MonitorScopeHealthCron. Published on EVERY resolution, not only
    // when the count changes, so the watchdog can also tell staleness (a wedged or
    // dead monitor) from a genuinely small scope.
    this.publishScopeReport(filtered.length, all.length, pinned.size);

    if (filtered.length !== this.lastScopedCount || pinned.size !== this.lastPinnedCount) {
      this.lastScopedCount = filtered.length;
      this.lastPinnedCount = pinned.size;
      logger.info(
        `[FOMO_MONITOR] Scope: monitoring ${filtered.length}/${all.length} active identities ` +
        `(${all.length - filtered.length} out of Kolscan scope — dormant for our purposes; ` +
        `${pinned.size} Top Trader(s) pinned in)`
      );
    }
    return filtered;
  }

  /**
   * Publishes the scope this monitor is actually polling, for the watchdog.
   *
   * Fire-and-forget on purpose: the report is telemetry, and a Redis hiccup must
   * never delay or fail a scope resolution.
   */
  private publishScopeReport(scoped: number, total: number, pinned: number): void {
    writeScopeReport({ scoped, total, pinned, startedAtMs: this.startedAtMs, atMs: Date.now() })
      .catch(err => logger.debug(`[FOMO_MONITOR] scope report publish error: ${err.message}`));
  }

  /**
   * Wallet addresses of the curated Top Traders, resolved against the wallet
   * index we already hold (no extra query). Handles are normalised on both sides
   * because FomoIdentity stores them with an optional leading '@'.
   *
   * A failure here degrades to "nothing pinned" rather than throwing: losing the
   * pins must never take the monitor's scope down with it.
   */
  private async resolvePinnedTopTraderWallets(all: FomoTrackedWallet[]): Promise<Set<string>> {
    try {
      const topTraders = await signalSourceModeService.getTopTraders();
      return selectPinnedTopTraderWallets(all, topTraders || []);
    } catch (err: any) {
      logger.warn(`[FOMO_MONITOR] Could not resolve Top Traders to pin: ${err.message}`);
      return new Set();
    }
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

        // Noisy-wallet backoff: the last poll found a backlog of third-party
        // transactions merely MENTIONING this wallet. Its own trades are pushed
        // to us by accountNotification (which bypasses this cooldown), so we can
        // safely poll it less often from the safety-net loop.
        const cooldown = this.noisyWallets.get(address) ?? 0;
        if (cooldown > 0) {
          this.noisyWallets.set(address, cooldown - 1);
          this.metrics.backlogPollSkips++;
        } else {
          this.metrics.walletsScheduled++;
          try {
            await this.safePollWallet(address, true);
          } catch (err) {
            // ignore, logged inside
          }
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

  /**
   * True when a signature is too old to be worth an actionable signal.
   *
   * `blockTime` is epoch SECONDS (as returned by getSignaturesForAddress). A
   * missing/null value is treated as FRESH: RPCs occasionally omit it, and we
   * must not discard a live trade just because we cannot date it.
   */
  private isStaleSignature(blockTime?: number | null): boolean {
    if (!blockTime) return false;
    return Date.now() - blockTime * 1000 > config.fomoMaxSignalAgeMs;
  }

  /**
   * Fetches signatures NEWER than `until` (exclusive), newest-first.
   *
   * Verified against the live RPC: the bound is exclusive and a result SHORTER
   * than `limit` proves the bound was reached — which is what makes the poll
   * terminate without the "search for the watermark" pagination that used to
   * give up and blind the wallet.
   */
  private async fetchSignatures(address: string, limit: number, until?: string): Promise<any[]> {
    return await RpcPoolManager.executeWithTierFallback('monitoring', async (conn) => {
      const opts: any = { limit };
      if (until) opts.until = until;
      return await conn.getSignaturesForAddress(new PublicKey(address), opts, 'confirmed');
    });
  }

  private async doPollWallet(address: string): Promise<void> {
    const watermark = txDeduplicator.getWatermark(address);

    // ── Bootstrap ───────────────────────────────────────────────────────────
    // No watermark yet → adopt the newest signature and process NOTHING, so a
    // wallet's whole history is never replayed as fresh signals.
    if (!watermark) {
      let head: any[] = [];
      try {
        head = await this.fetchSignatures(address, FomoWalletMonitor.BOOTSTRAP_SIGS);
      } catch (err: any) {
        if (err.message?.includes('429')) this.metrics.rpc429++;
        throw err;
      }
      const latest = head.find(s => !s.err);
      if (latest) {
        txDeduplicator.advanceWatermark(address, latest.signature);
        logger.info(`[FOMO_DEDUP] Wallet ${address.substring(0, 8)} bootstrapped.`);
      }
      return;
    }

    this.pollStats.cycles++;

    // ── Pending window: ONE RPC call, only what is newer than the watermark ──
    let pending: any[] = [];
    try {
      pending = await this.fetchSignatures(address, FomoWalletMonitor.SIGS_PER_POLL, watermark);
    } catch (err: any) {
      if (err.message?.includes('429')) this.metrics.rpc429++;
      throw err;
    }
    if (pending.length === 0) return;

    // A FULL page means the delta is bigger than the window: older-but-still-new
    // signatures exist beyond it.
    const truncated = pending.length >= FomoWalletMonitor.SIGS_PER_POLL;
    const chronological = [...pending].reverse(); // oldest → newest
    this.pollStats.txnsChecked += chronological.length;

    for (const sig of chronological) {
      if (sig.err) {
        // Failed on-chain: nothing to detect, advance past it.
        txDeduplicator.advanceWatermark(address, sig.signature);
        continue;
      }

      // ── Freshness gate ────────────────────────────────────────────────────
      // Cursor persistence means a restart resumes from the last processed
      // signature and re-processes the downtime gap. A trade from hours ago is
      // no longer actionable (the token already moved) and only costs an
      // enrichment call — the feed path guards this exact case too.
      // The signature's OWN blockTime is used so stale entries are skipped
      // BEFORE the getParsedTransaction round-trip, and the cursor is still
      // advanced, so the gap closes and the poll can never stall.
      if (this.isStaleSignature(sig.blockTime)) {
        this.metrics.staleSignalsSkipped++;
        txDeduplicator.advanceWatermark(address, sig.signature);
        continue;
      }

      this.metrics.transactionsObserved++;
      const ok = await this.processTransactionSignature(sig.signature, address);
      if (!ok) {
        // Retryable (RPC hiccup / tx not indexed yet): leave the watermark
        // behind so this signature is retried. We never skip past a tx we
        // failed to READ.
        this.metrics.watermarkRetries++;
        this.logPollStats();
        return;
      }
    }
    // Normal completion leaves the watermark at the NEWEST signature of the
    // window (each success advances it), so the loop above can never stall.

    // ── Backlog skip: bounded work, never blind ─────────────────────────────
    // Historical bug: when the watermark was not found within N pages the poll
    // returned WITHOUT advancing, so a wallet mentioned in thousands of
    // third-party transactions per minute stayed stuck forever — every cycle
    // re-reported the same gap and never detected anything again.
    //
    // We now process the newest window (where the wallet's OWN trades live,
    // especially right after an accountNotification) and deliberately skip the
    // older tail: measured on the affected wallets, it is pure mention noise
    // (1000+ signatures per 25s, none signed by the wallet, none a swap).
    if (truncated) {
      const { streak, cooldown } = this.registerBacklogSkip(address);
      const backoffMsg = cooldown > 0
        ? `Streak ${streak} without a buy → backing off ${cooldown} background polls.`
        : `WebSocket DOWN → NOT backing off (polling is the only detection path).`;
      logger.info(
        `[FOMO_MONITOR] [BACKLOG_SKIP] ${address.substring(0, 8)}… had ≥${FomoWalletMonitor.SIGS_PER_POLL} new ` +
        `signatures this cycle (third-party mention noise). Processed the newest ${chronological.length} and ` +
        `moved the watermark forward — no stall. ${backoffMsg} Total skips: ${this.metrics.backlogSkips}`
      );
    } else {
      // The delta fit the window: this poll was productive/quiet, so the wallet
      // is no longer flooding — drop any escalation it had accumulated.
      this.clearNoiseBackoff(address);
    }

    this.logPollStats();
  }

  /**
   * Records a backlog cycle for a wallet and returns the (escalating) cooldown.
   *
   * Doubling per consecutive skip is what makes a permanently-spammed wallet
   * nearly free to watch, while a wallet that trades regularly never escalates:
   * its next buy clears the streak.
   */
  private registerBacklogSkip(address: string): { streak: number; cooldown: number } {
    this.metrics.backlogSkips++;

    // ── Safety valve: never back off without the realtime trigger ──────────
    // accountNotification is what makes the cooldown safe, because it bypasses
    // it. With the socket down the background poll is the ONLY way a trade can
    // be seen, so backing off would silently turn a late signal into a lost
    // one. No cooldown is applied, and the streak is left untouched: the outage
    // must not inflate a wallet's noise history either.
    if (!this.usingWebSocket) {
      return { streak: this.consecutiveSkips.get(address) ?? 0, cooldown: 0 };
    }

    const streak = (this.consecutiveSkips.get(address) ?? 0) + 1;
    this.consecutiveSkips.set(address, streak);
    const cooldown = Math.min(
      FomoWalletMonitor.BACKLOG_SKIP_BASE_COOLDOWN * Math.pow(2, streak - 1),
      FomoWalletMonitor.BACKLOG_SKIP_MAX_COOLDOWN
    );
    this.noisyWallets.set(address, cooldown);
    this.scheduleNoisyPersist();
    return { streak, cooldown };
  }

  /**
   * Stops backing a wallet off: the delta fit the window, or a real BUY landed.
   * Called from the buy path so a detected trade always restores normal polling.
   */
  private clearNoiseBackoff(address: string): void {
    if (!this.noisyWallets.has(address) && !this.consecutiveSkips.has(address)) return;
    this.noisyWallets.delete(address);
    this.consecutiveSkips.delete(address);
    this.scheduleNoisyPersist();
    logger.debug(`[FOMO_MONITOR] Noise backoff cleared for ${address.substring(0, 8)}…`);
  }

  /**
   * Loads the escalation snapshot persisted by a previous run.
   *
   * A missing or unreadable snapshot is NOT fatal: the monitor simply starts
   * with a clean slate and rebuilds the escalation from the next skips.
   */
  private async loadNoisyState(): Promise<void> {
    try {
      const redis = QueueManager.getRedisConnection();
      const raw = await redis.get(FomoWalletMonitor.NOISY_STATE_KEY);
      if (!raw) return;

      const parsed = JSON.parse(raw) as Record<string, { streak?: number; cooldown?: number }>;
      let restored = 0;
      for (const [addr, st] of Object.entries(parsed)) {
        // Only wallets still in the observation scope: entries for wallets that
        // left the Kolscan rotation must not be resurrected.
        if (!this.activeWallets.has(addr)) continue;
        const streak = Math.max(0, Math.floor(Number(st?.streak) || 0));
        const cooldown = Math.max(0, Math.floor(Number(st?.cooldown) || 0));
        if (streak > 0) this.consecutiveSkips.set(addr, streak);
        if (cooldown > 0) this.noisyWallets.set(addr, cooldown);
        restored++;
      }
      if (restored > 0) {
        logger.info(
          `[FOMO_MONITOR] Restored noise backoff for ${restored} wallet(s) from Redis ` +
          `(${this.noisyWallets.size} with an active cooldown).`
        );
      }
    } catch (err: any) {
      logger.warn(`[FOMO_MONITOR] Could not restore noise backoff: ${err.message}`);
    }
  }

  /**
   * Coalesces bursts of state changes into one write every few seconds, so a
   * wallet flooding the poll loop cannot turn into a Redis write per skip.
   */
  private scheduleNoisyPersist(): void {
    if (this.noisyPersistTimer) return;
    this.noisyPersistTimer = setTimeout(() => {
      this.noisyPersistTimer = null;
      this.persistNoisyState().catch(err =>
        logger.debug(`[FOMO_MONITOR] Noise backoff persist error: ${err.message}`)
      );
    }, FomoWalletMonitor.NOISY_PERSIST_DEBOUNCE_MS);
  }

  /**
   * Writes the current escalation snapshot. Only wallets still monitored are
   * persisted, so the snapshot stays bounded as the Kolscan scope rotates; an
   * empty snapshot deletes the key instead of storing an empty object.
   */
  private async persistNoisyState(): Promise<void> {
    // With no observation scope every entry would be pruned, so an empty result
    // would mean "cannot see anything" rather than "nothing is noisy". Bail out
    // instead of erasing the snapshot — this is what a poll in flight landing
    // just after stop() would otherwise trigger.
    if (this.activeWallets.size === 0) return;

    const snapshot: Record<string, { streak: number; cooldown: number }> = {};
    const wallets = new Set([...this.noisyWallets.keys(), ...this.consecutiveSkips.keys()]);
    for (const addr of wallets) {
      if (!this.activeWallets.has(addr)) continue;
      snapshot[addr] = {
        streak: this.consecutiveSkips.get(addr) ?? 0,
        cooldown: this.noisyWallets.get(addr) ?? 0,
      };
    }

    const redis = QueueManager.getRedisConnection();
    if (Object.keys(snapshot).length === 0) {
      await redis.del(FomoWalletMonitor.NOISY_STATE_KEY);
    } else {
      await redis.set(
        FomoWalletMonitor.NOISY_STATE_KEY,
        JSON.stringify(snapshot),
        'EX',
        FomoWalletMonitor.NOISY_STATE_TTL_SEC
      );
    }
  }

  private logPollStats(): void {
    if (Date.now() - this.pollStats.lastLogTime <= 60_000) return;
    logger.info(
      `[FOMO_MONITOR] Poll: ${this.pollStats.cycles}c/${this.pollStats.txnsChecked}tx ` +
      `| buys:${this.metrics.confirmedBuys} rejects(tr:${this.metrics.rejectedTransfers} ` +
      `sell:${this.metrics.rejectedSells} noBase:${this.metrics.rejectedNoBaseAsset} ` +
      `unk:${this.metrics.rejectedUnknown}) dup:${this.metrics.duplicateTransactions} ` +
      `histSkip:${this.metrics.historicalTransactionsSkipped} stale:${this.metrics.staleSignalsSkipped} ` +
      `alerts:${this.metrics.telegramAlertsSent} ` +
      `429s:${this.metrics.rpc429} coal:${this.metrics.coalescedEvents} ` +
      `unread:${this.metrics.unreadableSignatures} ` +
      `backlog:${this.metrics.backlogSkips} pollSkip:${this.metrics.backlogPollSkips} ` +
      `noisy:${this.noisyWallets.size}`
    );
    this.pollStats.cycles = 0;
    this.pollStats.txnsChecked = 0;
    this.pollStats.lastLogTime = Date.now();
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
          maxSupportedTransactionVersion: config.solanaMaxTxVersion,
          commitment: 'confirmed',
        });
      }, 2);
    } catch (err: any) {
      if (err.message?.includes('429')) this.metrics.rpc429++;

      // ── Permanently unreadable signature: SKIP, never stall ────────────────
      // A transaction whose version the RPC will not hand back can never become
      // readable — the request parameters, not the endpoint, are the problem. The
      // default "return false" would leave the watermark behind, so the next poll
      // would hit the SAME signature, fail again, and the wallet would stall
      // forever (the exact "this wallet went silent" symptom). Advancing past it
      // loses one historic tx, which is strictly better than losing the wallet.
      if (FomoWalletMonitor.isUnreadableSignatureError(err)) {
        this.metrics.unreadableSignatures++;
        txDeduplicator.advanceWatermark(monitoredWallet, signature);
        logger.warn(
          `[FOMO_MONITOR] [SKIP_UNREADABLE] ${monitoredWallet.substring(0, 8)}… sig=${signature} is unreadable ` +
          `(${err.message}) — advanced past it so the poll cannot stall. Total: ${this.metrics.unreadableSignatures}`
        );
        return true;
      }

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

      // A real BUY proves this wallet is worth watching at full cadence, so the
      // noisy-wallet escalation is reset (see registerBacklogSkip).
      this.clearNoiseBackoff(monitoredWallet);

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

  /**
   * True when a signature can NEVER be read, so the poll must skip it instead of
   * retrying it forever.
   *
   * The RPC states this explicitly — e.g. "Transaction version (1) is not
   * supported by the requesting client. Please try the request again with the
   * following configuration parameter: maxSupportedTransactionVersion: 1". The
   * cause is the REQUEST (our version cap), not endpoint health, so no retry
   * against another endpoint can ever succeed. Retrying it is what leaves the
   * watermark behind and stalls the wallet permanently.
   *
   * Deliberately narrow: transient failures (timeouts, 429s, "not indexed yet",
   * network errors) must keep returning false so the signature is retried.
   *
   * Delegates to the pool's predicate so BOTH shapes of the version problem are
   * covered: the server's "not supported by the requesting client" AND the
   * client-side superstruct rejection ("At path: version -- … received: 1")
   * that web3.js throws when the node returns a version it cannot deserialize.
   * The second one was NOT matched before, so those signatures were retried
   * forever and stalled the wallet cursor (the exact symptom this guard exists
   * to prevent).
   */
  static isUnreadableSignatureError(err: any): boolean {
    return isNonRetryableRpcError(err);
  }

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
      const wallets = await this.resolveMonitoredWallets();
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
        for (const addr of removed) {
          this.noisyWallets.delete(addr);
          this.consecutiveSkips.delete(addr);
        }
        // Prune the departed wallets from the persisted snapshot too.
        this.scheduleNoisyPersist();
        logger.info(`[FOMO_MONITOR] -${removed.length} wallets removed`);
      }

      // Incremental subscription: subscribe only the wallets that ENTERED the
      // scope and explicitly unsubscribe the ones that LEFT it.
      if (this.usingWebSocket && (added.length > 0 || removed.length > 0)) {
        this.unsubscribeWallets(removed);
        this.subscribeWallets(added.map(w => w.wallet));
      }
    } catch (err: any) {
      logger.error(`[FOMO_MONITOR] Refresh error: ${err.message}`);
    }
  }
}

export const fomoWalletMonitor = new FomoWalletMonitor();
