import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import FomoTradeEvent from '../../models/FomoTradeEvent';
import IdentityCorrelation from '../../models/IdentityCorrelation';
import FomoIdentity from '../../models/FomoIdentity';
import { RpcProvider } from '../../providers/RpcProvider';
import axios from 'axios';
import {
  analyzeLegs,
  attributeWallets,
  accumulateEvidence,
  resolveIdentityStatus,
  matchTrade,
  GroundTruthInfo,
  TradeCandidate,
  AttributionConfig,
} from './attributionCore';

export class SolanaTradeAttributionEngine {
    private isRunning = false;
    private timer: NodeJS.Timeout | null = null;
    private axiosInstance = axios.create({ timeout: 10000 });

    // Strict queue to prevent race conditions on GT requests
    private gtRequestQueue: Promise<void> = Promise.resolve();

    // Token → candidate pools cache. Stores MULTIPLE candidate pools per token
    // (never a single "first" pool), so a token with Raydium + Meteora + Orca
    // liquidity is matched against all of them.
    private poolCache = new Map<string, { pools: string[]; at: number }>();
    private readonly POOL_CACHE_TTL_MS = 60 * 60 * 1000;       // 60 min for found pools
    private readonly POOL_CACHE_TTL_NULL_MS = 15 * 60 * 1000;  // 15 min for a negative result
    private readonly POOL_CACHE_MAX_ENTRIES = 20000;
    private lastBulkIgnoreAt = 0;
    private readonly BULK_IGNORE_INTERVAL_MS = 30 * 1000;

    // V2 attribution config (feature-flagged, tunable via env).
    private cfg: AttributionConfig = config.fomoAttribution as AttributionConfig;

    // Helper to strictly enforce 2.5s between GT requests (max 24 req/min)
    private async gtDelay() {
        this.gtRequestQueue = this.gtRequestQueue.then(async () => {
            await new Promise(r => setTimeout(r, 2500));
        });
        await this.gtRequestQueue;
    }

    public start() {
        if (this.isRunning) return;
        if (!config.attributionV2Enabled) {
            logger.warn('[AttributionEngine] ATTRIBUTION_V2 disabled. Engine will NOT process events (kill-switch).');
            return;
        }
        this.isRunning = true;
        logger.info('[AttributionEngine] Started background polling loop (continuous, V2 evidence engine).');
        this.loop();
    }

    public stop() {
        this.isRunning = false;
        if (this.timer) clearTimeout(this.timer);
        logger.info('[AttributionEngine] Stopped background polling loop.');
    }

    private async loop() {
        if (!this.isRunning) return;
        let idle = true;
        try {
            // Cheap periodic sweep: bulk-mark EVM (0x) events as IGNORED. They never
            // need GeckoTerminal, so they must not wait in the PENDING queue.
            if (Date.now() - this.lastBulkIgnoreAt >= this.BULK_IGNORE_INTERVAL_MS) {
                this.lastBulkIgnoreAt = Date.now();
                await this.bulkIgnoreNonSolana();
            }
            idle = await this.processPendingEvents();
        } catch (error: any) {
            logger.error(`[AttributionEngine] Error in processing loop: ${error.message}`);
        }
        // Continuous draining: gtDelay() is the real rate limiter. Only back off when idle.
        this.timer = setTimeout(() => this.loop(), idle ? 30000 : 1000);
    }

    private async processPendingEvents(): Promise<boolean> {
        const pendingEvents = await FomoTradeEvent.find({ correlationStatus: 'PENDING' })
            .sort({ createdAt: -1 })
            .limit(10)
            .lean();

        if (pendingEvents.length === 0) return true;

        for (const event of pendingEvents as any[]) {
            await this.processEvent(event);
        }
        return false;
    }

    private async bulkIgnoreNonSolana(): Promise<void> {
        try {
            const result = await FomoTradeEvent.updateMany(
                {
                    correlationStatus: 'PENDING',
                    $or: [
                        { inTokenAddress: /^0x/i },
                        { outTokenAddress: /^0x/i },
                    ],
                },
                { $set: { processed: true, correlationStatus: 'IGNORED' } }
            );
            if (result.modifiedCount && result.modifiedCount > 0) {
                logger.info(`[AttributionEngine] Bulk-ignored ${result.modifiedCount} non-Solana (EVM) events.`);
            }
        } catch (error: any) {
            logger.warn(`[AttributionEngine] bulkIgnoreNonSolana error: ${error.message}`);
        }
    }

