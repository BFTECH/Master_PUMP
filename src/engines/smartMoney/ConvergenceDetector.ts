import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { resolveQuoteSpend } from '../../shared/quoteSpend';
import { MetricsCollector } from '../../shared/metrics';
import { FomoBuyEvent } from '../fomo/types';
import { signalSourceGate } from '../fomo/SignalSourceGate';
import { signalSourceModeService } from '../fomo/SignalSourceModeService';
import { fomoAlertService } from '../fomo/FomoAlertService';
import { fetchTokenInfo, TokenInfoOptions, TokenIntelligence } from '../fomo/FomoMarketCap';
import { OnChainValidator, SafetyContext, SafetyVerdict } from '../validation/OnChainValidator';
import { CacheManager } from '../../shared/cache';
import { FomoConvergenceIntelligence } from '../fomo/FomoConvergenceIntelligence';
import { fomoCalibration } from '../fomo/FomoCalibration';
import { fomoFirstBuyFilter, FomoFirstBuyFilter } from '../fomo/FomoFirstBuyFilter';
import { FomoConvergenceState } from '../../models/FomoConvergenceState';

// Mock legacy interface to keep SignalEngine and OnChainValidator compiling
export interface OpportunitySnapshot {
  mint: string;
  smartWalletCount: number;
  eliteWalletCount: number;
  trustedWalletCount: number;
  convergenceWindowSeconds: number;
  averageQuality: number;
  maxQuality: number;
  combinedConfidence: number;
  weightedEvidence: number;
  marketCap: number;
  smartMoneyAttribution: any[];
  validationResult?: any;
}

export interface BuyerInfo {
  wallet: string;
  handle: string;
  tiers: string[];
  fomoRank?: number;
  timestamp: Date;
  solSpent: number;
  quoteSpent?: number;
  quoteSymbol?: 'SOL' | 'USDC' | 'USDT';
  marketCap: number;
  qualityScore?: number;
  walletConfidence?: number;
  smartWalletReputation?: string;
  fomoVerified?: boolean;
  followers?: number;
  winRate?: number;
  tradesObserved?: number;
  roi7d?: number;
  roi30d?: number;
  dataQuality: 'PROFILED' | 'UNPROFILED';
}

export type FomoSignalClass = 'SUPER_MOON' | 'MOON_TOKEN' | 'FOMO_SMART_MONEY' | 'CONVERGENCE' | 'SMART_MONEY' | 'FOMO';

export interface SignalEvidence {
  signalClass: FomoSignalClass;
  smartMoneyWallets: number;
  fomoVerifiedWallets: number;
  hasTopTrader: boolean;
  // MOON per-trader cap support: the authority trader (top trader or first
  // smart-money buyer) whose rate is capped, and the class the signal would
  // receive if demoted from MOON_TOKEN.
  authorityTrader?: string;
  fallbackClass?: FomoSignalClass;
}

export interface ConvergenceBufferItem {
  mint: string;
  tokenSymbol?: string;
  tokenName?: string;
  uniqueBuyers: Map<string, BuyerInfo>; // wallet -> BuyerInfo
  firstBuyAt: number;
  lastBuyAt: number;
  // Arrival time of the 2nd / 3rd INDEPENDENT buyer (velocity data for later).
  secondBuyerAt?: number;
  thirdBuyerAt?: number;
  marketCapAtTrigger: number;
  // Token Intelligence evidence (fetched once per token, UNKNOWN-safe).
  tokenIntelligence?: TokenIntelligence;
  // Enrichment retry bookkeeping. A transient provider failure must not be
  // cached as a permanent "unknown": `mcAtTrigger` stays 0 and the
  // UNKNOWN_MC_GATE then holds EVERY convergence of that token.
  enrichAttempts?: number;
  lastEnrichAt?: number;
  signaled: boolean;
  messageId?: number; // to update Telegram messages
}

export class ConvergenceDetectorService {
  private buffer = new Map<string, ConvergenceBufferItem>();
  private persistTimers = new Map<string, NodeJS.Timeout>();

  // FIRST_BUY_PER_TRADER_PER_TOKEN filter. Public so tests can inject an
  // in-memory store; production uses the default singleton (MongoDB-backed).
  public firstBuyFilter: FomoFirstBuyFilter = fomoFirstBuyFilter;

  // Token Intelligence fetcher — injectable for tests (same pattern as
  // firstBuyFilter). Production uses fetchTokenInfo (pump.fun/DexScreener),
  // called with { holders: true }: this path feeds the alert's evidence block,
  // which is the only place the holder count is displayed.
  public tokenInfoFetcher: (mint: string, opts?: TokenInfoOptions) => Promise<TokenIntelligence> = fetchTokenInfo;
  
  // Aggregation window (configurable via CONVERGENCE_WINDOW_MS env, default 5 min).
  private readonly CONVERGENCE_WINDOW_MS = config.fomoConvergenceWindowMs;

  // Token-enrichment retry bounds. A successful fetch is cached for the token's
  // whole lifetime (one API call per token, the original intent); an UNKNOWN
  // result is retried a few times because it is usually a transient provider
  // error. Measured 2026-09-19: 107 UNKNOWN_MC_GATE holds in one day, and 7 of 8
  // sampled mints answered HTTP 200 with a real market cap moments later.
  private readonly ENRICH_MAX_ATTEMPTS = 3;
  private readonly ENRICH_RETRY_COOLDOWN_MS = 60_000;

  // MOON_TOKEN per-trader rate cap (burst/session filter). Public so tests can
  // override. Tracks trader -> mint -> last MOON timestamp in a rolling window.
  public moonMaxPerTrader = config.fomoMoonMaxPerTrader;
  public moonCapWindowMs = config.fomoMoonCapWindowMs;
  private moonSignalTracker = new Map<string, Map<string, number>>(); // trader -> mint -> ts
  private cleanupTimer: NodeJS.Timeout | null = null;

  // RPC Free Tier Protection: In-flight promise deduplication and TTL result cache
  private safetyCache = new Map<string, { result: SafetyVerdict; expiresAt: number }>();
  private safetyInFlight = new Map<string, Promise<SafetyVerdict>>();

  // Per-mint lock to serialize concurrent buyer registrations and eliminate race conditions (BUG-01)
  private mintLocks = new Map<string, Promise<void>>();

