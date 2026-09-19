/**
 * FomoFeedSignalSource — realtime signal source keyed by HANDLE, not wallet.
 * ============================================================================
 * Reads the FOMO swap feed (FomoTradeEvent, ingested from /v2/users/{id}/swaps)
 * and emits BUY signals into the existing ConvergenceDetector pipeline.
 *
 * Why: the on-chain wallet monitor (FomoWalletMonitor) watches
 * `FomoIdentity.wallet`, which is the user's CONNECTED/identity wallet — mostly
 * dormant on-chain (see the forensic audit). The actual swaps execute through
 * FOMO's relay, so the FEED is the only realtime record of a handle's activity.
 *
 * It emits the same 'buy' event shape as FomoWalletMonitor, so it plugs into
 * `ConvergenceDetector.registerFomoBuy` and the BuyEvent ledger unchanged.
 *
 * Direction is derived from the swap legs (SOL/USDC/USDT quote) via the shared
 * `analyzeLegs` — no GeckoTerminal, no RPC, no on-chain matching required.
 */
import { EventEmitter } from 'events';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import FomoTradeEvent from '../../models/FomoTradeEvent';
import FomoIdentity, { FomoTier } from '../../models/FomoIdentity';
import SmartWallet from '../../models/SmartWallet';
import { analyzeLegs } from './attributionCore';
import { FomoBuyEvent } from './types';

interface IdentityMeta {
  wallet: string;
  tiers: FomoTier[];
  verified: boolean;
  followers: number;
  // ── Smart Money evidence (from SmartWallet, the existing wallet-intelligence
  // source of truth). Attached to every BUY event so the convergence pipeline
  // can classify SMART_MONEY / FOMO_SMART_MONEY without extra lookups. UNKNOWN
  // (undefined) when SmartWallet has no record — never a fabricated false.
  smartWalletReputation?: string;
  winRate?: number;
  tradesObserved?: number;
  roi7d?: number;
  roi30d?: number;
  qualityScore?: number;
}

class FomoFeedSignalSource extends EventEmitter {
  private isRunning = false;
  private timer: NodeJS.Timeout | null = null;
  private watermarkMs = 0; // never backfill events older than this (time-sensitive)
  private lastIdentityRefresh = 0;
  private identityByHandle = new Map<string, IdentityMeta>();
  // Embudo del feed, por pasada: así cada descarte es visible y contable (antes
  // solo se veía "emitted N" y el resto del embudo era invisible).
  private funnel = { stale: 0, nonSolana: 0, notBuy: 0, noIdentity: 0 };

  public async start(): Promise<void> {
    if (this.isRunning) return;
    if (!config.feedSignalEnabled || config.signalProvider === 'disabled') {
      logger.warn('[FEED_SIGNAL] disabled (FEED_SIGNAL=false or SIGNAL_PROVIDER=disabled). No feed-based signals will be emitted.');
      return;
    }
    this.isRunning = true;
    // Only process events from the last window on boot — the historical backlog
    // is NOT replayed as "new" signals (that would spam the convergence buffer).
    this.watermarkMs = Date.now() - config.feedSignalWindowMs;
    await this.refreshIdentities();
    logger.info('[FEED_SIGNAL] started (handle→trade signal source, no wallet required)');
    this.loop();
  }

  public stop(): void {
    this.isRunning = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    logger.info('[FEED_SIGNAL] stopped');
  }

