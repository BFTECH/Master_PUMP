import { HeliusProvider } from '../../providers/HeliusProvider';
import { AlchemyProvider } from '../../providers/AlchemyProvider';
import { ValidationCloudProvider } from '../../providers/ValidationCloudProvider';
import { ProviderManager } from '../../providers/ProviderManager';
import { RpcProvider } from '../../providers/RpcProvider';
import { logger } from '../../shared/logger';
import { CacheManager } from '../../shared/cache';
import Trade from '../../models/Trade';
import Token from '../../models/Token';
import { DefiLlamaStub } from '../../providers/DefiLlamaStub';
import { MetricsCollector } from '../../shared/metrics';
import { MarketRegimeManager } from '../alpha/MarketRegimeManager';
import { QueueManager } from '../../queue/QueueManager';


export class TradeReconstructionEngine {
  /**
   * Reconstructs trades for a given token mint using rotated RPC providers,
   * updates token metrics, and caches the result.
   */
  public static async reconstructTrades(mint: string, limit = 30): Promise<any[]> {
    // 1. Check Cache
    const cached = CacheManager.tradeReconstructionCache.get(mint);
    if (cached) {
      logger.debug(`[TRADE_RECON_ENGINE] Returning cached trades for token: ${mint}`);
      return cached;
    }

    let tokenDocStatus = 'candidate';
    let confidence = 0;
    let lastVolume = 0;
    try {
      const tokenDoc = await Token.findOne({ mint }, { status: 1, confidenceScore: 1, metrics: 1 }).lean();
      if (tokenDoc) {
        if (tokenDoc.status) tokenDocStatus = tokenDoc.status;
        if (tokenDoc.confidenceScore) confidence = tokenDoc.confidenceScore;
        if (tokenDoc.metrics && tokenDoc.metrics.length > 0) {
          lastVolume = tokenDoc.metrics[tokenDoc.metrics.length - 1].volume || 0;
        }
      }
    } catch (err: any) {
      logger.error(`[TRADE_RECON_ENGINE] Error loading token status for ${mint}:`, err.message);
    }

    if (tokenDocStatus === 'candidate' || tokenDocStatus === 'promising') {
      let isDeepFetchAllowed = true;
      try {
        const regimeParams = await MarketRegimeManager.getActiveParameters();
        if (regimeParams.deepFetchDisabled && confidence < 0.6) {
          isDeepFetchAllowed = false;
          logger.info(`[TRADE_RECON_ENGINE] Deep fetch blocked by Market Regime Policy for ${mint} (Conf: ${confidence.toFixed(2)})`);
        }
      } catch (err: any) {
        logger.error(`[TRADE_RECON_ENGINE] Error loading regime parameters:`, err.message);
      }

      if (isDeepFetchAllowed && lastVolume > 15 && confidence > 0.4) {
        limit = 30; // Selective deep fetch for highly promising candidates
        logger.info(`[TRADE_RECON_ENGINE] Selective deep fetch triggered for ${tokenDocStatus} ${mint} (Vol: ${lastVolume.toFixed(2)} SOL, Conf: ${confidence.toFixed(2)})`);
      } else {
        limit = 10;
      }
    }

    logger.info(`[TRADE_RECON_ENGINE] Reconstructing trades for token: ${mint} (Limit: ${limit})`);

    try {
      // 2. Fetch transactions via rotation
      const rawTxs = await ProviderManager.executeWithRotation(async (provider) => {
        const start = Date.now();
        try {
          let res;
          if (provider === 'helius') {
            res = await HeliusProvider.getParsedTransactions(mint, limit);
          } else if (provider === 'alchemy') {
            res = await AlchemyProvider.getParsedTransactions(mint, limit);
          } else {
            // validationcloud and getblock both use standard JSON-RPC via ValidationCloudProvider
            res = await ValidationCloudProvider.getParsedTransactions(mint, limit);
          }
          this.recordReconTelemetry(provider, true, Date.now() - start).catch(e =>
            logger.warn(`[TRADE_RECON_ENGINE] Failed to record telemetry: ${e.message}`)
          );
          return res;
        } catch (err: any) {
          this.recordReconTelemetry(provider, false).catch(e =>
            logger.warn(`[TRADE_RECON_ENGINE] Failed to record telemetry: ${e.message}`)
          );
          throw err;
        }
      }, { maxRetries: 5, initialDelayMs: 300 });

      if (!rawTxs || rawTxs.length === 0) {
        logger.warn(`[TRADE_RECON_ENGINE] No transactions fetched for token: ${mint}`);
        return [];
      }

      // 2.5 Early exit check
      const latestSig = rawTxs[0]?.signature || rawTxs[0]?.txSignature;
      if (latestSig) {
        const tokenDoc = await Token.findOne({ mint }, { lastProcessedSignature: 1, symbol: 1 }).lean();
        if (tokenDoc && tokenDoc.lastProcessedSignature === latestSig) {
          logger.info(`[TRADE_RECON_ENGINE] Early exit for ${tokenDoc.symbol || mint}: latest signature matches last processed (${latestSig})`);
          await MetricsCollector.incrementRpcAvoidedSigCheck();
          const existingTrades = await Trade.find({ mint }).sort({ timestamp: 1 }).lean();
          CacheManager.tradeReconstructionCache.set(mint, existingTrades);
          return existingTrades;
        }
      }

      const reconstructedTrades: any[] = [];
      const signaturesToFetch: string[] = [];

      // 3. Parse transactions
      for (const tx of rawTxs) {
        if (tx.source === 'ALCHEMY' || tx.source === 'VALIDATION_CLOUD' || (!tx.tokenTransfers && tx.signature)) {
          // It's a raw signature/basic transfer from Alchemy or generic JSON-RPC, need full parse
          signaturesToFetch.push(tx.signature);
        } else {
          // Enhanced Helius transaction format
          const trade = this.parseHeliusEnhancedTransaction(tx, mint);
          if (trade) reconstructedTrades.push(trade);
        }
      }

      // 4. Batch-fetch full parsed transactions from standard RPC connection if needed
      if (signaturesToFetch.length > 0) {
        try {
          // Query DB for already existing trades in signaturesToFetch to prevent redundant RPC fetch
          const existingTrades = await Trade.find({ txSignature: { $in: signaturesToFetch } }, { txSignature: 1 }).lean();
          const existingSignatures = new Set(existingTrades.map(t => t.txSignature));
          const signaturesToQuery = signaturesToFetch.filter(sig => !existingSignatures.has(sig));

          logger.debug(`[TRADE_RECON_ENGINE] Out of ${signaturesToFetch.length} signatures, ${signaturesToQuery.length} are new. (${existingSignatures.size} already in DB)`);

          if (signaturesToQuery.length > 0) {
            let resolvedProviderName: any = 'unknown';
            // Use 'high' priority (critical tier) which now routes ValidationCloud → Alchemy → GetBlock → Helius LAST
            // This avoids saturating Helius Free plan (10 req/s) with high-volume signature fetches.
            const fetchedTxs = await RpcProvider.execute(async (conn) => {
              const endpoint = conn.rpcEndpoint || (conn as any)._rpcEndpoint || '';
              resolvedProviderName = endpoint.includes('alchemy.com') 
                ? 'alchemy' 
                : (endpoint.includes('validationcloud.io') || endpoint.includes('quiknode.pro'))
                  ? 'validationcloud' 
                  : endpoint.includes('getblock')
                    ? 'getblock'
                    : endpoint.includes('helius')
                      ? 'helius'
                      : 'other';

              const isAlchemy = resolvedProviderName === 'alchemy';
              const supportsBatch = ProviderManager.supportsBatch(resolvedProviderName);
              const chunkSize = supportsBatch ? 20 : 1;
              const results: any[] = [];

              const start = Date.now();
              try {
                for (let i = 0; i < signaturesToQuery.length; i += chunkSize) {
                  if (i > 0 && isAlchemy) {
                    // Sleep for 800ms to allow Alchemy's rate limit bucket to refill
                    await new Promise(r => setTimeout(r, 800));
                  }
                  const chunk = signaturesToQuery.slice(i, i + chunkSize);
                  if (resolvedProviderName === 'helius') {
                    // Helius Free limits block any JSON-RPC batch request (even length 1)
                    // Call conn.getParsedTransaction(sig) individually.
                    const sig = chunk[0];
                    if (sig) {
                      const tx = await conn.getParsedTransaction(sig, {
                        maxSupportedTransactionVersion: 0
                      });
                      if (tx) results.push(tx);
                    }
                  } else {
                    const txs = await conn.getParsedTransactions(chunk, {
                      maxSupportedTransactionVersion: 0
                    });
                    results.push(...txs);
                  }
                }
                if (resolvedProviderName !== 'other' && resolvedProviderName !== 'unknown') {
                  this.recordReconTelemetry(resolvedProviderName, true, Date.now() - start).catch(e =>
                    logger.warn(`[TRADE_RECON_ENGINE] Failed to record telemetry: ${e.message}`)
                  );
                }
                return results;
              } catch (err: any) {
                if (resolvedProviderName !== 'other' && resolvedProviderName !== 'unknown') {
                  this.recordReconTelemetry(resolvedProviderName, false).catch(e =>
                    logger.warn(`[TRADE_RECON_ENGINE] Failed to record telemetry: ${e.message}`)
                  );
                }
                throw err;
              }
            }, 'normal');

            for (const tx of fetchedTxs) {
              const trade = this.parseSolanaTransaction(tx, mint, resolvedProviderName);
              if (trade) reconstructedTrades.push(trade);
            }
          }
        } catch (rpcErr: any) {
          logger.error(`[TRADE_RECON_ENGINE] Failed to fetch raw transactions for reconstruction:`, rpcErr.message);
        }
      }

      if (reconstructedTrades.length === 0) {
        logger.debug(`[TRADE_RECON_ENGINE] No valid trades reconstructed for token: ${mint}`);
        return [];
      }

      // Sort trades chronological ascending (oldest first)
      reconstructedTrades.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

      // 5. Bulk Upsert Trades to MongoDB
      const bulkOps = reconstructedTrades.map((trade) => ({
        updateOne: {
          filter: { txSignature: trade.txSignature },
          update: { $set: trade },
          upsert: true
        }
      }));
      await Trade.bulkWrite(bulkOps, { ordered: false });

      // 6. Update Token Metrics
      await this.updateTokenMetrics(mint, reconstructedTrades);

      // 6.5 Save last processed signature in DB
      if (latestSig) {
        await Token.updateOne({ mint }, { lastProcessedSignature: latestSig });
      }

      // 7. Cache results (60 seconds)
      CacheManager.tradeReconstructionCache.set(mint, reconstructedTrades);

      logger.info(`[TRADE_RECON_ENGINE] Successfully reconstructed ${reconstructedTrades.length} trades for token: ${mint}`);
      return reconstructedTrades;
    } catch (error: any) {
      logger.error(`[TRADE_RECON_ENGINE] Error reconstructing trades for ${mint}:`, error.message);
      return [];
    }
  }