  public async initialize() {
    if (!this.cleanupTimer) {
      // Restore state from MongoDB
      try {
        const storedStates = await FomoConvergenceState.find({ expiresAt: { $gt: new Date() } }).lean();
        let restoredCount = 0;
        for (const state of storedStates) {
          const uniqueBuyersMap = new Map<string, BuyerInfo>();
          (state.uniqueBuyers || []).forEach((b: any) => {
             uniqueBuyersMap.set(b.wallet, b as BuyerInfo);
          });
          
          this.buffer.set(state.mint, {
             mint: state.mint,
             tokenSymbol: state.tokenSymbol,
             // `tokenName` es un campo propio del schema (antes vivía solo en
             // memoria y se releía con `as any`, así que tras un reinicio solo
             // quedaba el respaldo de `tokenIntelligence.name`). Se restaura con
             // el mismo respaldo para los documentos anteriores al campo.
             tokenName: state.tokenName || state.tokenIntelligence?.name,
             firstBuyAt: state.firstBuyAt.getTime(),
             lastBuyAt: state.lastBuyAt.getTime(),
             secondBuyerAt: state.secondBuyerAt ? state.secondBuyerAt.getTime() : undefined,
             thirdBuyerAt: state.thirdBuyerAt ? state.thirdBuyerAt.getTime() : undefined,
             uniqueBuyers: uniqueBuyersMap,
             marketCapAtTrigger: state.marketCapAtTrigger,
             tokenIntelligence: state.tokenIntelligence,
             signaled: state.signaled,
             messageId: state.messageId
          });
          restoredCount++;
        }
        logger.info(`[CONVERGENCE] Restored ${restoredCount} active convergences from DB`);
      } catch (err: any) {
        logger.error(`[CONVERGENCE] Error restoring state from DB: ${err.message}`);
      }

      // Cleanup stale convergences every minute
      this.cleanupTimer = setInterval(() => this.cleanupBuffer(), 60 * 1000);

      // Low-frequency first-buy stats summary (§19 repeat-ratio metrics).
      this.firstBuyFilter.start();
    }
  }

  /**
   * Registers a FOMO buy event.
   * Serialized per tokenMint to prevent concurrent buyers from overwriting the buffer.
   */
  public async registerFomoBuy(event: FomoBuyEvent): Promise<void> {
    const mint = event.tokenMint;
    if (!mint) return;

    const prevLock = this.mintLocks.get(mint) || Promise.resolve();
    const currentLock = (async () => {
      try {
        await prevLock;
      } catch (_) {}
      await this.executeRegisterFomoBuy(event);
    })();

    this.mintLocks.set(mint, currentLock);
    try {
      await currentLock;
    } finally {
      if (this.mintLocks.get(mint) === currentLock) {
        this.mintLocks.delete(mint);
      }
    }
  }

