export interface RiskAnalysisResult {
  mint: string;
  rugProbability: number; // 0-100
  breakdown: {
    bundledSupply: number;
    fakeLiquidity: number;
    creatorConcentration: number;
    recycledDeployer: number;
    washTrading: number;
    sniperOnlyActivity: number;
    fakeMomentum: number;
    instantDumps: number;
    suspiciousHolderDist: number;
    sameFundingWallets: number;
    /** Herfindahl-Hirschman Index of buyer volume concentration */
    buyerHHI: number;
    /** Number of sell trades by the creator wallet */
    creatorSells: number;
  };
}
