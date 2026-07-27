import Token from '../../models/Token';
import Trade from '../../models/Trade';
import SmartWallet from '../../models/SmartWallet';
import { logger } from '../../shared/logger';

export class RugDetectors {
  /**
   * Helper to calculate current token balances of all traders based on trades.
   * Total supply is assumed to be 1,000,000,000 (1 billion).
   */
  private static async getTraderBalances(mint: string): Promise<Record<string, number>> {
    const trades = await Trade.find({ mint }).select({ wallet: 1, side: 1, amountToken: 1 }).sort({ timestamp: 1 }).lean();
    const balances: Record<string, number> = {};

    for (const trade of trades) {
      const wallet = trade.wallet;
      if (!balances[wallet]) balances[wallet] = 0;
      
      if (trade.side === 'buy') {
        balances[wallet] += trade.amountToken;
      } else {
        balances[wallet] -= trade.amountToken;
      }
    }

    // Filter out negligible balances
    for (const [wallet, bal] of Object.entries(balances)) {
      if (bal <= 0.01) {
        delete balances[wallet];
      }
    }

    return balances;
  }

  /**
   * Detector 1: Bundled Supply
   * Weight: 0.20
   * Risk if top 3 wallets hold >80% of supply.
   */
  public static async bundledSupply(mint: string): Promise<number> {
    try {
      const trades = await Trade.find({ mint, side: 'buy' }).select({ timestamp: 1, amountToken: 1 }).sort({ timestamp: 1 }).lean();
      if (trades.length === 0) return 0;

      const genesisTime = trades[0].timestamp.getTime();
      let bundledAmount = 0;

      for (const t of trades) {
        if (t.timestamp.getTime() <= genesisTime + 3000) {
          bundledAmount += t.amountToken;
        } else {
          break; // Ya que están ordenados, podemos detenernos
        }
      }

      const totalSupply = 1000000000;
      const ratio = bundledAmount / totalSupply;

      // Scale to 1.0 if ratio >= 0.15 (15% del supply comprado en los primeros 3 segundos)
      return Math.min(1.0, ratio / 0.15);
    } catch (error) {
      return 0;
    }
  }

  /**
   * Detector 2: Fake Liquidity
   * Weight: 0.15
   * High risk if large buy and immediate sell by the same wallet (churning liquidity).
   */
  public static async fakeLiquidity(mint: string): Promise<number> {
    try {
      const trades = await Trade.find({ mint }).select({ wallet: 1, side: 1, amountSol: 1, timestamp: 1 }).sort({ timestamp: 1 }).lean();
      if (trades.length < 2) return 0;

      let score = 0;
      // Look for rapid add/remove of large positions by same wallet
      const walletLastBuy: Record<string, { amount: number; time: number }> = {};

      for (const trade of trades) {
        const wallet = trade.wallet;
        if (trade.side === 'buy') {
          walletLastBuy[wallet] = { amount: trade.amountSol, time: trade.timestamp.getTime() };
        } else if (trade.side === 'sell' && walletLastBuy[wallet]) {
          const buyInfo = walletLastBuy[wallet];
          const timeDiff = trade.timestamp.getTime() - buyInfo.time;
          
          // If sold > 80% within 60 seconds
          if (timeDiff < 60000 && trade.amountSol > buyInfo.amount * 0.8) {
            score += 0.25;
          }
        }
      }

      return Math.min(1.0, score);
    } catch (error) {
      return 0;
    }
  }

  /**
   * Detector 3: Creator Concentration
   * Weight: 0.15
   * Creator owns >10% of supply.
   */
  public static async creatorConcentration(mint: string, creator: string): Promise<number> {
    try {
      if (!creator) return 0;
      const balances = await this.getTraderBalances(mint);
      const creatorBalance = balances[creator] || 0;
      const totalSupply = 1000000000;
      const ratio = creatorBalance / totalSupply;

      // Scale to 1.0 if ratio >= 0.05 (5%)
      return Math.min(1.0, ratio / 0.05);
    } catch (error) {
      return 0;
    }
  }

  /**
   * Detector 4: Recycled Deployer
   * Weight: 0.15
   * Creator has deployed tokens previously marked as rugged.
   */
  public static async recycledDeployer(creator: string): Promise<number> {
    try {
      if (!creator) return 0;
      const previousTokens = await Token.find({ creator });
      const ruggedCount = previousTokens.filter(t => t.status === 'rugged').length;

      if (ruggedCount > 0) {
        return 1.0;
      }
      return 0;
    } catch (error) {
      return 0;
    }
  }

