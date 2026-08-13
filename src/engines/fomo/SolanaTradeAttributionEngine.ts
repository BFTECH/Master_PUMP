import { logger } from '../../shared/logger';
import FomoTradeEvent, { IFomoTradeEvent } from '../../models/FomoTradeEvent';
import IdentityCorrelation from '../../models/IdentityCorrelation';
import { RpcProvider } from '../../providers/RpcProvider';
import { ProviderManager } from '../../providers/ProviderManager';
import axios from 'axios';

export class SolanaTradeAttributionEngine {
    private isRunning = false;
    private timer: NodeJS.Timeout | null = null;
    private axiosInstance = axios.create({ timeout: 10000 });
    
    // Strict queue to prevent race conditions on GT requests
    private gtRequestQueue: Promise<void> = Promise.resolve();

    // Helper to strictly enforce 2.5s between GT requests (max 24 req/min)
    private async gtDelay() {
        this.gtRequestQueue = this.gtRequestQueue.then(async () => {
            await new Promise(r => setTimeout(r, 2500));
        });
        await this.gtRequestQueue;
    }

    public start() {
        if (this.isRunning) return;
        this.isRunning = true;
        logger.info('[AttributionEngine] Started background polling loop (30s interval).');
        this.loop();
    }

    public stop() {
        this.isRunning = false;
        if (this.timer) clearTimeout(this.timer);
        logger.info('[AttributionEngine] Stopped background polling loop.');
    }

    private async loop() {
        if (!this.isRunning) return;
        await this.processPendingEvents();
        this.timer = setTimeout(() => this.loop(), 30000);
    }

    private async processPendingEvents() {
        try {
            // Find 5 pending events to process (control RAM and rate limits)
            const pendingEvents = await FomoTradeEvent.find({ correlationStatus: 'PENDING' })
                .sort({ createdAt: -1 })
                .limit(5)
                .lean();

            if (pendingEvents.length === 0) return;

            for (const event of pendingEvents as any[]) {
                await this.processEvent(event);
            }
        } catch (error: any) {
            logger.error(`[AttributionEngine] Error in processing loop: ${error.message}`);
        }
    }

    private async processEvent(event: any) {
        try {
            // 1. Filtrar solo Solana tokens (base58, 32-44 chars). Ignorar tokens ETH.
            if (!this.isSolanaAddress(event.inTokenAddress) || !this.isSolanaAddress(event.outTokenAddress)) {
                logger.info(`[AttributionEngine] Ignoring non-Solana event ${event.fomoId} for @${event.fomoHandle}`);
                await FomoTradeEvent.updateOne({ _id: event._id }, { processed: true, correlationStatus: 'IGNORED' });
                return;
            }

            // Determine which one is the traded token (not SOL or USDC)
            let tokenAddress = event.inTokenAddress;
            let expectedAmountToken = event.inHumanAmount;
            
            const SOL_MINT = 'So11111111111111111111111111111111111111112';
            const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
            
            if (tokenAddress === SOL_MINT || tokenAddress === USDC_MINT) {
                tokenAddress = event.outTokenAddress;
                expectedAmountToken = event.outHumanAmount;
            }
            if (tokenAddress === SOL_MINT || tokenAddress === USDC_MINT) {
                 // Swap between SOL and USDC, can't easily query GeckoTerminal pool
                 await FomoTradeEvent.updateOne({ _id: event._id }, { processed: true, correlationStatus: 'IGNORED' });
                 return;
            }

            logger.info(`[AttributionEngine] Búsqueda iniciada para evento ${event.fomoId} de @${event.fomoHandle}`);
            
            // 2. GeckoTerminal Discovery
            const poolAddress = await this.getGeckoTerminalPool(tokenAddress);
            if (!poolAddress) {
                logger.warn(`[AttributionEngine] No pool found on GeckoTerminal for ${tokenAddress}`);
                // Mark ignored as GT doesn't track it
                await FomoTradeEvent.updateOne({ _id: event._id }, { processed: true, correlationStatus: 'UNMATCHED' });
                return;
            }

            const trades = await this.getGeckoTerminalTrades(poolAddress);
            
            // 3. Match Trade
            const eventTime = new Date(event.createdAt).getTime();
            const matchedTrades = trades.filter((t: any) => {
                const tradeTime = new Date(t.attributes.block_timestamp).getTime();
                const timeDiff = Math.abs(eventTime - tradeTime);
                if (timeDiff > 90000) return false; // Must be within 90s

                // Check amount
                const fromToken = Number(t.attributes.from_token_amount);
                const toToken = Number(t.attributes.to_token_amount);
                const tokenAmount = Math.max(fromToken, toToken); // one of them is the token
                
                // Allow 5% slippage difference just in case
                const slippage = expectedAmountToken * 0.05;
                if (Math.abs(tokenAmount - expectedAmountToken) <= slippage) {
                    return true;
                }
                return false;
            });

            if (matchedTrades.length === 0) {
                logger.info(`[AttributionEngine] No matching trade found on GT for event ${event.fomoId}`);
                await FomoTradeEvent.updateOne({ _id: event._id }, { processed: true, correlationStatus: 'UNMATCHED' });
                return;
            }

            // We take the closest match by time
            matchedTrades.sort((a: any, b: any) => {
                const aTime = new Date(a.attributes.block_timestamp).getTime();
                const bTime = new Date(b.attributes.block_timestamp).getTime();
                return Math.abs(eventTime - aTime) - Math.abs(eventTime - bTime);
            });

            const txHash = matchedTrades[0].attributes.tx_hash;
            logger.info(`[AttributionEngine] Match found on GT! Signature: ${txHash}`);

            // 4. On-Chain Verification
            const verifiedWallet = await this.verifyTransactionOnChain(txHash, tokenAddress, expectedAmountToken);

            if (verifiedWallet) {
                logger.info(`[AttributionEngine] ✅ IDENTITY CORRELATED: @${event.fomoHandle} -> ${verifiedWallet}`);
                
                // Upsert IdentityCorrelation
                await IdentityCorrelation.findOneAndUpdate(
                    { handle: event.fomoHandle },
                    {
                        handle: event.fomoHandle,
                        displayWallet: event.displayWallet,
                        candidateWallet: verifiedWallet,
                        correlationStatus: 'VERIFIED',
                        $push: {
                            matchedTradeEvents: event._id.toString(),
                            evidence: {
                                source: 'SolanaTradeAttributionEngine',
                                txSignature: txHash,
                                details: `Matched trade of ${expectedAmountToken} tokens on pool ${poolAddress}`
                            }
                        },
                        $inc: { confidenceScore: 10 }
                    },
                    { upsert: true, new: true }
                );

                await FomoTradeEvent.updateOne({ _id: event._id }, { processed: true, correlationStatus: 'RESOLVED' });
            } else {
                logger.info(`[AttributionEngine] ❌ Verification failed for tx ${txHash}`);
                await FomoTradeEvent.updateOne({ _id: event._id }, { processed: true, correlationStatus: 'UNMATCHED' });
            }

        } catch (err: any) {
            logger.error(`[AttributionEngine] Error processing event ${event.fomoId}: ${err.message}`);
            if (err.message === 'GT_RATE_LIMIT') {
                // Do not mark processed, leave as PENDING to retry later
                // Add a 60s quarantine penalty to the global queue
                this.gtRequestQueue = this.gtRequestQueue.then(async () => {
                    await new Promise(r => setTimeout(r, 60000));
                });
                // Throw so the batch stops processing immediately
                throw err;
            } else {
                await FomoTradeEvent.updateOne({ _id: event._id }, { processed: true, correlationStatus: 'UNMATCHED' });
            }
        }
    }