  /**
   * Helper to parse a standard Solana RPC parsed transaction.
   * Runs both original and proposed parsers for comparative logging and validation.
   */
  private static parseSolanaTransaction(tx: any, mintAddress: string, providerName = 'unknown'): any | null {
    const signature = tx?.transaction?.signatures?.[0] || 'unknown';
    
    // 1. Run Original ATA-based parser
    const originalResult = this.parseSolanaTransactionOriginal(tx, mintAddress);
    
    // 2. Run Proposed owner-based parser
    const proposedResult = this.parseSolanaTransactionProposed(tx, mintAddress);
    
    // 3. Detailed logging & metric evaluation
    if (originalResult === null && proposedResult !== null) {
      logger.info(
        `[PARSER_DIVERGENCE] Divergence detected on signature ${signature} using provider '${providerName}'. ` +
        `Original: NULL (ATA mismatch), Proposed: VALID (${proposedResult.side} ${proposedResult.amountToken} tokens). ` +
        `owner-based parser accepted the trade.`
      );
    } else if (originalResult !== null && proposedResult === null) {
      logger.warn(
        `[PARSER_DIVERGENCE] UNEXPECTED divergence on signature ${signature} using provider '${providerName}'. ` +
        `Original: VALID, Proposed: NULL. Please inspect immediately.`
      );
    }
    
    // Log tokenChange = 0 discards for metrics
    if (proposedResult === null && tx && tx.meta && !tx.meta.err) {
      const accountKeys = tx.transaction.message.accountKeys.map((a: any) => 
        typeof a === 'string' ? a : a.pubkey.toBase58()
      );
      const feePayer = accountKeys[0];
      const preTokenBalances = tx.meta.preTokenBalances || [];
      const postTokenBalances = tx.meta.postTokenBalances || [];
      const hasTokenBalances = preTokenBalances.some((b: any) => b.mint === mintAddress) || 
                               postTokenBalances.some((b: any) => b.mint === mintAddress);
      
      if (hasTokenBalances) {
        logger.debug(`[PARSER_LOG] Trade discarded (tokenChange < 0.001) for signature ${signature} on provider '${providerName}'`);
      }
    }

    if (proposedResult !== null) {
      logger.info(`[PARSER_LOG] Trade accepted using owner-based logic. Signature: ${signature} on provider '${providerName}'`);
    }

    // Always return proposedResult to enable corrected functionality
    return proposedResult;
  }

