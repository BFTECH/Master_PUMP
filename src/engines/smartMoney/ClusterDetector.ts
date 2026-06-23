import Trade from '../../models/Trade';
import SmartWallet from '../../models/SmartWallet';
import Token from '../../models/Token';
import Alert from '../../models/Alert';
import { logger } from '../../shared/logger';
import { alertsQueue } from '../../queue/queues';
import { RpcProvider } from '../../providers/RpcProvider';
import { PublicKey } from '@solana/web3.js';

export class ClusterDetector {
  /**
   * Detect if 3+ smart wallets bought the same token in < 90 seconds.
   */
  public static async detectCoordinatedBuys(mint: string): Promise<boolean> {
    try {
      const ninetySecondsAgo = new Date(Date.now() - 90 * 1000);
      
      // Get all buy trades for this mint in the last 90 seconds
      const trades = await Trade.find({
        mint,
        side: 'buy',
        timestamp: { $gte: ninetySecondsAgo }
      });

      if (trades.length < 3) return false;

      // Extract unique wallets
      const uniqueWallets = Array.from(new Set(trades.map(t => t.wallet)));
      if (uniqueWallets.length < 3) return false;

      // Check how many of these wallets are "smart money" (entryScore > 70)
      const smartWallets = await SmartWallet.find({
        wallet: { $in: uniqueWallets },
        entryScore: { $gt: 70 }
      });

      if (smartWallets.length >= 3) {
        logger.info(`[CLUSTER_DETECTOR] Coordinated buy detected for token ${mint} by ${smartWallets.length} smart wallets!`);
        
        const token = await Token.findOne({ mint });
        if (token) {
          // Create a proper Alert document so alertWorker can find it by ID
          const alertDoc = new Alert({
            tokenMint: mint,
            alertType: 'smart_money_entry',
            scoreSnapshot: {
              alphaScore: token.alphaScore || 50,
              riskScore: token.riskScore || 20,
              buyVelocity: token.buyVelocity || 0,
              smartMoneyCount: smartWallets.length,
            },
            marketcapAtAlert: token.marketcap || 0,
            telegramSent: false,
            createdAt: new Date(),
          });
          await alertDoc.save();

          // Enqueue with alertId — alertWorker expects { alertId }
          await alertsQueue.add('send-telegram-alert', {
            alertId: alertDoc._id.toString(),
          });
        }
        return true;
      }
      return false;
    } catch (error: any) {
      logger.error(`[CLUSTER_DETECTOR] Error detecting coordinated buys for ${mint}:`, error.message);
      return false;
    }
  }

  /**
   * Detect which wallet funded the target wallet (funding cluster).
   * Queries Solana signatures to identify the genesis transaction sender.
   */
  public static async detectFundingCluster(wallet: string): Promise<string | null> {
    try {
      // Check MongoDB cache first
      const existing = await SmartWallet.findOne({ wallet });
      if (existing && existing.fundingWallet) {
        return existing.fundingWallet;
      }

      const pubkey = new PublicKey(wallet);
      
      // Get the oldest signatures first
      const signatures = await RpcProvider.execute((connection) =>
        connection.getSignaturesForAddress(pubkey, { limit: 20 }),
        'normal'
      );
      if (signatures.length === 0) return null;

      // The creation transaction is usually the oldest one (last signature in the array)
      const oldestSigInfo = signatures[signatures.length - 1];
      const tx = await RpcProvider.execute((connection) =>
        connection.getParsedTransaction(oldestSigInfo.signature, {
          maxSupportedTransactionVersion: 0
        }),
        'normal'
      );

      if (!tx || !tx.meta) return null;

      // Find SOL transfers where the target wallet received SOL
      // We look for parsed SystemProgram transfer instructions
      for (const ix of tx.transaction.message.instructions) {
        if ('program' in ix && ix.program === 'system' && ix.parsed?.type === 'transfer') {
          const info = ix.parsed.info;
          if (info.destination === wallet && info.source !== wallet) {
            const fundingWallet = info.source;
            logger.info(`[CLUSTER_DETECTOR] Detected funding source for ${wallet} -> ${fundingWallet}`);
            
            // Save to DB
            await SmartWallet.findOneAndUpdate(
              { wallet },
              { fundingWallet },
              { upsert: true }
            );
            return fundingWallet;
          }
        }
      }
      return null;
    } catch (error: any) {
      logger.warn(`[CLUSTER_DETECTOR] Could not determine funding wallet for ${wallet} (RPC limit or no tx history): ${error.message}`);
      return null;
    }
  }

  /**
   * Check if a wallet is recycled (new wallet < 7 days old that is active).
   */
  public static async detectRecycling(wallet: string): Promise<boolean> {
    try {
      const pubkey = new PublicKey(wallet);
      const signatures = await RpcProvider.execute((connection) =>
        connection.getSignaturesForAddress(pubkey, { limit: 10 }),
        'normal'
      );
      if (signatures.length === 0) return false;

      // Get block time of the first signature (oldest)
      const oldestSigInfo = signatures[signatures.length - 1];
      const creationTimestamp = oldestSigInfo.blockTime 
        ? oldestSigInfo.blockTime * 1000 
        : Date.now();

      const ageDays = (Date.now() - creationTimestamp) / (1000 * 60 * 60 * 24);
      const isRecycled = ageDays < 7;
      
      if (isRecycled) {
        logger.info(`[CLUSTER_DETECTOR] Wallet ${wallet} is recycled (age: ${ageDays.toFixed(1)} days)`);
      }
      return isRecycled;
    } catch (error: any) {
      return false;
    }
  }
}