  private async executeRegisterFomoBuy(event: FomoBuyEvent): Promise<void> {
    // 0. BLACKLIST GATE — a blacklisted trader's signals are NEVER presented.
    //    Checked before the signal-source gate so a blocked handle can't leak
    //    into convergence or count as a buyer on any token.
    const blacklist = await signalSourceModeService.getBlacklist();
    const canonicalEventHandle = FomoFirstBuyFilter.canonicalHandle(event.handle || '');
    if (canonicalEventHandle && blacklist.includes(canonicalEventHandle)) {
      logger.info(
        `[BLACKLIST] Suppressed @${canonicalEventHandle} → ${(event.tokenMint || '').slice(0, 8)} (blacklisted trader)`
      );
      return;
    }

    // 1. SIGNAL SOURCE GATE (Eligibility)
    const gateResult = await signalSourceGate.evaluate(event.wallet);
    if (!gateResult.accepted) {
      // Dropped (Not FOMO or invalid)
      return;
    }
    MetricsCollector.incrementFomoBuyEvents();

    // 1.5 FIRST_BUY_PER_TRADER_PER_TOKEN — a trader's repeated BUY of the
    // same token must NOT re-enter convergence: it must not add a buyer, move
    // the score, renew the window, or churn alerts. Only the FIRST buy per
    // (canonicalHandle, tokenMint) passes through. Other traders entering the
    // same token still count (dedup is per trader+token, never global).
    const canonicalHandle = FomoFirstBuyFilter.canonicalHandle(
      gateResult.handle || event.handle || ''
    );
    const firstBuy = await this.firstBuyFilter.checkAndRecord(
      canonicalHandle,
      event.tokenMint,
      event.signature
    );
    if (!firstBuy.isFirst) {
      // Ignored: repeat BUY (or duplicate event) by the same trader on the same
      // token. Visible en el resumen periódico de FomoFirstBuyFilter
      // ([FOMO_FIRST_BUY] stats ... repeatRatio), que es la fuente única de esa
      // métrica — no se duplica aquí.
      MetricsCollector.incrementFomoFirstBuyRejected();
      return;
    }
    MetricsCollector.incrementFomoFirstBuyAccepted();

    const now = Date.now();
    // Real buy time (FOMO's `createdAt`, carried as event.timestamp). Guard
    // against clock skew / future-dated timestamps; fall back to `now` so the
    // window/TTL math never goes negative. This is what the alert shows as
    // "First Buy" — the actual trade time, NOT the processing time.
    const eventTs = event.timestamp ? event.timestamp.getTime() : now;
    const realBuyMs = (eventTs > 0 && eventTs <= now) ? eventTs : now;
    let item = this.buffer.get(event.tokenMint);

    if (!item) {
      item = {
        mint: event.tokenMint,
        tokenSymbol: event.tokenSymbol,
        tokenName: event.tokenName,
        uniqueBuyers: new Map(),
        firstBuyAt: realBuyMs,
        lastBuyAt: realBuyMs,
        marketCapAtTrigger: event.marketCap || 0,
        signaled: false
      };
    } else if (realBuyMs - item.firstBuyAt > this.CONVERGENCE_WINDOW_MS) {
      // WINDOW EXPIRED IN REAL BUY TIME → este buy abre una ventana NUEVA para el
      // mismo token (la coincidencia que exige la señal se acabó).
      //
      // El reloj del cierre es el de la COMPRA (`realBuyMs`), no el de proceso
      // (`now`). Comparar `now - firstBuyAt` sumaba el lag de ingesta a la
      // separación real entre compradores: con el feed retrasado (>5 min, ~11%
      // de los eventos medidos), CUALQUIER segundo comprador reiniciaba la
      // ventana y borraba al primero, aunque ambas compras hubieran sido a 1
      // minuto de distancia. Dos compras separadas 1 minuto no pueden parecer
      // separadas 15 por culpa del lag del feed.
      //
      // La identidad de entrega (signaled + messageId) se CONSERVA: es el mismo
      // token, así que el tramo nuevo ACTUALIZA el mensaje ya publicado en vez de
      // emitir una segunda alerta. Sin esto, un token que ya había sido
      // señalizado recibía un mensaje nuevo (con `signaled: false` y sin
      // `messageId`) cada vez que la ventana se reabría — alerta duplicada.
      const previousFirstBuyAt = item.firstBuyAt;
      const previousSignaled = item.signaled;
      const previousMessageId = item.messageId;
      item = {
        mint: event.tokenMint,
        tokenSymbol: event.tokenSymbol || item.tokenSymbol,
        tokenName: event.tokenName || item.tokenName,
        uniqueBuyers: new Map(),
        firstBuyAt: realBuyMs,
        lastBuyAt: realBuyMs,
        marketCapAtTrigger: event.marketCap || item.marketCapAtTrigger,
        signaled: previousSignaled,
        messageId: previousMessageId
      };
      logger.info(
        `[CONVERGENCE_WINDOW_RESET] ${item.mint} — nueva ventana: la compra anterior fue hace ` +
        `${((realBuyMs - previousFirstBuyAt) / 60000).toFixed(1)}m (ventana ${Math.round(this.CONVERGENCE_WINDOW_MS / 60000)}m) · ` +
        (previousMessageId
          ? `actualizará el mensaje ${previousMessageId} (sin alerta duplicada)`
          : 'sin mensaje previo, la señal se evaluará como nueva')
      );
    }

    // Feed signals carry no symbol/marketCap (the swap feed has only addresses +
    // amounts). Enrich so the alert shows $SYMBOL and a real MC instead of
    // "$??"/"N/A", and the TOKEN evidence block has real facts.
    //
    // RETRY ON FAILURE: a fetched market cap is cached for the token's lifetime,
    // but a transient provider error must NOT be cached as a permanent "unknown".
    // When it was, `mcAtTrigger` stayed 0 and the UNKNOWN_MC_GATE held every
    // convergence of that token — measured 2026-09-19: 107 holds in one day, and
    // 7 of 8 sampled mints answered HTTP 200 with a real market cap moments later.
    // Bounded (attempts + cooldown) so a token that genuinely has no MC (dead or
    // spam mint) still stops calling the provider.
    const hasMc = (item.tokenIntelligence?.marketCap ?? 0) > 0;
    // A restored convergence (or one enriched before the holder count was part
    // of this path) carries a marketCap but NO holders, and `hasMc` alone would
    // then never re-enrich it: the alert would print "Holders: N/A" for that
    // token's whole convergence lifetime — including every window reset of the
    // same mint, which reuses this buffer item. A missing count is therefore
    // also a reason to fetch, bounded by the SAME attempts/cooldown bookkeeping
    // as the market cap, so a token that genuinely has no readable count (a
    // graduated mint whose account set exceeds one page) stops after 3 tries.
    const holdersMissing =
      item.tokenIntelligence !== undefined && item.tokenIntelligence.holders === undefined;
    const enrichAttempts = item.enrichAttempts ?? 0;
    const cooldownElapsed = !item.lastEnrichAt || now - item.lastEnrichAt >= this.ENRICH_RETRY_COOLDOWN_MS;
    if ((!hasMc || holdersMissing) && enrichAttempts < this.ENRICH_MAX_ATTEMPTS && cooldownElapsed) {
      item.enrichAttempts = enrichAttempts + 1;
      item.lastEnrichAt = now;
      try {
        const info = await this.tokenInfoFetcher(item.mint, { holders: true });
        item.tokenIntelligence = info;
        if (info.symbol && !item.tokenSymbol) item.tokenSymbol = info.symbol;
        if (info.name && !item.tokenName) item.tokenName = info.name;
        if (info.marketCap > 0 && !item.marketCapAtTrigger) item.marketCapAtTrigger = info.marketCap;
        MetricsCollector.incrementFomoTokenEnrichmentSuccess();
      } catch (e: any) {
        logger.debug(`[CONVERGENCE] token enrich failed for ${item.mint}: ${e.message}`);
        item.tokenIntelligence = { marketCap: 0, source: 'unknown' };
        MetricsCollector.incrementFomoTokenEnrichmentFailure();
      }
    }

    // Update buffer with this buyer
    if (!item.uniqueBuyers.has(event.wallet)) {
      // Magnitud pagada: UNA sola fuente. Antes `solSpent` y `quoteSpent` se
      // derivaban por ramas separadas y, con quote SOL, leían campos distintos
      // (`baseAmount` vs `quoteSpent`) para el mismo importe — dos nombres y dos
      // caminos para un solo dato. `solSpent` es la MISMA cantidad en SOL
      // (identidad para quote SOL), para la lógica de convicción interna.
      const spend = resolveQuoteSpend(event);

      item.uniqueBuyers.set(event.wallet, { 
        wallet: event.wallet,
        handle: event.handle || 'unknown',
        tiers: event.tiers || [],
        fomoRank: event.fomoRank,
        timestamp: event.timestamp || new Date(),
        solSpent: spend.solSpent,
        quoteSpent: spend.quoteSpent,
        quoteSymbol: spend.quoteSymbol,
        marketCap: event.marketCap || 0,
        qualityScore: event.qualityScore,
        walletConfidence: event.walletConfidence,
        smartWalletReputation: event.smartWalletReputation,
        fomoVerified: event.fomoVerified,
        followers: event.followers,
        winRate: event.winRate,
        tradesObserved: event.tradesObserved,
        roi7d: event.roi7d,
        roi30d: event.roi30d,
        dataQuality: event.qualityScore !== undefined ? 'PROFILED' : 'UNPROFILED'
      });

      // Velocity bookkeeping (§12): record when the 2nd / 3rd INDEPENDENT
      // buyer arrived so timeToSecondBuyer / timeToThirdBuyer can be computed
      // later. Uses the buyer's own event timestamp (the real buy time).
      const buyerTs = (event.timestamp || new Date()).getTime();
      const buyerCount = item.uniqueBuyers.size;
      if (buyerCount === 2) {
        item.secondBuyerAt = buyerTs;
        MetricsCollector.incrementFomoConvergenceEvents();
      } else if (buyerCount === 3) {
        item.thirdBuyerAt = buyerTs;
      }

      // Smart Money evidence counter (ELITE/TRUSTED reputation or SMART_MONEY tier).
      const isSmartBuyer =
        event.smartWalletReputation === 'ELITE' ||
        event.smartWalletReputation === 'TRUSTED' ||
        (Array.isArray(event.tiers) && event.tiers.includes('SMART_MONEY'));
      if (isSmartBuyer) MetricsCollector.incrementFomoSmartMoneyConfirmed();

      item.lastBuyAt = realBuyMs;
      item.marketCapAtTrigger = event.marketCap || item.marketCapAtTrigger;
      
      this.buffer.set(event.tokenMint, item);
      
      this.debouncedPersist(item);
      
      // Process it
      await this.processConvergence(item, event);
    } else {
      // Misma wallet ya contada como comprador de este token: no suma comprador
      // ni reevalúa la señal (el gate de first-buy es por handle+token, así que
      // este caso es una wallet repetida bajo otro handle).
      this.hold(
        item.mint,
        'WALLET_ALREADY_BUYER',
        `la wallet ${String(event.wallet).slice(0, 8)}… (handle @${event.handle || 'unknown'}) ya contaba en este token`
      );
    }
  }

