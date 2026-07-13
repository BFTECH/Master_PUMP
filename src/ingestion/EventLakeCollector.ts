import ImmutableEvent from '../models/ImmutableEvent';
import { logger } from '../shared/logger';

export class EventLakeCollector {
  /**
   * Log an incoming event into the raw, immutable Event Lake.
   */
  public static async collect(
    eventType: 'NEW_TOKEN' | 'TRADE' | 'MIGRATION',
    mint: string,
    data: any
  ): Promise<void> {
    try {
      const event = new ImmutableEvent({
        eventType,
        mint,
        timestamp: data.timestamp || new Date(),
        data
      });
      await event.save();
      logger.debug(`[EVENT_LAKE] Collected ${eventType} event for token ${mint}`);
    } catch (err: any) {
      logger.error(`[EVENT_LAKE] Failed to collect ${eventType} event for ${mint}:`, err.message);
    }
  }
}
