export interface NormalizedNewToken {
  type: 'NEW_TOKEN';
  mint: string;
  name: string;
  symbol: string;
  creator: string;
  timestamp: Date;
  source: 'pumpportal' | 'pumpdev' | 'meteora' | 'raydium' | 'orca';
  canonical: boolean;
  raw: Record<string, any>;
}

export interface NormalizedTrade {
  type: 'TRADE';
  mint: string;
  wallet: string;
  side: 'buy' | 'sell';
  amountSol: number;
  amountToken: number;
  marketCapSol?: number;
  timestamp: Date;
  txSignature?: string;
  source: 'pumpportal' | 'pumpdev' | 'meteora' | 'raydium' | 'orca';
  canonical: boolean;
}

export interface NormalizedMigration {
  type: 'MIGRATION';
  mint: string;
  pool: string;
  timestamp: Date;
  source: 'pumpportal' | 'pumpdev' | 'meteora' | 'raydium' | 'orca';
  canonical: boolean;
}

export type NormalizedEvent = NormalizedNewToken | NormalizedTrade | NormalizedMigration;

export enum PumpDevHealthState {
  ACTIVE = 'ACTIVE',
  OBSERVABILITY_ONLY = 'OBSERVABILITY_ONLY',
  DISCONNECTED = 'DISCONNECTED'
}