  /**
   * Original ATA index key-based parser.
   */
  private static parseSolanaTransactionOriginal(tx: any, mintAddress: string): any | null {
    if (!tx || !tx.meta || tx.meta.err) return null;

    const signature = tx.transaction.signatures[0];
    const timestamp = tx.blockTime ? new Date(tx.blockTime * 1000) : new Date();
    
    const accountKeys = tx.transaction.message.accountKeys.map((a: any) => 
      typeof a === 'string' ? a : a.pubkey.toBase58()
    );
    const feePayer = accountKeys[0];

    const preTokenBalances = tx.meta.preTokenBalances || [];
    const postTokenBalances = tx.meta.postTokenBalances || [];

    // Find fee payer's token balance change
    const preBal = preTokenBalances.find((b: any) => b.mint === mintAddress && accountKeys[b.accountIndex] === feePayer);
    const postBal = postTokenBalances.find((b: any) => b.mint === mintAddress && accountKeys[b.accountIndex] === feePayer);

    const preAmount = preBal ? Number(preBal.uiTokenAmount.uiAmount || 0) : 0;
    const postAmount = postBal ? Number(postBal.uiTokenAmount.uiAmount || 0) : 0;

    const tokenChange = postAmount - preAmount;
    if (Math.abs(tokenChange) < 0.001) return null; // No token change for fee payer

    const side = tokenChange > 0 ? 'buy' : 'sell';
    const amountToken = Math.abs(tokenChange);
    
    const preSol = tx.meta.preBalances[0] || 0;
    const postSol = tx.meta.postBalances[0] || 0;
    const fee = tx.meta.fee || 0;
    const solChange = (preSol - postSol) / 1e9;
    const amountSol = Math.abs(solChange);
    
    return {
      wallet: feePayer,
      mint: mintAddress,
      side,
      amountSol,
      amountToken,
      timestamp,
      source: 'pumpdev',
      txSignature: signature
    };
  }