  private async refreshIdentities(): Promise<void> {
    try {
      // Proyección: este refresco corre en pulse-fomo (128MB de heap). Los
      // documentos de FomoIdentity arrastran avatar, bio, previousWallets,
      // previousHandles… y SmartWallet su discoveryMetadata; sin `.select()`
      // cada pasada materializaba ~1000 docs completos (la misma carga de
      // ~27-36MB por ciclo que ya se midió y proyectó en FomoWalletIndex).
      // Solo se leen los campos que IdentityMeta consume.
      const identities = await FomoIdentity.find({ isActive: true })
        .select('handle wallet tiers verified followers')
        .lean();
      this.identityByHandle.clear();

      // Batch-load SmartWallet records for all active identity wallets so the
      // SMART MONEY evidence is attached without per-event RPC/API queries.
      const walletAddresses = (identities as any[])
        .map((i: any) => i.wallet)
        .filter(Boolean);
      const smartWallets = await SmartWallet.find({
        address: { $in: walletAddresses },
      })
        .select('address reputation winRate tradesObserved roi7d roi30d qualityScore')
        .lean();
      const swByAddress = new Map(
        (smartWallets as any[]).map((sw: any) => [sw.address, sw])
      );

      for (const i of identities as any[]) {
        if (!i.handle || !i.wallet) continue;
        const sw = swByAddress.get(i.wallet) as any;
        this.identityByHandle.set(String(i.handle).toLowerCase().replace(/^@/, ''), {
          wallet: i.wallet,
          tiers: Array.isArray(i.tiers) ? i.tiers : [],
          verified: !!i.verified,
          followers: Number(i.followers) || 0,
          smartWalletReputation: sw?.reputation || undefined,
          winRate: sw?.winRate !== undefined ? Number(sw.winRate) : undefined,
          tradesObserved: sw?.tradesObserved !== undefined ? Number(sw.tradesObserved) : undefined,
          roi7d: sw?.roi7d !== undefined ? Number(sw.roi7d) : undefined,
          roi30d: sw?.roi30d !== undefined ? Number(sw.roi30d) : undefined,
          qualityScore: sw?.qualityScore !== undefined ? Number(sw.qualityScore) : undefined,
        });
      }
      this.lastIdentityRefresh = Date.now();
    } catch (err: any) {
      logger.error(`[FEED_SIGNAL] identity refresh error: ${err.message}`);
    }
  }

  private async loop(): Promise<void> {
    if (!this.isRunning) return;
    try {
      if (Date.now() - this.lastIdentityRefresh >= config.feedSignalIdentityRefreshMs) {
        await this.refreshIdentities();
      }

      // Cursor seguro: ingestedAt (momento en que NUESTRO scraper recibió el
      // swap) es monotónico; createdAt es el timestamp del swap según fomo y
      // puede llegar desordenado (relay / re-crawl), dejando eventos tardíos
      // detrás del watermark para siempre. Eventos pre-fix sin ingestedAt
      // caen por createdAt (mismo comportamiento anterior).
      const events = await FomoTradeEvent.find({
        feedSignaledAt: { $exists: false },
        $or: [
          { ingestedAt: { $gte: new Date(this.watermarkMs) } },
          { ingestedAt: { $exists: false }, createdAt: { $gte: new Date(this.watermarkMs) } },
        ],
      }).sort({ ingestedAt: 1, createdAt: 1 }).limit(100).lean();

      let emitted = 0;
      for (const ev of events as any[]) {
        // El watermark avanza con el cursor monotónico real (ingestedAt); para
        // eventos legacy sin ingestedAt se usa createdAt como aproximación.
        const evTime = new Date(ev.ingestedAt || ev.createdAt).getTime();
        if (evTime > this.watermarkMs) this.watermarkMs = evTime;

        if (await this.processEvent(ev)) emitted++;

        // Idempotent: mark as signaled regardless, so a bad event is never retried.
        await FomoTradeEvent.updateOne(
          { _id: ev._id },
          { $set: { feedSignaledAt: new Date() } }
        );
      }
      if (events.length > 0) {
        const f = this.funnel;
        logger.info(
          `[FEED_SIGNAL] processed ${events.length} events, emitted ${emitted} BUY signals — ` +
          `descartados: ${f.stale} viejos(>${Math.round(config.feedSignalMaxAgeMs / 60000)}min), ` +
          `${f.nonSolana} no-Solana, ${f.notBuy} no-BUY, ${f.noIdentity} sin identidad`
        );
      }
      this.funnel = { stale: 0, nonSolana: 0, notBuy: 0, noIdentity: 0 };
    } catch (err: any) {
      logger.error(`[FEED_SIGNAL] loop error: ${err.message}`);
    }
    this.timer = setTimeout(() => this.loop(), config.feedSignalPollIntervalMs);
  }