  private debouncedPersist(item: ConvergenceBufferItem) {
    const existingTimer = this.persistTimers.get(item.mint);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    
    const timer = setTimeout(async () => {
      this.persistTimers.delete(item.mint);
      if (!this.buffer.has(item.mint)) return; // Dropped while timer was in flight
      try {
        const expiresAt = new Date(item.firstBuyAt + 30 * 60 * 1000); // 30 mins TTL
        const uniqueBuyersArray = Array.from(item.uniqueBuyers.values());

        const setDoc: any = {
          tokenSymbol: item.tokenSymbol,
          tokenName: item.tokenName,
          firstBuyAt: new Date(item.firstBuyAt),
          lastBuyAt: new Date(item.lastBuyAt),
          uniqueBuyers: uniqueBuyersArray,
          marketCapAtTrigger: item.marketCapAtTrigger,
          signaled: item.signaled,
          messageId: item.messageId,
          expiresAt
        };
        if (item.tokenIntelligence) setDoc.tokenIntelligence = item.tokenIntelligence;
        if (item.secondBuyerAt) setDoc.secondBuyerAt = new Date(item.secondBuyerAt);
        if (item.thirdBuyerAt) setDoc.thirdBuyerAt = new Date(item.thirdBuyerAt);

        await FomoConvergenceState.updateOne(
          { mint: item.mint },
          { $set: setDoc },
          { upsert: true }
        );
      } catch (err: any) {
        logger.error(`[CONVERGENCE] Error persisting state for ${item.mint}: ${err.message}`);
      }
    }, 1000); // 1 second debounce
    
    this.persistTimers.set(item.mint, timer);
  }

  /**
   * Retención (HOLD): la señal NO se descarta, se espera un 2º comprador dentro
   * de la ventana de convergencia. Se registra con una etiqueta única y
   * greppable ([CONVERGENCE_HOLD]) para que el embudo completo sea visible: antes
   * estas retenciones solo aparecían dentro del gate que las disparaba y algunas
   * (wallet repetida, servicio de alertas sin entregar) no dejaban rastro alguno.
   */
  private hold(mint: string, gate: string, detail: string): void {
    logger.info(`[CONVERGENCE_HOLD] ${mint} — ${gate}: ${detail}`);
  }