  /**
   * Proposed owner-based parser.
   */
  private static parseSolanaTransactionProposed(tx: any, mintAddress: string): any | null {
    if (!tx || !tx.meta || tx.meta.err) return null;

    const signature = tx.transaction.signatures[0];
    const timestamp = tx.blockTime ? new Date(tx.blockTime * 1000) : new Date();
    
    const accountKeys = tx.transaction.message.accountKeys.map((a: any) => 
      typeof a === 'string' ? a : a.pubkey.toBase58()
    );
    const feePayer = accountKeys[0];

    const preTokenBalances = tx.meta.preTokenBalances || [];
    const postTokenBalances = tx.meta.postTokenBalances || [];

    // Find fee payer's token balance change using owner
    const preBal = preTokenBalances.find((b: any) => b.mint === mintAddress && b.owner === feePayer);
    const postBal = postTokenBalances.find((b: any) => b.mint === mintAddress && b.owner === feePayer);

    const preAmount = preBal ? Number(preBal.uiTokenAmount.uiAmount || 0) : 0;
    const postAmount = postBal ? Number(postBal.uiTokenAmount.uiAmount || 0) : 0;

    const tokenChange = postAmount - preAmount;
    if (Math.abs(tokenChange) < 0.001) return null; // No token change for fee payer

    const side = tokenChange > 0 ? 'buy' : 'sell';
    const amountToken = Math.abs(tokenChange);
    
    const preSol = tx.meta.preBalances[0] || 0;
    const postSol = tx.meta.postBalances[0] || 0;
    const fee = tx.meta.fee || 0;
    const solChange = (preSol - postSol) / 1e9;
    const amountSol = Math.abs(solChange);
    
    return {
      wallet: feePayer,
      mint: mintAddress,
      side,
      amountSol,
      amountToken,
      timestamp,
      source: 'pumpdev',
      txSignature: signature
    };
  }