    private async processEvent(event: any) {
        try {
            // 1. Filtrar solo Solana tokens (base58, 32-44 chars). Ignorar tokens ETH.
            if (!this.isSolanaAddress(event.inTokenAddress) || !this.isSolanaAddress(event.outTokenAddress)) {
                await FomoTradeEvent.updateOne({ _id: event._id }, { processed: true, correlationStatus: 'IGNORED' });
                return;
            }

            // 2. Analyze the swap legs (direction + token + quote).
            const legs = analyzeLegs({
                inTokenAddress: event.inTokenAddress,
                outTokenAddress: event.outTokenAddress,
                inHumanAmount: Number(event.inHumanAmount) || 0,
                outHumanAmount: Number(event.outHumanAmount) || 0,
            });

            if (!legs.valid || !legs.tokenAddress) {
                // SOL<->USDC/USDT or otherwise not attributable.
                await FomoTradeEvent.updateOne({ _id: event._id }, { processed: true, correlationStatus: 'IGNORED' });
                return;
            }

            const tokenAddress = legs.tokenAddress;
            logger.info(`[AttributionEngine] Processing @${event.fomoHandle} (${legs.direction}) token=${tokenAddress.slice(0, 8)}`);

            // 3. Candidate pools + trades (NOT first-pool).
            const pools = await this.getGeckoTerminalPools(tokenAddress);
            if (pools.length === 0) {
                await FomoTradeEvent.updateOne({ _id: event._id }, { processed: true, correlationStatus: 'UNMATCHED' });
                return;
            }

            const trades: TradeCandidate[] = [];
            for (const pool of pools) {
                const t = await this.getGeckoTerminalTrades(pool);
                trades.push(...t);
            }

            // 4. Composite trade match (both legs, direction, score).
            const eventTimeMs = new Date(event.createdAt).getTime();
            const match = matchTrade(legs, trades, eventTimeMs, this.cfg);
            if (!match.matched || !match.txHash) {
                logger.info(`[AttributionEngine] ${match.ambiguous ? 'AMBIGUOUS' : 'NO_MATCH'} for ${event.fomoId} score=${match.score.toFixed(3)} :: ${match.reasons.join(', ')}`);
                await FomoTradeEvent.updateOne(
                    { _id: event._id },
                    { processed: true, correlationStatus: 'UNMATCHED', matchScore: match.score }
                );
                return;
            }

            // 5. Fetch the parsed transaction. The version cap must be configurable:
            // pinning 0 makes the RPC reject every version-1 tx outright, which would
            // silently mark real trades as UNMATCHED.
            const tx = await RpcProvider.execute(async (conn) => {
                return await conn.getParsedTransaction(match.txHash!, { maxSupportedTransactionVersion: config.solanaMaxTxVersion });
            }, 'parsing');

            if (!tx || !tx.meta || tx.meta.err) {
                await FomoTradeEvent.updateOne(
                    { _id: event._id },
                    {
                        processed: true, correlationStatus: 'UNMATCHED',
                        matchedSignature: match.txHash, matchedPool: match.pool,
                        matchScore: match.score, direction: legs.direction,
                    }
                );
                return;
            }

            // 6. Direction-aware wallet attribution (all candidates, scored, exclusions).
            const attribution = attributeWallets(tx, legs, this.cfg);
            if (attribution.candidates.length === 0) {
                logger.info(`[AttributionEngine] No viable wallet candidates for ${match.txHash}`);
                await FomoTradeEvent.updateOne(
                    { _id: event._id },
                    {
                        processed: true, correlationStatus: 'UNMATCHED',
                        matchedSignature: match.txHash, matchedPool: match.pool,
                        matchScore: match.score, direction: legs.direction,
                    }
                );
                return;
            }

            if (attribution.ambiguous) {
                logger.info(`[AttributionEngine] AMBIGUOUS wallet candidates for ${match.txHash} (top scores too close). Preferring UNMATCHED.`);
                await FomoTradeEvent.updateOne(
                    { _id: event._id },
                    {
                        processed: true, correlationStatus: 'UNMATCHED',
                        matchedSignature: match.txHash, matchedPool: match.pool,
                        matchScore: match.score, direction: legs.direction,
                    }
                );
                return;
            }

            const best = attribution.candidates[0];
            logger.info(`[AttributionEngine] 🎯 @${event.fomoHandle} → candidate ${best.wallet} (walletScore=${best.score.toFixed(3)})`);

            // 7. Ground truth cross-check (FomoIdentity = authority).
            const gt = await this.loadGroundTruth(event.fomoHandle);

            // 8. Accumulate evidence and resolve the identity-level state.
            const normalizedHandle = event.fomoHandle.toLowerCase().replace(/^@/, '');
            const existing = await IdentityCorrelation.findOne({ fomoHandle: normalizedHandle }).lean();

            const candidatesAcc = (existing?.candidates || []).map((c: any) => ({
                wallet: c.wallet,
                matchedTradeEvents: Array.isArray(c.matchedTradeEvents) ? [...c.matchedTradeEvents] : [],
                evidences: (c.evidences || []).map((e: any) => ({
                    signature: e.signature,
                    token: e.token,
                    timestamp: e.timestamp instanceof Date ? e.timestamp.getTime() : Number(e.timestamp || Date.now()),
                    matchScore: e.matchScore ?? 0,
                    walletScore: e.walletScore ?? 0,
                })),
                aggregateConfidence: c.aggregateConfidence ?? 0,
                firstMatchAt: c.firstMatchAt instanceof Date ? c.firstMatchAt.getTime() : Number(c.firstMatchAt || Date.now()),
                lastMatchAt: c.lastMatchAt instanceof Date ? c.lastMatchAt.getTime() : Number(c.lastMatchAt || Date.now()),
            }));

            const summary = accumulateEvidence(candidatesAcc, best.wallet, event.fomoId, {
                signature: match.txHash,
                token: tokenAddress,
                timestamp: eventTimeMs,
                matchScore: match.score,
                walletScore: best.score,
            });

            const resolution = resolveIdentityStatus({
                summary,
                groundTruth: gt ? gt.info : null,
                cfg: this.cfg,
            });

            // 9. Persist IdentityCorrelation (evidence + cross-check result).
            const persistCandidates = summary.candidates.map((c) => ({
                wallet: c.wallet,
                matchedTradeEvents: c.matchedTradeEvents,
                evidences: c.evidences.map((e) => ({
                    signature: e.signature,
                    token: e.token,
                    timestamp: new Date(e.timestamp),
                    matchScore: e.matchScore,
                    walletScore: e.walletScore,
                    confidenceScore: Math.min(1, Math.max(0, e.matchScore * e.walletScore)),
                })),
                aggregateConfidence: c.aggregateConfidence,
                firstMatchAt: new Date(c.firstMatchAt),
                lastMatchAt: new Date(c.lastMatchAt),
            }));

            const setDoc: any = {
                fomoHandle: normalizedHandle,
                status: resolution.status,
                verifiedWallet: resolution.status === 'VERIFIED' ? best.wallet : null,
                lastAttributedWallet: best.wallet,
                candidates: persistCandidates,
                updatedAt: new Date(),
            };
            if (gt) {
                setDoc.groundTruthWallet = gt.info.wallet;
                setDoc.groundTruthSource = gt.source;
                setDoc.groundTruthAsOf = new Date();
            }

            await IdentityCorrelation.findOneAndUpdate(
                { fomoHandle: normalizedHandle },
                { $set: setDoc },
                { upsert: true, new: true }
            );

            // 10. Mark the event RESOLVED with full evidence.
            await FomoTradeEvent.updateOne(
                { _id: event._id },
                {
                    processed: true,
                    correlationStatus: 'RESOLVED',
                    matchedSignature: match.txHash,
                    matchedPool: match.pool,
                    matchScore: match.score,
                    direction: legs.direction,
                }
            );

            logger.info(`[AttributionEngine] ${resolution.status} @${event.fomoHandle} → ${best.wallet} (${resolution.reason})`);

        } catch (err: any) {
            logger.error(`[AttributionEngine] Error processing event ${event.fomoId}: ${err.message}`);
            if (err.message === 'GT_RATE_LIMIT') {
                // Do not mark processed, leave as PENDING to retry later.
                // Add a 60s quarantine penalty to the global queue.
                this.gtRequestQueue = this.gtRequestQueue.then(async () => {
                    await new Promise(r => setTimeout(r, 60000));
                });
                // Throw so the batch stops processing immediately.
                throw err;
            } else {
                await FomoTradeEvent.updateOne({ _id: event._id }, { processed: true, correlationStatus: 'UNMATCHED' });
            }
        }
    }