  private async processConvergence(item: ConvergenceBufferItem, latestEvent: FomoBuyEvent) {
    // 2. CRITICAL SAFETY GATE
    // Only check Critical Safety Gate once per token to avoid RPC spam
    if (!item.signaled && !CacheManager.analysisLockCache.has(`safety_${item.mint}`)) {
      const verdict = await this.evaluateCriticalSafety(item.mint, item.tokenIntelligence);
      if (!verdict.safe) {
        // La razón medida, no un genérico "Malicious/Honeypot": con el texto fijo
        // fue imposible ver durante semanas que el 84% de los descartes eran la
        // bonding curve de pump.fun contada como supply bundlado.
        logger.info(`[CRITICAL_SAFETY_GATE] Dropped ${item.mint} — ${verdict.reason}`);
        this.dropConvergence(item.mint); // Drop from convergence entirely
        return;
      }
      logger.info(`[CRITICAL_SAFETY_GATE] Passed ${item.mint} — ${verdict.reason}`);
      CacheManager.analysisLockCache.set(`safety_${item.mint}`, true);
    }

    // 3. PROBABILISTIC SCORING (Quality)
    const rawQualityScore = FomoConvergenceIntelligence.calculateConviction(item);
    
    // 3.5 HISTORICAL CALIBRATION
    const calibratedProb = fomoCalibration.calibrate(rawQualityScore);
    const displayScore = rawQualityScore; // Can use calibratedProb later in UI
    
    // 4. SIGNAL CLASSIFIER — evidence-based classes (FOMO / SMART_MONEY /
    //    FOMO_SMART_MONEY / CONVERGENCE). Keeps the legacy FOMO_TOP_TRADER /
    //    FOMO_TOKEN tag as a secondary attribute for backward compatibility.
    const topTraders = await signalSourceModeService.getTopTraders();
    const buyers = Array.from(item.uniqueBuyers.values());

    const evidence = this.classifySignal(item, topTraders);
    const signalType = evidence.hasTopTrader ? 'FOMO_TOP_TRADER' : 'FOMO_TOKEN';

    // MOON per-trader cap: demote MOON_TOKEN to its natural class when the
    // authority trader has already generated the max MOON signals in the window.
    // READ-ONLY here: the token is charged against the trader's budget only
    // after the alert is actually delivered (see recordMoonSignal below), so
    // signals suppressed by the floor/ceiling/anti-zombie gates or held for
    // convergence never consume a MOON slot.
    const effectiveClass = this.applyMoonCap(evidence, item);

    // CEILING GATES & ANTI-ZOMBIE FILTERS:
    // 1. FOMO base signals (lowest tier, single standard buyer) on tokens > $45K
    //    are filtered out (late FOMO / exit liquidity with negative expected value).
    // 2. SMART_MONEY signals (solo authority buyer) on tokens > $200K are filtered out
    //    (post-migration saturated tokens where upside is capped and max loss risk is high).
    // 3. CONVERGENCE signals on tokens > $400K without Super Alpha / Top Trader are filtered out
    //    (overextended post-curve tokens requiring massive volume to move).
    // 4. ANTI-ZOMBIE GATE (Solo buyer on > 48h old token):
    //    Single-buyer entries on stale/abandoned tokens (> 48h old) suffer from dormant
    //    bagholders dumping into thin liquidity.
    // 5. EXTENDED ANTI-ZOMBIE GATE (Tokens > 72h old without Super Alpha / Top Trader):
    //    Multi-buyer entries on stale tokens (> 3 days old) suffer from bagholder exit dumping
    //    unless confirmed by an active Super Alpha (QS >= 95) or Top Trader.
    // 6. LIQUIDITY DEPTH GATE (Solo SMART_MONEY on post-curve Raydium tokens > $65K):
    //    Requires at least $15,000 USD liquidity or >= 15% Liquidity/MC ratio to prevent
    //    slippage traps on fragile orderbooks (e.g. $CHOLITO).
    // 7. MOON_TOKEN FLOOR GATE (MC < FOMO_MOON_MIN_MC):
    //    The MIRROR of the ceilings below. MOON_TOKEN is the highest-volume class and
    //    the worst performer, and the reason is that its "authority buyer" requirement
    //    filters NOTHING in practice: 49 of the 50 monitored wallets carry a
    //    ELITE/TRUSTED reputation in SmartWallet, so hasAuthorityBuyer is a constant
    //    and isMoonEligible collapses to "MC <= $55k AND (2+ wallets OR >= 0.5 SOL)".
    //    With the authority leg inert, the only measured discriminator left is market
    //    cap: over 30d / 413 signals the $5k-10k band won 18.9% and the $0-5k band
    //    33.6%, against 66.7% at $20k-35k. Buyer count, reputation mix and conviction
    //    separated nothing (24-29%, 27-29%, 15-33%).
    //    Placed on the EVIDENCED class (pre MOON-cap) so a demoted MOON cannot launder
    //    a sub-floor token into SMART_MONEY / CONVERGENCE.
    const FOMO_CLASS_MAX_MC = 45000;
    const SMART_MONEY_MAX_MC = 200000;
    const CONVERGENCE_MAX_MC = 400000;
    const MAX_SOLO_TOKEN_AGE_MS = 48 * 60 * 60 * 1000; // 48 hours
    const MAX_ZOMBIE_TOKEN_AGE_MS = 72 * 60 * 60 * 1000; // 72 hours (3 days)
    const MIN_POST_CURVE_LIQUIDITY_USD = 15000;
    const MIN_POST_CURVE_LIQ_RATIO = 0.15; // 15% of MC
    // Un token sin marketCap solo se admite si es demostrablemente joven: sin MC
    // el techo es inaplicable y el caso peligroso es exactamente un token viejo
    // (bagholders durmiendo) que pasa como si fuera un microcap recién nacido.
    const MAX_UNKNOWN_MC_AGE_MS = 6 * 60 * 60 * 1000; // 6h

    const mcAtTrigger = item.marketCapAtTrigger || item.tokenIntelligence?.marketCap || 0;
    const ageMs = item.tokenIntelligence?.ageMs;
    const liqUsd = item.tokenIntelligence?.liquidityUsd;
    const isSoloBuyer = buyers.length === 1;
    const hasSuperAlpha = buyers.some(b => 
      evidence.hasTopTrader || 
      (b.qualityScore !== undefined && b.qualityScore >= 95)
    );

    // ── UNKNOWN-MC GUARD ───────────────────────────────────────────────────────
    // Todos los techos comparan contra mcAtTrigger. Cuando el enriquecimiento
    // falla, mcAtTrigger es 0 y `0 > techo` es FALSO → el techo se saltaba en
    // silencio. Sin MC solo se admite un token demostrablemente joven; el resto
    // se RETIENE (no se descarta: si llega un 2º comprador con datos, se reevalúa).
    if (mcAtTrigger <= 0) {
      const ageKnown = typeof ageMs === 'number' && Number.isFinite(ageMs);
      const isYoung = ageKnown && ageMs <= MAX_UNKNOWN_MC_AGE_MS;
      const thinLiquidity = typeof liqUsd === 'number' && liqUsd > 0 && liqUsd < MIN_POST_CURVE_LIQUIDITY_USD;
      if (!isYoung || thinLiquidity) {
        this.hold(
          item.mint,
          'UNKNOWN_MC_GATE',
          `sin marketCap (fuente ${item.tokenIntelligence?.source || 'unknown'}), ` +
          `${ageKnown ? `edad ${(ageMs / 3600000).toFixed(1)}h` : 'edad desconocida'}` +
          `${thinLiquidity ? ` y liquidez frágil $${Math.round(liqUsd!).toLocaleString()}` : ''} — el techo no es evaluable`
        );
        return;
      }
    }

    if (evidence.signalClass === 'MOON_TOKEN' && mcAtTrigger > 0 && mcAtTrigger < config.fomoMoonMinMc) {
      logger.info(
        `[MOON_FLOOR_GATE] Dropped MOON_TOKEN alert for ${item.mint} (MC $${Math.round(mcAtTrigger).toLocaleString()} < $${config.fomoMoonMinMc.toLocaleString()} floor)`
      );
      return;
    }

    if (effectiveClass === 'FOMO' && mcAtTrigger > FOMO_CLASS_MAX_MC) {
      logger.info(
        `[FOMO_CEILING_GATE] Dropped class FOMO alert for ${item.mint} (MC $${Math.round(mcAtTrigger).toLocaleString()} > $${FOMO_CLASS_MAX_MC.toLocaleString()} ceiling)`
      );
      return;
    }

    if (effectiveClass === 'SMART_MONEY' && mcAtTrigger > SMART_MONEY_MAX_MC) {
      logger.info(
        `[SMART_MONEY_CEILING_GATE] Dropped class SMART_MONEY alert for ${item.mint} (MC $${Math.round(mcAtTrigger).toLocaleString()} > $${SMART_MONEY_MAX_MC.toLocaleString()} ceiling)`
      );
      return;
    }

    // Convergence Ceiling Gate: Drop standard multi-buyer convergence on > $400K tokens without Super Alpha
    if (effectiveClass === 'CONVERGENCE' && mcAtTrigger > CONVERGENCE_MAX_MC && !hasSuperAlpha) {
      logger.info(
        `[CONVERGENCE_CEILING_GATE] Dropped CONVERGENCE alert for ${item.mint} (MC $${Math.round(mcAtTrigger).toLocaleString()} > $${CONVERGENCE_MAX_MC.toLocaleString()} ceiling without Super Alpha)`
      );
      return;
    }

    // Anti-Zombie Age Gate: Drop solo entries on tokens older than 48 hours
    if (isSoloBuyer && (effectiveClass === 'SMART_MONEY' || effectiveClass === 'FOMO') && typeof ageMs === 'number' && ageMs > MAX_SOLO_TOKEN_AGE_MS) {
      const ageHours = (ageMs / (3600 * 1000)).toFixed(1);
      logger.info(
        `[ANTI_ZOMBIE_GATE] Dropped solo ${effectiveClass} alert for ${item.mint} (Token age ${ageHours}h > 48h ceiling — stale token trap)`
      );
      return;
    }

    // Extended Anti-Zombie Gate: Drop any alert on tokens older than 72 hours unless confirmed by Super Alpha / Top Trader
    if (typeof ageMs === 'number' && ageMs > MAX_ZOMBIE_TOKEN_AGE_MS && !hasSuperAlpha) {
      const ageHours = (ageMs / (3600 * 1000)).toFixed(1);
      logger.info(
        `[ANTI_ZOMBIE_EXTENDED_GATE] Dropped ${effectiveClass} alert for ${item.mint} (Token age ${ageHours}h > 72h ceiling without Super Alpha — zombie token dump)`
      );
      return;
    }

    // Liquidity Depth Gate: Drop solo SMART_MONEY on post-curve tokens with thin liquidity
    if (isSoloBuyer && effectiveClass === 'SMART_MONEY' && mcAtTrigger > 65000 && typeof liqUsd === 'number' && liqUsd > 0) {
      const liqRatio = liqUsd / mcAtTrigger;
      if (liqUsd < MIN_POST_CURVE_LIQUIDITY_USD || liqRatio < MIN_POST_CURVE_LIQ_RATIO) {
        logger.info(
          `[LIQUIDITY_DEPTH_GATE] Dropped solo SMART_MONEY alert for ${item.mint} (Liquidity $${Math.round(liqUsd).toLocaleString()} is ${(liqRatio * 100).toFixed(1)}% of MC < ${(MIN_POST_CURVE_LIQ_RATIO * 100).toFixed(0)}% min depth)`
        );
        return;
      }
    }

    // 5. BALANCED ANTI-DUMP & RISK GATES (HOLD_FOR_CONVERGENCE for Single Buyers)
    // When a single buyer triggers the token, evaluate risk factors.
    // If risky, HOLD the alert (return without dropConvergence) — if a 2nd buyer
    // arrives in the 5-min convergence window, uniqueBuyers >= 2 will trigger it.
    if (isSoloBuyer) {
      const soloBuyer = buyers[0];
      const isSmartMoneyTrader = soloBuyer.smartWalletReputation === 'ELITE' ||
                                 soloBuyer.smartWalletReputation === 'TRUSTED' ||
                                 (soloBuyer.tiers && soloBuyer.tiers.includes('SMART_MONEY'));
      const hasBadHistory = typeof soloBuyer.winRate === 'number' &&
                            soloBuyer.winRate < 0.20 &&
                            (soloBuyer.tradesObserved ?? 0) >= 10;

      // Gate A: Low WinRate Solo Buyer (<20% WinRate over >=10 trades)
      if (hasBadHistory) {
        this.hold(
          item.mint,
          'SOLO_LOW_WINRATE_GATE',
          `@${soloBuyer.handle} tiene ${(soloBuyer.winRate! * 100).toFixed(1)}% WR en ${soloBuyer.tradesObserved} trades — se retiene por convergencia`
        );
        return;
      }

      // Gate B: Solo SMART_MONEY Super Alpha Quality Gate (Option 3: QS >= 95 or Top Trader)
      // When a single buyer generates a SMART_MONEY signal without group convergence,
      // require Super Alpha caliber (QualityScore >= 95 or Top Trader status) to ensure
      // an 80%+ solo WinRate. Standard/mid-tier traders (QS < 95) are held for 2nd buyer confirmation.
      if (effectiveClass === 'SMART_MONEY' && !evidence.hasTopTrader) {
        const soloQuality = soloBuyer.qualityScore ?? 0;
        const MIN_SOLO_SMART_MONEY_QS = 95;
        if (soloQuality < MIN_SOLO_SMART_MONEY_QS) {
          this.hold(
            item.mint,
            'SOLO_SMART_MONEY_SUPER_ALPHA_GATE',
            `@${soloBuyer.handle} QS ${soloQuality.toFixed(0)} < ${MIN_SOLO_SMART_MONEY_QS} (piso Super Alpha) — se retiene por convergencia`
          );
          return;
        }
      }

      // Gate C: Pump.fun Graduation Dump Zone ($35K - $55K MC)
      // Techo de curva pump.fun where creators/snipers dump upon Raydium migration.
      // Requires confirmed Smart Money with good track record or multi-buyer convergence.
      const isGraduationZone = mcAtTrigger >= 35000 && mcAtTrigger <= 55000;
      if (isGraduationZone && (!isSmartMoneyTrader || hasBadHistory)) {
        this.hold(
          item.mint,
          'GRADUATION_CURVE_SOLO_GATE',
          `MC $${Math.round(mcAtTrigger).toLocaleString()} en la zona de dump de graduación ($35K-$55K) con comprador único @${soloBuyer.handle} — se retiene por convergencia`
        );
        return;
      }
    }

    logger.info(
      `[CONVERGENCE] Evaluated ${item.mint}: ${buyers.length} buyers -> class=${effectiveClass} ` +
      `(SM=${evidence.smartMoneyWallets} verified=${evidence.fomoVerifiedWallets}) ${signalType}`
    );
    MetricsCollector.incrementFomoSignalsByClass(effectiveClass);

    // Send or Update Telegram Alert
    try {
      const messageId = await fomoAlertService.sendOrUpdateCanonicalAlert(item, signalType, latestEvent, {
        rawScore: rawQualityScore,
        calibratedProb: calibratedProb,
        signalClass: effectiveClass,
        smartMoneyWallets: evidence.smartMoneyWallets,
        fomoVerifiedWallets: evidence.fomoVerifiedWallets,
      });
      // NOTE: sendOrUpdateCanonicalAlert ALREADY sets item.messageId internally
      // before returning it (sendPhoto/sendMessage path). So checking `!item.messageId`
      // here would be false after a successful send and `signaled` would never be
      // flipped true nor the state persisted — the DB kept showing signaled=false
      // even though alerts WERE sent (and a restart could re-send a duplicate).
      // Gate on `!item.signaled` instead: mark signaled + persist only once, on the
      // first successful delivery (new OR update).
      if (messageId && effectiveClass === 'MOON_TOKEN') {
        // Delivered as MOON: NOW it counts against the trader's cap.
        this.recordMoonSignal(evidence, item);
      }
      if (messageId && !item.signaled) {
        item.messageId = messageId;
        item.signaled = true;
        this.debouncedPersist(item);
      } else if (!messageId) {
        // El servicio declinó entregar (señales pausadas o sin chat configurado).
        // Antes esto no dejaba rastro: la convergencia quedaba "evaluada" sin señal.
        this.hold(item.mint, 'ALERT_NOT_DELIVERED', 'el servicio de alertas no entregó (pausado o sin chat configurado)');
      }
    } catch (err: any) {
      logger.error(`[CONVERGENCE] Error sending alert for ${item.mint}: ${err.message}`);
    }
  }

