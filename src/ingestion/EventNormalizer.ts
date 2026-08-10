import { logger } from '../shared/logger';
import { NormalizedEvent } from './types';

export class EventNormalizer {
  /**
   * Translates a raw message from a given source into a NormalizedEvent.
   * Returns null if the event is malformed or not of interest.
   */
  public static normalize(raw: any, source: 'pumpportal' | 'pumpdev' | 'meteora' | 'raydium' | 'orca'): NormalizedEvent | null {
    if (!raw || typeof raw !== 'object') {
      return null;
    }

    try {
      const txType = raw.txType || raw.type;

      switch (txType) {
        case 'create':
          if (!raw.mint || !raw.name || !raw.symbol || !raw.traderPublicKey) {
            logger.warn(`[NORMALIZER] Dropping malformed 'create' event from ${source}`, raw);
            return null;
          }
          return {
            type: 'NEW_TOKEN',
            mint: String(raw.mint),
            name: String(raw.name),
            symbol: String(raw.symbol),
            creator: String(raw.traderPublicKey),
            timestamp: new Date(),
            source,
            canonical: source === 'pumpportal' || source === 'meteora' || source === 'raydium' || source === 'orca',
            raw: raw
          };

        case 'buy':
        case 'sell':
          if (!raw.mint || !raw.traderPublicKey || raw.solAmount === undefined || raw.tokenAmount === undefined) {
            logger.warn(`[NORMALIZER] Dropping malformed 'trade' event from ${source}`, raw);
            return null;
          }
          return {
            type: 'TRADE',
            mint: String(raw.mint),
            wallet: String(raw.traderPublicKey),
            side: txType === 'buy' ? 'buy' : 'sell',
            amountSol: Number(raw.solAmount),
            amountToken: Number(raw.tokenAmount),
            marketCapSol: raw.marketCapSol ? Number(raw.marketCapSol) : undefined,
            timestamp: new Date(),
            txSignature: raw.signature ? String(raw.signature) : undefined,
            source,
            canonical: source === 'pumpportal' || source === 'meteora' || source === 'raydium' || source === 'orca'
          };

        case 'migrate':
          if (!raw.mint) {
            logger.warn(`[NORMALIZER] Dropping malformed 'migrate' event from ${source}`, raw);
            return null;
          }
          return {
            type: 'MIGRATION',
            mint: String(raw.mint),
            pool: String(raw.pool || 'raydium'),
            timestamp: new Date(),
            source,
            canonical: true
          };

        default:
          // Ignore other payload types (e.g. subscription confirmations)
          return null;
      }
    } catch (error: any) {
      logger.error(`[NORMALIZER] Error during normalization from ${source}:`, error.message);
      return null;
    }
  }
}