  /**
   * Converts a FomoTradeEvent into a BUY signal if it is a quote→token buy from
   * a known active handle. Returns true if a signal was emitted.
   */
  private async processEvent(ev: any): Promise<boolean> {
    // 0. FRESHNESS GATE (primero: es lo más barato y lo que más descarta).
    // Tras un reinicio/corte el primer poll reenvía el historial reciente de cada
    // handle: son trades de horas/días atrás. Señalizarlos no aporta (el token ya
    // se movió; el techo de MC los tira igual) y cuesta una llamada de
    // enriquecimiento por token. Los swaps siguen en la DB para ROI/forense; solo
    // no se convierten en señal.
    const tradeMs = new Date(ev.createdAt).getTime();
    const ageMs = Date.now() - tradeMs;
    if (!Number.isFinite(ageMs) || ageMs > config.feedSignalMaxAgeMs) {
      this.funnel.stale++;
      return false;
    }

    // FOMO's swap feed is multi-chain; only emit signals for Solana-native
    // swaps. (Solana network id = 1399811149, see fomo_js/chains-9f2hf8KG.js
    // `E`.) Cross-chain swaps (e.g. Solana USDC → Robinhood token) carry an EVM
    // token address that analyzeLegs would otherwise misclassify as a Solana mint.
    const SOLANA_NETWORK_ID = 1399811149;
    const inNetwork = Number(ev.inNetworkId ?? ev.rawSwap?.inNetworkId);
    const outNetwork = Number(ev.outNetworkId ?? ev.rawSwap?.outNetworkId);
    if (inNetwork !== SOLANA_NETWORK_ID || outNetwork !== SOLANA_NETWORK_ID) { this.funnel.nonSolana++; return false; }

    const legs = analyzeLegs({
      inTokenAddress: ev.inTokenAddress,
      outTokenAddress: ev.outTokenAddress,
      inHumanAmount: Number(ev.inHumanAmount) || 0,
      outHumanAmount: Number(ev.outHumanAmount) || 0,
    });

    // Only BUY signals feed the convergence pipeline (SELL/UNKNOWN are ignored).
    if (!legs.valid || legs.direction !== 'BUY' || !legs.tokenAddress) { this.funnel.notBuy++; return false; }

    const handle = String(ev.fomoHandle || '').toLowerCase().replace(/^@/, '');
    const ident = this.identityByHandle.get(handle);
    if (!ident) { this.funnel.noIdentity++; return false; } // only known, active FOMO handles produce signals

    const quoteSymbol = (legs.quoteSymbol && legs.quoteSymbol !== 'UNKNOWN') ? legs.quoteSymbol : 'SOL';
    const event: FomoBuyEvent = {
      wallet: ident.wallet, // identity wallet is the gate/dedup key; the real id is `handle`
      handle: ev.fomoHandle,
      signature: `feed:${ev.fomoId}`, // no on-chain sig in the feed; synthetic + unique
      slot: 0,
      timestamp: new Date(ev.createdAt),
      tokenMint: legs.tokenAddress,
      baseAmount: legs.quoteAmount, // quote leg spent (SOL or USDC)
      quoteSpent: legs.quoteAmount,
      quoteSymbol,
      tokenAmount: legs.tokenAmount,
      tiers: ident.tiers,
      followers: ident.followers,
      confidence: 'MEDIUM',
      detectionReason: `FOMO_FEED_SIGNAL (${ev.provider || 'unknown'})`,
      swapProgramDetected: false,
      swapProgram: ev.provider || undefined,
      fomoVerified: ident.verified,
      // Smart Money evidence (UNKNOWN/undefined when SmartWallet has no record).
      smartWalletReputation: ident.smartWalletReputation,
      winRate: ident.winRate,
      tradesObserved: ident.tradesObserved,
      roi7d: ident.roi7d,
      roi30d: ident.roi30d,
      qualityScore: ident.qualityScore,
      source: 'fomo_feed_signal',
    };

    logger.info(`[FEED_SIGNAL] BUY @${ev.fomoHandle} → ${legs.tokenAddress.slice(0, 8)} (${legs.quoteAmount} ${quoteSymbol})`);
    this.emit('buy', event);
    return true;
  }
}

export const fomoFeedSignalSource = new FomoFeedSignalSource();