  /**
   * Evidence-based signal classification. Answers: WHO bought, was it a first
   * buy, is the wallet smart money, how many smart-money wallets bought, when
   * did they buy, what is the token state.
   *
   * Precedence: FOMO_SMART_MONEY (convergence + smart money) > CONVERGENCE
   * (multi-wallet) > SMART_MONEY (single smart wallet) > FOMO.
   *
   * A wallet is "smart money" only when SmartWallet says ELITE/TRUSTED (or the
   * SMART_MONEY tier is present). Absence of data = not smart money, never a
   * fabricated value. Reputations with 'WATCH' are excluded from smart money status.
   * This NEVER blocks a valid FOMO buy — it only classifies.
   */
  private classifySignal(item: ConvergenceBufferItem, topTraders: string[]): SignalEvidence {
    const buyers = Array.from(item.uniqueBuyers.values());
    const uniqueWallets = buyers.length;

    const smartMoneyWallets = buyers.filter((b) =>
      b.smartWalletReputation !== 'WATCH' &&
      (b.smartWalletReputation === 'ELITE' ||
       b.smartWalletReputation === 'TRUSTED' ||
       (Array.isArray(b.tiers) && b.tiers.includes('SMART_MONEY')))
    ).length;

    const fomoVerifiedWallets = buyers.filter((b) =>
      b.fomoVerified ||
      (Array.isArray(b.tiers) && b.tiers.includes('VERIFIED'))
    ).length;

    const topTraderBuyers = buyers.filter((b) =>
      topTraders.some((tt) => tt.toLowerCase() === b.handle.toLowerCase())
    );
    const hasTopTrader = topTraderBuyers.length > 0;

    const mc = item.marketCapAtTrigger || 0;
    // Enhanced Early Bonding Curve threshold: up to $55K MC to accommodate SOL price
    // fluctuations and pre-graduation volume before Pump.fun curve completion (~$69K).
    const isEarlyBondingCurve = mc > 0 && mc <= 55000;

    // Authority buyers evaluation (Top Trader or Smart Money, excluding WATCH)
    const authorityBuyers = buyers.filter((b) =>
      topTraders.some((tt) => tt.toLowerCase() === b.handle.toLowerCase()) ||
      (b.smartWalletReputation !== 'WATCH' && (
        b.smartWalletReputation === 'ELITE' ||
        b.smartWalletReputation === 'TRUSTED' ||
        (Array.isArray(b.tiers) && b.tiers.includes('SMART_MONEY'))
      ))
    );
    const hasAuthorityBuyer = authorityBuyers.length > 0;
    const maxAuthoritySpend = authorityBuyers.reduce((max, b) => Math.max(max, b.solSpent || 0), 0);

    // Fast convergence check (2nd buyer arrived in <= 90s confirms strong momentum)
    const isFastConvergence = uniqueWallets >= 2 &&
      item.secondBuyerAt !== undefined &&
      (item.secondBuyerAt - item.firstBuyAt) <= 90_000;

    // Separate counts of Top Traders and Non-TopTrader Smart Money buyers
    const nonTopTraderSmartMoney = buyers.filter((b) =>
      !topTraders.some((tt) => tt.toLowerCase() === b.handle.toLowerCase()) &&
      b.smartWalletReputation !== 'WATCH' &&
      (b.smartWalletReputation === 'ELITE' || b.smartWalletReputation === 'TRUSTED' ||
       (Array.isArray(b.tiers) && b.tiers.includes('SMART_MONEY')))
    ).length;

    // SUPER_MOON: Multi-Alpha Co-Investment (STRICTLY requires >= 2 independent buyers)
    // Proven in backtest: 68.4% Win Rate (2x+) and 36.8% Mega-Moons (5x+ to 17x+).
    // Triggers when:
    // 1. At least 2 Top Traders co-invest in the same token (topTraderBuyers.length >= 2), OR
    // 2. At least 1 Top Trader + at least 1 other independent Smart Money buyer (hasTopTrader && nonTopTraderSmartMoney >= 1).
    const isSuperMoon = uniqueWallets >= 2 && (
      topTraderBuyers.length >= 2 ||
      (hasTopTrader && nonTopTraderSmartMoney >= 1)
    );

    // Capital conviction gate:
    // When there is only 1 authority buyer, require solSpent >= 0.5 SOL (or unknown/0)
    // to filter out micro-bets / lottery dusting (< 0.2 SOL). If multiple buyers
    // or fast convergence occurs, conviction is validated by the group.
    const hasConvictionCapital = maxAuthoritySpend >= 0.5 || maxAuthoritySpend === 0;

    let signalClass: FomoSignalClass;
    // MOON_TOKEN requires:
    // 1. Early bonding curve (MC <= $55k)
    // 2. At least one AUTHORITY buyer (Top Trader or Smart Money)
    // 3. Conviction gate (solSpent >= 0.5 SOL for solo buyer OR multi-buyer convergence)
    const isMoonEligible = isEarlyBondingCurve && hasAuthorityBuyer && (uniqueWallets >= 2 || hasConvictionCapital);

    if (isSuperMoon) {
      signalClass = 'SUPER_MOON';
    } else if (isMoonEligible) {
      signalClass = 'MOON_TOKEN';
    } else if (uniqueWallets >= 2 && smartMoneyWallets >= 1) {
      signalClass = 'FOMO_SMART_MONEY';
    } else if (uniqueWallets >= 2) {
      signalClass = 'CONVERGENCE';
    } else if (smartMoneyWallets >= 1 || hasTopTrader) {
      signalClass = 'SMART_MONEY';
    } else {
      signalClass = 'FOMO';
    }

    // Fallback class: what this signal would be WITHOUT the MOON branch. Used
    // when the per-trader MOON cap demotes the signal (it still alerts, just
    // not as MOON_TOKEN).
    let fallbackClass: FomoSignalClass | undefined;
    if (isSuperMoon) {
      fallbackClass = (uniqueWallets >= 2 && smartMoneyWallets >= 1)
        ? 'FOMO_SMART_MONEY'
        : 'CONVERGENCE';
    } else if (isMoonEligible) {
      if (uniqueWallets >= 2 && smartMoneyWallets >= 1) fallbackClass = 'FOMO_SMART_MONEY';
      else if (uniqueWallets >= 2) fallbackClass = 'CONVERGENCE';
      else if (smartMoneyWallets >= 1 || hasTopTrader) fallbackClass = 'SMART_MONEY';
      else fallbackClass = 'FOMO';
    }

    // Authority trader: the curated top trader, else the first smart-money buyer.
    let authorityTrader: string | undefined;
    if (hasTopTrader) {
      authorityTrader = buyers.find((b) =>
        topTraders.some((tt) => tt.toLowerCase() === b.handle.toLowerCase())
      )?.handle;
    } else if (smartMoneyWallets >= 1) {
      authorityTrader = buyers.find((b) =>
        b.smartWalletReputation !== 'WATCH' &&
        (b.smartWalletReputation === 'ELITE' || b.smartWalletReputation === 'TRUSTED' ||
         (Array.isArray(b.tiers) && b.tiers.includes('SMART_MONEY')))
      )?.handle;
    }

    return { signalClass, fallbackClass, authorityTrader, smartMoneyWallets, fomoVerifiedWallets, hasTopTrader };
  }

