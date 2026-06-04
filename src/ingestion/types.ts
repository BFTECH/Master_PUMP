export interface NormalizedNewToken {
  type: 'NEW_TOKEN';
  mint: string;
  name: string;
  symbol: string;
  creator: string;
  timestamp: Date;
  source: 'pumpportal' | 'pumpdev';
  raw: Record<string, any>;
}

export interface NormalizedTrade {
  type: 'TRADE';
  mint: string;
  wallet: string;
  side: 'buy' | 'sell';
  amountSol: number;
  amountToken: number;
  timestamp: Date;
  txSignature?: string;
  source: 'pumpportal' | 'pumpdev';
}

export interface NormalizedMigration {
  type: 'MIGRATION';
  mint: string;
  pool: string;
  timestamp: Date;
  source: 'pumpportal' | 'pumpdev';
}

export type NormalizedEvent = NormalizedNewToken | NormalizedTrade | NormalizedMigration;

export enum PumpDevHealthState {
  ACTIVE = 'ACTIVE',
  DEGRADED = 'DEGRADED',
  PASSIVE_SYNC = 'PASSIVE_SYNC',
  DISCONNECTED = 'DISCONNECTED'
}

