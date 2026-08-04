import { Queue, QueueOptions } from 'bullmq';
import IORedis from 'ioredis';
import { config } from '../shared/config';
import { logger } from '../shared/logger';

export class QueueManager {
  private static redisConnection: IORedis | null = null;
  private static queues: Record<string, Queue> = {};

  public static getRedisConnection(): IORedis {
    if (!this.redisConnection) {
      logger.info(`Connecting to Redis at ${config.redisUrl}`);
      this.redisConnection = new IORedis(config.redisUrl, {
        maxRetriesPerRequest: null, // Critical requirement for BullMQ
      });
      this.redisConnection.on('error', (err: any) => {
        logger.error('Redis Connection Error:', err);
      });
    }
    return this.redisConnection;
  }

  public static getQueue<T = any>(name: string): Queue<T> {
    if (!this.queues[name]) {
      const connection = this.getRedisConnection();
      const queueOptions: QueueOptions = {
        connection: connection as any,
        defaultJobOptions: {
          removeOnComplete: { count: 100, age: 1800 },
          removeOnFail: { count: 100, age: 3600 },
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 1000,
          },
        },
      };
      this.queues[name] = new Queue(name, queueOptions);
      logger.info(`Initialized BullMQ Queue: ${name}`);
    }
    return this.queues[name] as Queue<T>;
  }

  public static async closeAll() {
    for (const name of Object.keys(this.queues)) {
      await this.queues[name].close();
    }
    this.queues = {};
    if (this.redisConnection) {
      await this.redisConnection.quit();
      this.redisConnection = null;
      logger.info('Closed Redis and all BullMQ queue connections.');
    }
  }
}
