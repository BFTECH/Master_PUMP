import { ITrade } from '../../models/Trade';

export class OrderFlowImbalanceAnalyzer {
  /**
   * Calculates time-decayed Order Flow Imbalance (OFI) for a list of trades
   * relative to an evaluation timestamp.
   * 
   * Formula: OFI = sum( side_i * amountSol * e^(-lambda * delta_t) )
   * 
   * @param trades Reconstructed trades list sorted chronologically
   * @param evalTime The timestamp at which we evaluate the feature
   * @param halfLifeSeconds Decay half-life in seconds
   */
  public static calculateDecayedOfi(
    trades: any[],
    evalTime: Date,
    halfLifeSeconds: number
  ): number {
    const evalTimeMs = evalTime.getTime();
    const lambda = Math.LN2 / (halfLifeSeconds * 1000);
    let ofi = 0;

    for (const t of trades) {
      const tradeTimeMs = t.timestamp.getTime();
      const diffMs = evalTimeMs - tradeTimeMs;
      
      // Ignore trades that happened in the future relative to evalTime
      if (diffMs < 0) continue;

      const sideSign = t.side === 'buy' ? 1 : -1;
      const weight = Math.exp(-lambda * diffMs);
      ofi += sideSign * t.amountSol * weight;
    }

    return ofi;
  }
}
