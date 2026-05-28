export interface SmartMoneyTradeUpdate {
  wallet: string;
  mint: string;
  side: 'buy' | 'sell';
  amountSol: number;
  amountToken: number;
  timestamp: Date;
}