  /**
   * MOON per-trader rate cap. Limits how many MOON-class signals a single
   * authority trader can generate in a rolling window (default 24h), so one
   * trader's trading session can't flood the feed with low-quality "moon"
   * alerts. Signals beyond the cap are demoted to their natural class
   * (SMART_MONEY / CONVERGENCE / ...) — they still alert, just not as MOON.
   *
   * Counts DISTINCT tokens per trader (an update to an already-counted token
   * never increments the counter). In-memory only: a PM2 restart resets the
   * window, which is acceptable for a rate cap (not a hard invariant).
   *
   * READ-ONLY (prunes the window, never charges it). The charge happens in
   * `recordMoonSignal`, called only after Telegram accepted the alert: this
   * method used to record the mint on evaluation, so every MOON that the later
   * gates suppressed (floor, ceilings, anti-zombie, solo holds) still burned
   * one of the trader's 3 slots and demoted the next VALID signal.
   */
  private applyMoonCap(evidence: SignalEvidence, item: ConvergenceBufferItem): FomoSignalClass {
    if (evidence.signalClass !== 'MOON_TOKEN') return evidence.signalClass;
    if (this.moonMaxPerTrader <= 0) return evidence.signalClass; // cap disabled

    const trader = evidence.authorityTrader;
    if (!trader) return evidence.signalClass;

    const byMint = this.pruneMoonWindow(trader);

    // Already counted for THIS token → an update, never a new signal.
    if (byMint.has(item.mint)) return evidence.signalClass;

    if (byMint.size >= this.moonMaxPerTrader) {
      const demoted = evidence.fallbackClass || 'CONVERGENCE';
      logger.info(
        `[MOON_CAP] @${trader} at cap (${byMint.size}/${this.moonMaxPerTrader} in ${Math.round(this.moonCapWindowMs / 3600000)}h) — demoting ${item.mint} to ${demoted}`
      );
      return demoted;
    }

    return evidence.signalClass;
  }