  /**
   * Detector 5: Wash Trading
   * Weight: 0.10
   * Same wallets buying and selling in a loop.
   */
  public static async washTrading(mint: string): Promise<number> {
    try {
      const trades = await Trade.find({ mint }).select({ wallet: 1 }).lean();
      if (trades.length < 5) return 0;

      const walletTradeCounts: Record<string, number> = {};
      for (const trade of trades) {
        walletTradeCounts[trade.wallet] = (walletTradeCounts[trade.wallet] || 0) + 1;
      }

      // Count wallets with 4+ trades (high frequency buy/sell loops)
      const washWallets = Object.values(walletTradeCounts).filter(count => count >= 4).length;
      
      // Scale: 5+ wash wallets -> 1.0
      return Math.min(1.0, washWallets / 5);
    } catch (error) {
      return 0;
    }
  }

  /**
   * Detector 6: Sniper-Only Activity
   * Weight: 0.08
   * >80% buys are by extremely new/active wallets or snipers.
   */
  public static async sniperOnlyActivity(mint: string): Promise<number> {
    try {
      const trades = await Trade.find({ mint, side: 'buy' }).select({ wallet: 1 }).lean();
      if (trades.length === 0) return 0;

      // Batch query instead of N+1 individual queries
      const uniqueWallets = [...new Set(trades.map(t => t.wallet))];
      const smartWallets = await SmartWallet.find({ wallet: { $in: uniqueWallets } });
      const sniperWallets = new Set(
        smartWallets.filter(sw => sw.tags.includes('sniper')).map(sw => sw.wallet)
      );

      let sniperBuys = 0;
      for (const trade of trades) {
        if (sniperWallets.has(trade.wallet)) {
          sniperBuys++;
        }
      }

      const ratio = sniperBuys / trades.length;
      return Math.min(1.0, ratio / 0.8);
    } catch (error) {
      return 0;
    }
  }

  /**
   * Detector 7: Fake Momentum
   * Weight: 0.07
   * High buy velocity but very few unique wallets.
   */
  public static async fakeMomentum(mint: string): Promise<number> {
    try {
      const trades = await Trade.find({ mint, side: 'buy' }).select({ wallet: 1 }).sort({ timestamp: -1 }).limit(30).lean();
      if (trades.length < 5) return 0;

      const uniqueWallets = new Set(trades.map(t => t.wallet));
      const diversityRatio = uniqueWallets.size / trades.length;

      // If diversityRatio is very low (< 0.20), it means 1 or 2 wallets are doing all the trading
      if (diversityRatio < 0.20) {
        return 1.0;
      }
      if (diversityRatio < 0.40) {
        return 0.5;
      }
      return 0;
    } catch (error) {
      return 0;
    }
  }

  /**
   * Detector 8: Instant Dumps
   * Weight: 0.05
   * Single sell of >5% supply (50,000,000 tokens) or rapid dump.
   */
  public static async instantDumps(mint: string, creator?: string): Promise<number> {
    try {
      // 1. Venta temprana por parte del creador (Micro-Rug)
      if (creator) {
        const creatorSell = await Trade.findOne({
          mint,
          wallet: creator,
          side: 'sell'
        });
        if (creatorSell) {
          return 1.0;
        }
      }

      // 2. Dump masivo (>5% del supply) por cualquier otra billetera
      const largeSell = await Trade.findOne({
        mint,
        side: 'sell',
        amountToken: { $gte: 50000000 } // 5% of supply
      });

      return largeSell ? 1.0 : 0;
    } catch (error) {
      return 0;
    }
  }

  /**
   * Detector 9: Suspicious Holder Distribution
   * Weight: 0.03
   * Top 5 holders own >60% of supply.
   */
  public static async suspiciousHolderDist(mint: string): Promise<number> {
    try {
      const balances = await this.getTraderBalances(mint);
      const sortedBalances = Object.values(balances).sort((a, b) => b - a);
      if (sortedBalances.length === 0) return 0;

      const top5Sum = sortedBalances.slice(0, 5).reduce((sum, val) => sum + val, 0);
      const totalSupply = 1000000000;
      const ratio = top5Sum / totalSupply;

      return Math.min(1.0, ratio / 0.60);
    } catch (error) {
      return 0;
    }
  }

  /**
   * Detector 10: Same Funding Wallets
   * Weight: 0.02
   * Multiple buyer wallets funded from the same source wallet.
   */
  public static async sameFundingWallets(mint: string): Promise<number> {
    try {
      const trades = await Trade.find({ mint, side: 'buy' }).select({ wallet: 1 }).limit(20).lean();
      if (trades.length === 0) return 0;

      // Batch query instead of N+1 individual queries
      const uniqueWallets = [...new Set(trades.map(t => t.wallet))];
      const smartWallets = await SmartWallet.find({ wallet: { $in: uniqueWallets } });

      const fundingSources = new Map<string, number>();
      for (const sw of smartWallets) {
        if (sw.fundingWallet) {
          const source = sw.fundingWallet;
          fundingSources.set(source, (fundingSources.get(source) || 0) + 1);
        }
      }

      for (const count of fundingSources.values()) {
        if (count >= 2) {
          return 1.0; // High risk: 2+ buyers share the same source wallet
        }
      }
      return 0;
    } catch (error) {
      return 0;
    }
  }
}
