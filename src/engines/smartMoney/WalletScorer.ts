import Trade from '../../models/Trade';
import Token from '../../models/Token';
import SmartWallet from '../../models/SmartWallet';
import { logger } from '../../shared/logger';

export class WalletScorer {
  /**
   * Recalculate historical performance scores for a wallet based on its trades in the last 30 days.
   */
  public static async recalculateScores(wallet: string): Promise<void> {
    try {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      
      // Get all trades for the wallet in the last 30 days
      const trades = await Trade.find({ wallet, timestamp: { $gte: thirtyDaysAgo } }).sort({ timestamp: 1 });
      if (trades.length === 0) return;

      // Group trades by mint
      const tradesByToken: Record<string, typeof trades> = {};
      for (const trade of trades) {
        if (!tradesByToken[trade.mint]) {
          tradesByToken[trade.mint] = [];
        }
        tradesByToken[trade.mint].push(trade);
      }

      let totalTokens = 0;
      let winningTokens = 0;
      let totalBuySol = 0;
      let totalSellSol = 0;
      let totalHoldTimeSeconds = 0;
      let holdTimeCount = 0;
      let entryScoreSum = 0;
      let tokensPumped = 0;
      let tokensRugged = 0;

      for (const [mint, tokenTrades] of Object.entries(tradesByToken)) {
        totalTokens++;
        
        let tokenBuySol = 0;
        let tokenSellSol = 0;
        let firstBuyTime: Date | null = null;
        let lastSellTime: Date | null = null;

        for (const t of tokenTrades) {
          if (t.side === 'buy') {
            tokenBuySol += t.amountSol;
            if (!firstBuyTime) firstBuyTime = t.timestamp;
          } else {
            tokenSellSol += t.amountSol;
            lastSellTime = t.timestamp;
          }
        }

        totalBuySol += tokenBuySol;
        totalSellSol += tokenSellSol;

        if (tokenSellSol > tokenBuySol && tokenBuySol > 0) {
          winningTokens++;
        }

        if (firstBuyTime && lastSellTime) {
          totalHoldTimeSeconds += (lastSellTime.getTime() - firstBuyTime.getTime()) / 1000;
          holdTimeCount++;
        }

        // Check if token went >5x after wallet entry, or if it rugged
        const token = await Token.findOne({ mint });
        if (token) {
          // Estimate entry price from token metrics history or current price
          const entryMcap = token.metrics && token.metrics.length > 0
            ? token.metrics[0].marketcap
            : token.marketcap;

          if (token.marketcap > 5 * entryMcap && entryMcap > 0) {
            tokensPumped++;
          }
          if (token.status === 'rugged') {
            tokensRugged++;
          }

          // Calculate entry score: 100 * (1 - entryMcap / token.marketcap)
          if (token.marketcap > entryMcap && entryMcap > 0) {
            const score = Math.min(100, Math.max(0, 100 * (1 - entryMcap / token.marketcap)));
            entryScoreSum += score;
          } else {
            entryScoreSum += 30; // base score if no growth
          }
        }
      }

      const winrate = totalTokens > 0 ? (winningTokens / totalTokens) * 100 : 0;
      const profitability = totalBuySol > 0 ? ((totalSellSol - totalBuySol) / totalBuySol) * 100 : 0;
      const avgHoldTime = holdTimeCount > 0 ? totalHoldTimeSeconds / holdTimeCount : 0;
      const entryScore = totalTokens > 0 ? entryScoreSum / totalTokens : 50;

      // Rug association score: percentage of traded tokens that ended up rugged
      const rugAssociationScore = totalTokens > 0 ? (tokensRugged / totalTokens) * 100 : 0;

      // Assign tags based on performance, preserving other tags not managed by WalletScorer
      const existingWallet = await SmartWallet.findOne({ wallet }).lean();
      const existingTags = existingWallet?.tags || [];
      
      const managedTags = new Set(['early_buyer', 'smart_money', 'suspicious', 'sniper']);
      const preservedTags = existingTags.filter(t => !managedTags.has(t));

      const newManagedTags: string[] = [];
      if (entryScore > 75) newManagedTags.push('early_buyer');
      if (winrate > 60 && profitability > 100) newManagedTags.push('smart_money');
      if (rugAssociationScore > 60) newManagedTags.push('suspicious');
      if (avgHoldTime < 60) newManagedTags.push('sniper');

      const tags = [...new Set([...preservedTags, ...newManagedTags])];

      // Update the SmartWallet record
      await SmartWallet.findOneAndUpdate(
        { wallet },
        {
          winrate,
          profitability,
          avgHoldTime,
          tokensPumped,
          tokensRugged,
          entryScore,
          rugAssociationScore,
          totalTrades: trades.length,
          lastTradeAt: new Date(),
          tags,
        },
        { upsert: true, new: true }
      );
    } catch (error: any) {
      logger.error(`[WALLET_SCORER] Error recalculating scores for ${wallet}:`, error.message);
    }
  }
}