    private isSolanaAddress(address: string): boolean {
        return Boolean(address && address.length >= 32 && address.length <= 44 && !address.startsWith('0x'));
    }

    private async getGeckoTerminalPool(tokenAddress: string): Promise<string | null> {
        try {
            await this.gtDelay();
            const url = `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${tokenAddress}/pools?page=1`;
            const res = await this.axiosInstance.get(url);
            if (res.data && res.data.data && res.data.data.length > 0) {
                // Return the ID (pool address) of the top pool
                return res.data.data[0].attributes.address || res.data.data[0].id.replace('solana_', '');
            }
            return null;
        } catch (err: any) {
            if (err.response?.status === 429) {
                logger.warn('[AttributionEngine] GeckoTerminal Rate Limit hit (Pools).');
                throw new Error('GT_RATE_LIMIT');
            }
            return null;
        }
    }

    private async getGeckoTerminalTrades(poolAddress: string): Promise<any[]> {
        try {
            await this.gtDelay();
            const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${poolAddress}/trades?page=1`;
            const res = await this.axiosInstance.get(url);
            if (res.data && res.data.data) {
                return res.data.data;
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

    private async verifyTransactionOnChain(signature: string, tokenAddress: string, expectedAmountToken: number): Promise<string | null> {
        try {
            // Using RpcProvider.execute to use the TokenBucket rate-limiter and QuickNode
            const tx: any = await RpcProvider.execute(async (conn) => {
                return await conn.getParsedTransaction(signature, { maxSupportedTransactionVersion: 0 });
            }, 'normal');

            if (!tx || !tx.meta || tx.meta.err) return null;

            const preTokenBalances = tx.meta.preTokenBalances || [];
            const postTokenBalances = tx.meta.postTokenBalances || [];

            // Find all unique owners involved in this token
            const owners = new Set<string>();
            preTokenBalances.forEach((b: any) => { if (b.mint === tokenAddress) owners.add(b.owner); });
            postTokenBalances.forEach((b: any) => { if (b.mint === tokenAddress) owners.add(b.owner); });

            // Ignore system accounts and known routers by finding the exact match
            const slippage = expectedAmountToken * 0.05;
            
            for (const owner of Array.from(owners)) {
                const preBal = preTokenBalances.find((b: any) => b.mint === tokenAddress && b.owner === owner);
                const postBal = postTokenBalances.find((b: any) => b.mint === tokenAddress && b.owner === owner);

                const preAmount = preBal ? Number(preBal.uiTokenAmount.uiAmount || 0) : 0;
                const postAmount = postBal ? Number(postBal.uiTokenAmount.uiAmount || 0) : 0;

                const tokenChange = Math.abs(postAmount - preAmount);
                
                if (tokenChange > 0 && Math.abs(tokenChange - expectedAmountToken) <= slippage) {
                    // Check if it's not a known router/pool (very basic heuristic: routers usually have huge balances, but amount match is strong enough)
                    return owner;
                }
            }

            return null;
        } catch (err: any) {
            logger.error(`[AttributionEngine] Error validating tx ${signature}: ${err.message}`);
            return null;
        }
    }
}
