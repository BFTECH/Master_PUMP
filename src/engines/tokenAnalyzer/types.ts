export interface TokenMetricsUpdate {
  mint: string;
  ageMs: number;
  marketcap: number;
  liquidity: number;
  holders: number;
  buyVelocity: number;
  momentum: number;
  buyCount60s: number;
  sellCount60s: number;
  volume60s: number;
}