    private isSolanaAddress(address: string): boolean {
        return Boolean(address && address.length >= 32 && address.length <= 44 && !address.startsWith('0x'));
    }

    /**
     * Returns the top-K candidate pools for a token (GeckoTerminal sorts by
     * liquidity by default). Never a single "first" pool.
     */
    private async getGeckoTerminalPools(tokenAddress: string): Promise<string[]> {
        const cached = this.poolCache.get(tokenAddress);
        if (cached) {
            const ttl = cached.pools.length > 0 ? this.POOL_CACHE_TTL_MS : this.POOL_CACHE_TTL_NULL_MS;
            if (Date.now() - cached.at < ttl) {
                return cached.pools;
            }
        }

        try {
            await this.gtDelay();
            const url = `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${tokenAddress}/pools?page=1`;
            const res = await this.axiosInstance.get(url);
            let pools: string[] = [];
            if (res.data && res.data.data && res.data.data.length > 0) {
                const k = Math.max(1, this.cfg.poolCandidates ?? 4);
                pools = res.data.data.slice(0, k).map((p: any) =>
                    p.attributes?.address || (p.id || '').replace('solana_', '')
                ).filter((a: string) => a && a.length > 0);
            }
            this.cachePools(tokenAddress, pools);
            return pools;
        } catch (err: any) {
            if (err.response?.status === 429) {
                logger.warn('[AttributionEngine] GeckoTerminal Rate Limit hit (Pools).');
                throw new Error('GT_RATE_LIMIT');
            }
            // Transient error → do not cache, so a later attempt can retry.
            return [];
        }
    }

