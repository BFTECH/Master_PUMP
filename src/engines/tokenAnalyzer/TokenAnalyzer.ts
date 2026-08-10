import Token from '../../models/Token';
import { NormalizedNewToken } from '../../ingestion/types';
import { logger } from '../../shared/logger';
import { MetricsCollector } from '../../shared/metrics';
import { QueueManager } from '../../queue/QueueManager';

export class TokenAnalyzer {
  /**
   * Process a newly created token.
   */
  public async handleNewToken(event: NormalizedNewToken): Promise<void> {
    try {
      logger.info(`[TOKEN_ANALYZER] Processing new token: ${event.name} (${event.symbol}) - ${event.mint}`);
      
      // 1. Create or update token in MongoDB
      let token = await Token.findOne({ mint: event.mint });
      if (!token) {
        token = new Token({
          mint: event.mint,
          name: event.name,
          symbol: event.symbol,
          creator: event.creator,
          marketcap: 0,
          liquidity: 0,
          holders: 1, // Creator is the first holder
          alphaScore: 0,
          riskScore: 0,
          buyVelocity: 0,
          momentum: 0,
          status: 'new',
          source: event.source,
          firstSeenAt: event.timestamp || new Date(),
          lastUpdatedAt: new Date(),
        });
        await token.save();
        MetricsCollector.incrementTokensAnalyzed();

        // 2. Publish message to Redis pub/sub to notify Ingestion service to subscribe to trades
        const redisConnection = QueueManager.getRedisConnection();
        await redisConnection.publish(
          'pulse:ingestion:commands',
          JSON.stringify({
            command: 'subscribe_token',
            mint: event.mint,
          })
        );
        
        logger.info(`[TOKEN_ANALYZER] Token ${event.mint} registered and subscription request published.`);
      }
    } catch (error: any) {
      logger.error(`[TOKEN_ANALYZER] Error processing new token ${event.mint}:`, error.message);
      MetricsCollector.incrementError('TOKEN_ANALYZER');
    }
  }
}
