export interface MarketConditions {
  solanaTps: number;
  gasPriceAvg: number;
  marketSentiment: 'bullish' | 'bearish' | 'neutral';
  solPriceUsd: number;
}

export interface NarrativeContext {
  dominantSectors: string[];
  trendingTokens: string[];
  narrativeScore: number; // 0-100
}

export class DefiLlamaStub {
  /**
   * Stub method to get market conditions. Returns healthy default values for V1.
   */
  public static async getMarketConditions(): Promise<MarketConditions> {
    return {
      solanaTps: 2500,
      gasPriceAvg: 0.000005,
      marketSentiment: 'neutral',
      solPriceUsd: 150
    };
  }

  /**
   * Stub method to get narrative context. Returns generic sector indicators for V1.
   */
  public static async getNarrativeContext(mint: string): Promise<NarrativeContext> {
    return {
      dominantSectors: ['pump_fun', 'meme'],
      trendingTokens: [],
      narrativeScore: 50 // Middle-ground score for stub
    };
  }
}