    private cachePools(tokenAddress: string, pools: string[]): void {
        if (this.poolCache.size >= this.POOL_CACHE_MAX_ENTRIES) {
            const now = Date.now();
            for (const [key, entry] of this.poolCache) {
                const ttl = entry.pools.length > 0 ? this.POOL_CACHE_TTL_MS : this.POOL_CACHE_TTL_NULL_MS;
                if (now - entry.at >= ttl) this.poolCache.delete(key);
            }
            if (this.poolCache.size >= this.POOL_CACHE_MAX_ENTRIES) this.poolCache.clear();
        }
        this.poolCache.set(tokenAddress, { pools, at: Date.now() });
    }

    private async getGeckoTerminalTrades(poolAddress: string): Promise<TradeCandidate[]> {
        try {
            await this.gtDelay();
            const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${poolAddress}/trades?page=1`;
            const res = await this.axiosInstance.get(url);
            if (res.data && res.data.data) {
                return res.data.data.map((t: any) => ({
                    txHash: t.attributes?.tx_hash,
                    pool: poolAddress,
                    fromToken: t.attributes?.from_token_address,
                    toToken: t.attributes?.to_token_address,
                    fromAmount: Number(t.attributes?.from_token_amount) || 0,
                    toAmount: Number(t.attributes?.to_token_amount) || 0,
                    blockTimestamp: new Date(t.attributes?.block_timestamp).getTime(),
                })).filter((t: TradeCandidate) => t.txHash);
            }
            return [];
        } catch (err: any) {
            if (err.response?.status === 429) {
                logger.warn('[AttributionEngine] GeckoTerminal Rate Limit hit (Trades).');
                throw new Error('GT_RATE_LIMIT');
            }
            return [];
        }
    }

    /**
     * Loads the authoritative identity for a handle from FomoIdentity.
     * Returns the active verified wallet plus the full set of historical
     * wallets (previousWallets + any non-active wallets) so a rotated wallet is
     * recognised as a legitimate historical match, not a CONFLICT.
     */
    private async loadGroundTruth(handle: string): Promise<{ info: GroundTruthInfo; source: string } | null> {
        try {
            const normalized = handle.toLowerCase().replace(/^@/, '');
            const identities = await FomoIdentity.find({ handle: normalized }).lean();
            if (!identities || identities.length === 0) return null;

            const active = (identities as any[]).find((i: any) => i.isActive && i.verified)
                || (identities as any[]).find((i: any) => i.isActive);
            if (!active || !active.wallet || !active.verified) return null;

            const prev = new Set<string>();
            for (const i of identities as any[]) {
                if (Array.isArray(i.previousWallets)) i.previousWallets.forEach((w: string) => prev.add(w));
                if (i.wallet && i.wallet !== active.wallet) prev.add(i.wallet);
            }

            return {
                info: { wallet: active.wallet, previousWallets: Array.from(prev) },
                source: (active.verificationSource || 'unknown') as string,
            };
        } catch (err: any) {
            logger.error(`[AttributionEngine] loadGroundTruth error for @${handle}: ${err.message}`);
            return null;
        }
    }
}