  /**
   * Helper to parse a Helius enhanced transaction.
   */
  private static parseHeliusEnhancedTransaction(tx: any, mintAddress: string): any | null {
    if (!tx || tx.description?.includes('failed') || tx.err) return null;

    const signature = tx.signature;
    const timestamp = tx.timestamp ? new Date(tx.timestamp * 1000) : new Date();
    const feePayer = tx.feePayer;

    const tokenTransfers = tx.tokenTransfers || [];
    const mintTransfers = tokenTransfers.filter((t: any) => t.mint === mintAddress || t.tokenMint === mintAddress);

    if (mintTransfers.length === 0) return null;

    const firstTransfer = mintTransfers[0];
    const amountToken = firstTransfer.tokenAmount || firstTransfer.amount || 0;
    if (amountToken === 0) return null;

    const isBuy = firstTransfer.toUserAccount === feePayer;
    const side = isBuy ? 'buy' : 'sell';

    const nativeTransfers = tx.nativeTransfers || [];
    const relevantSolTransfers = nativeTransfers.filter((n: any) => 
      n.toUserAccount === feePayer || n.fromUserAccount === feePayer
    );
    
    let amountSol = 0.01;
    if (relevantSolTransfers.length > 0) {
      const maxSolTransfer = Math.max(...relevantSolTransfers.map((n: any) => n.amount || 0));
      amountSol = maxSolTransfer / 1e9;
    }

    return {
      wallet: feePayer,
      mint: mintAddress,
      side,
      amountSol,
      amountToken,
      timestamp,
      source: 'pumpportal',
      txSignature: signature
    };
  }

