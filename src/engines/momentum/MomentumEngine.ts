import Token from '../../models/Token';
import Trade from '../../models/Trade';
import Alert from '../../models/Alert';
import { logger } from '../../shared/logger';
import { SignalThrottler } from '../alpha/SignalThrottler';
import { alertsQueue } from '../../queue/queues';

export class MomentumEngine {
  public async analyzeMomentum(mint: string): Promise<void> {
    try {
      const token = await Token.findOne({ mint }).lean();
      if (!token) {
        logger.warn(`[MOMENTUM_ENGINE] Token not found: ${mint}`);
        return;
      }

      // We need at least 60 seconds of life
      const ageMs = Date.now() - token.firstSeenAt.getTime();
      if (ageMs < 50000) { // Small buffer in case queue is slightly fast
        logger.debug(`[MOMENTUM_ENGINE] Token ${mint} is too young (${ageMs}ms)`);
        return;
      }

      // Fetch trades in the first 60 seconds
      const first60sTime = token.firstSeenAt.getTime() + 60000;
      
      const trades = await Trade.find({ 
        mint,
        timestamp: { $lte: new Date(first60sTime) } 
      }).sort({ timestamp: 1 }).lean();

      if (trades.length < 10) {
        logger.debug(`[MOMENTUM_ENGINE] Token ${mint} has insufficient trades in first 60s (${trades.length})`);
        return;
      }

      const uniqueWallets = new Set<string>();
      let devSold = false;
      let highestIndividualBuySol = 0;
      const walletBuys = new Map<string, number>();

      for (const t of trades) {
        if (t.side === 'buy') {
          uniqueWallets.add(t.wallet);
          const currentBuySol = (walletBuys.get(t.wallet) || 0) + t.amountSol;
          walletBuys.set(t.wallet, currentBuySol);
          if (currentBuySol > highestIndividualBuySol) {
            highestIndividualBuySol = currentBuySol;
          }
        } else if (t.side === 'sell' && token.creator && t.wallet === token.creator) {
          devSold = true;
          break;
        }
      }

      // Criterion 1: No Dev Sell (Micro-Rug)
      if (devSold) {
        logger.info(`[MOMENTUM_ENGINE] Rejected ${mint}: Creator sold in first 60s`);
        return;
      }

      // Criterion 2: High Unique Wallets
      if (uniqueWallets.size < 40) {
        logger.info(`[MOMENTUM_ENGINE] Rejected ${mint}: Only ${uniqueWallets.size} unique wallets (<40)`);
        return;
      }

      // Criterion 3: Volume Distribution (No single wallet > 1.5 SOL in first 60s)
      if (highestIndividualBuySol > 1.5) {
        logger.info(`[MOMENTUM_ENGINE] Rejected ${mint}: High concentration (a wallet bought ${highestIndividualBuySol.toFixed(2)} SOL)`);
        return;
      }

      // If we reach here, it's an organic momentum signal!
      logger.info(`[MOMENTUM_ENGINE] 🚀 ORGANIC MOMENTUM DETECTED for ${token.symbol || mint} (Wallets: ${uniqueWallets.size})`);

      const canEmit = await SignalThrottler.attemptCommit(mint, 90 + (uniqueWallets.size / 10), token.symbol || 'UKN', 'organic_momentum' as any);
      
      if (canEmit) {
        const payload = {
          tokenMint: mint,
          alertType: 'organic_momentum',
          scoreSnapshot: {
            alphaScore: 90,
            riskScore: 0,
            buyVelocity: uniqueWallets.size,
            momentumScore: highestIndividualBuySol
          },
          createdAt: new Date(),
        };

        const alert = new Alert(payload);
        await alert.save();
        await alertsQueue.add('send-telegram-alert', { alertId: alert._id.toString() });
        logger.info(`[MOMENTUM_ENGINE] Emitted 'organic_momentum' alert for ${mint}`);
      }

    } catch (error: any) {
      logger.error(`[MOMENTUM_ENGINE] Error analyzing ${mint}:`, error.message);
    }
  }
}