  /** Charges a DELIVERED MOON signal against its authority trader's window. */
  private recordMoonSignal(evidence: SignalEvidence, item: ConvergenceBufferItem): void {
    if (this.moonMaxPerTrader <= 0) return;
    const trader = evidence.authorityTrader;
    if (!trader) return;
    const byMint = this.pruneMoonWindow(trader);
    if (!byMint.has(item.mint)) byMint.set(item.mint, Date.now());
  }

  /** The trader's MOON window with expired entries dropped (created if absent). */
  private pruneMoonWindow(trader: string): Map<string, number> {
    const now = Date.now();
    let byMint = this.moonSignalTracker.get(trader);
    if (!byMint) {
      byMint = new Map();
      this.moonSignalTracker.set(trader, byMint);
    }
    for (const [mint, ts] of byMint) {
      if (now - ts > this.moonCapWindowMs) byMint.delete(mint);
    }
    return byMint;
  }

  /**
   * Critical safety verdict for a mint, cached 30 min and de-duplicated in flight.
   * `intel` (the pump.fun facts already fetched for the alert) lets the rule
   * exclude the bonding-curve / pool vaults and check the real deployer — see
   * OnChainValidator.assessCriticalSafety.
   */
  private async evaluateCriticalSafety(mint: string, intel?: TokenIntelligence): Promise<SafetyVerdict> {
    const now = Date.now();
    // 1. Check TTL cache (30 minutes)
    const cached = this.safetyCache.get(mint);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }

    // 2. In-flight promise deduplication: share validation promise if already in-flight
    const inFlight = this.safetyInFlight.get(mint);
    if (inFlight) {
      return inFlight;
    }

    const ctx: SafetyContext = {
      creator: intel?.creator,
      totalSupply: intel?.totalSupply,
      protocolTokenAccounts: intel?.protocolTokenAccounts,
      protocolOwners: intel?.protocolOwners,
    };

    const validationPromise = (async (): Promise<SafetyVerdict> => {
      try {
        const verdict = await OnChainValidator.assessCriticalSafety(mint, ctx);

        // Cache result for 30 minutes
        this.safetyCache.set(mint, { result: verdict, expiresAt: Date.now() + 30 * 60 * 1000 });
        return verdict;
      } catch (e: any) {
        // Fail-open por POLÍTICA (un fallo del validador —RPC caído, timeout— no
        // debe silenciar FOMO legítimo), pero RUIDOSO: este catch antes era mudo,
        // así que cualquier avería o refactor convertía la compuerta en un
        // "siempre seguro" indistinguible de un token realmente limpio.
        logger.warn(
          `[CRITICAL_SAFETY_GATE] ${mint}: la validación falló (${e?.message || e}) — ` +
          'fail-open: se trata como SEGURO (revisar RPC/Mongo)'
        );
        return {
          safe: true,
          reason: `validator failed (${e?.message || e}) — fail-open`,
          deployerRisk: 'UNKNOWN',
          bundled: { value: -1, status: 'ERROR', excluded: 0 },
        };
      } finally {
        this.safetyInFlight.delete(mint);
      }
    })();

    this.safetyInFlight.set(mint, validationPromise);
    return validationPromise;
  }



  /**
   * Drops a mint from the convergence pipeline: buffer, pending persist timer
   * and durable state.
   *
   * NO borra `safetyCache` ni el lock `analysisLockCache('safety_<mint>')`, y es
   * DELIBERADO, no un olvido:
   *   - el veredicto cacheado es de un token que el validador ya marcó, así que
   *     conservarlo evita re-consultar el RPC (tier gratuito) en cada intento
   *     posterior dentro de la ventana de 30 min;
   *   - el lock no persiste por su cuenta: `CacheManager.analysisLockCache` es un
   *     LRUCache con TTL de 60 s (`src/shared/cache.ts`), se autolimpia;
   *   - el veredicto caduca solo (30 min) y, si alguien quisiera revocarlo antes,
   *     tendría que ser por una mejora de reputación del deployer, no por un drop.
   */
  private dropConvergence(mint: string) {
    this.buffer.delete(mint);
    const existingTimer = this.persistTimers.get(mint);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.persistTimers.delete(mint);
    }
    // Delete from durable state (fire and forget)
    FomoConvergenceState.deleteOne({ mint }).catch(err => 
      logger.error(`[CONVERGENCE] Error deleting state for ${mint}: ${err.message}`)
    );
  }

  private cleanupBuffer() {
    const now = Date.now();
    for (const [mint, item] of this.buffer.entries()) {
      // Keep in buffer for up to 30 mins to allow late updates or to avoid quick resets
      if (now - item.firstBuyAt > 30 * 60 * 1000) {
        this.dropConvergence(mint);
      }
    }
    // Prune stale or empty traders from moonSignalTracker
    for (const [trader, byMint] of this.moonSignalTracker.entries()) {
      for (const [mint, ts] of byMint) {
        if (now - ts > this.moonCapWindowMs) byMint.delete(mint);
      }
      if (byMint.size === 0) {
        this.moonSignalTracker.delete(trader);
      }
    }
    // Prune expired safetyCache entries
    for (const [mint, item] of this.safetyCache.entries()) {
      if (now > item.expiresAt) {
        this.safetyCache.delete(mint);
      }
    }
  }
}

export const ConvergenceDetector = new ConvergenceDetectorService();