  /**
   * Calculates new metrics and updates the Token document in MongoDB.
   */
  private static async updateTokenMetrics(mint: string, trades: any[]) {
    const token = await Token.findOne({ mint });
    if (!token) return;

    // Skip if MetricsCollector recently updated this token to prevent overwriting high-fidelity real-time metrics
    if (token.lastUpdatedAt && Date.now() - token.lastUpdatedAt.getTime() < 30000) {
      logger.debug(`[TRADE_RECON_ENGINE] Skipping metrics update for ${mint} as it was recently updated by MetricsCollector.`);
      return;
    }

    const allTrades = await Trade.find({ mint }).sort({ timestamp: 1 }).lean();
    if (allTrades.length === 0) return;

    // Fetch dynamic SOL price instead of hardcoding
    let solPriceUsd = 150; // fallback
    try {
      const conditions = await DefiLlamaStub.getMarketConditions();
      if (conditions && conditions.solPriceUsd) {
        solPriceUsd = conditions.solPriceUsd;
      }
    } catch {
      // Use fallback if API fails
    }

    const now = new Date();
    const oneMinAgo = new Date(now.getTime() - 60000);
    const twoMinAgo = new Date(now.getTime() - 120000);

    const buys = allTrades.filter((t) => t.side === 'buy');
    const sells = allTrades.filter((t) => t.side === 'sell');

    const buyCount = buys.length;
    const sellCount = sells.length;
    const volume = allTrades.reduce((sum, t) => sum + t.amountSol, 0);

    // Calculate Buy Velocity (buys in last 60s)
    const recentBuys = buys.filter((t) => t.timestamp >= oneMinAgo).length;
    const buyVelocity = recentBuys;

    // Calculate Momentum (acceleration: buys in [0, 60s] minus buys in [60s, 120s])
    const buys1 = recentBuys;
    const buys2 = buys.filter((t) => t.timestamp >= twoMinAgo && t.timestamp < oneMinAgo).length;
    const momentum = buys1 - buys2;

    // Calculate actual holders (wallets with positive balance)
    const balances: Record<string, number> = {};
    for (const t of allTrades) {
      if (!balances[t.wallet]) balances[t.wallet] = 0;
      if (t.side === 'buy') {
        balances[t.wallet] += t.amountToken;
      } else {
        balances[t.wallet] -= t.amountToken;
      }
    }
    const holdersCount = Object.values(balances).filter(b => b > 0.01).length;

    // Estimate price and market cap (using the latest trade)
    const latest = allTrades[allTrades.length - 1];
    const priceInSol = latest.amountToken > 0 ? latest.amountSol / latest.amountToken : 0;
    const marketCapSol = priceInSol * 1_000_000_000;
    const marketcap = Math.round(marketCapSol * solPriceUsd);

    // Estimate liquidity
    const netSol = buys.reduce((sum, t) => sum + t.amountSol, 0) - sells.reduce((sum, t) => sum + t.amountSol, 0);
    const curveSol = 30 + Math.max(0, netSol);
    const liquidity = Math.round(curveSol * 2 * solPriceUsd);

    // Save metrics snapshot (cap array size to 60, consistent with MetricsCollector)
    const metricSnapshot = {
      timestamp: now,
      marketcap,
      liquidity,
      holders: holdersCount,
      buyCount: buys.filter(t => t.timestamp >= oneMinAgo).length,
      sellCount: sells.filter(t => t.timestamp >= oneMinAgo).length,
      volume: allTrades.filter(t => t.timestamp >= oneMinAgo).reduce((sum, t) => sum + t.amountSol, 0)
    };

    token.marketcap = marketcap;
    token.liquidity = liquidity;
    token.holders = holdersCount;
    token.buyVelocity = buyVelocity;
    token.momentum = momentum;
    token.lastUpdatedAt = now;

    if (!token.metrics) token.metrics = [];
    token.metrics.push(metricSnapshot);
    if (token.metrics.length > 60) {
      token.metrics.shift();
    }

    await token.save();
  }

  /**
   * Helper to log success, failure, and running average latency into Redis hash keys pulse:metrics:recon:{provider}.
   */
  private static async recordReconTelemetry(provider: string, success: boolean, latencyMs?: number): Promise<void> {
    try {
      const redis = QueueManager.getRedisConnection();
      const key = `pulse:metrics:recon:${provider}`;
      if (success) {
        const newSuccessCount = await redis.hincrby(key, 'success', 1);
        if (latencyMs !== undefined) {
          const currentAvgRaw = await redis.hget(key, 'avg_latency');
          const currentAvg = currentAvgRaw ? parseFloat(currentAvgRaw) : 0;
          let newAvg = latencyMs;
          if (newSuccessCount > 1 && currentAvg > 0) {
            newAvg = ((currentAvg * (newSuccessCount - 1)) + latencyMs) / newSuccessCount;
          }
          await redis.hset(key, 'avg_latency', newAvg.toFixed(2));
        }
      } else {
        await redis.hincrby(key, 'failure', 1);
      }
    } catch (err: any) {
      logger.error(`[TRADE_RECON_ENGINE] Redis error in recordReconTelemetry for ${provider}:`, err.message);
    }
  }
}
