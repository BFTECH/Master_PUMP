import { config } from '../shared/config';
import { QueueManager } from '../queue/QueueManager';
import { logger } from '../shared/logger';

export class TokenBucket {
  private localTokens: number;
  private localLastRefill: number;
  private maxTokens: number;
  private refillRatePerSec: number;
  private redisKey: string;

  constructor(redisKey = 'pulse:rate_limit:rpc_tokens', maxTokens?: number, refillRate?: number) {
    this.maxTokens = maxTokens ?? config.rpcMaxTokens ?? 5;
    this.refillRatePerSec = refillRate ?? config.rpcRefillRate ?? 1.5;
    // BUG-1 FIX: Defensive validation — prevent infinite wait in acquire() if misconfigured
    if (this.maxTokens <= 0 || this.refillRatePerSec <= 0) {
      throw new Error(
        `[TokenBucket] Invalid configuration: maxTokens=${this.maxTokens}, refillRate=${this.refillRatePerSec}. Both must be > 0.`
      );
    }
    this.localTokens = this.maxTokens;
    this.localLastRefill = Date.now();
    this.redisKey = redisKey;
  }

  private localRefill() {
    const now = Date.now();
    const elapsedSec = (now - this.localLastRefill) / 1000;
    const added = elapsedSec * this.refillRatePerSec;
    this.localTokens = Math.min(this.maxTokens, this.localTokens + added);
    this.localLastRefill = now;
  }

  public async acquire(tokensNeeded = 1): Promise<void> {
    if (tokensNeeded > this.maxTokens) {
      logger.warn(`[TokenBucket] tokensNeeded (${tokensNeeded}) > maxTokens (${this.maxTokens}), capping to maxTokens`);
      tokensNeeded = this.maxTokens;
    }
    while (true) {
      try {
        const redis = QueueManager.getRedisConnection();
        if (redis && redis.status === 'ready') {
          const luaScript = `
            local key = KEYS[1]
            local max_tokens = tonumber(ARGV[1])
            local refill_rate = tonumber(ARGV[2])
            local tokens_needed = tonumber(ARGV[3])
            local now = tonumber(ARGV[4])

            local data = redis.call('HMGET', key, 'tokens', 'last_refill')
            local tokens = tonumber(data[1])
            local last_refill = tonumber(data[2])

            if not tokens then
              tokens = max_tokens
              last_refill = now
            else
              local elapsed = (now - last_refill) / 1000
              if elapsed > 0 then
                tokens = math.min(max_tokens, tokens + (elapsed * refill_rate))
                last_refill = now
              end
            end

            if tokens >= tokens_needed then
              tokens = tokens - tokens_needed
              redis.call('HMSET', key, 'tokens', tokens, 'last_refill', last_refill)
              redis.call('EXPIRE', key, 86400)
              return {1, tokens}
            else
              redis.call('HMSET', key, 'tokens', tokens, 'last_refill', last_refill)
              redis.call('EXPIRE', key, 86400)
              return {0, tokens}
            end
          `;

          const result = (await redis.eval(
            luaScript,
            1,
            this.redisKey,
            this.maxTokens.toString(),
            this.refillRatePerSec.toString(),
            tokensNeeded.toString(),
            Date.now().toString()
          )) as [number, number] | null;

          if (Array.isArray(result)) {
            const [success, tokensRemaining] = result;
            if (success === 1) {
              return;
            }
            const deficit = tokensNeeded - (tokensRemaining || 0);
            const waitMs = (deficit / this.refillRatePerSec) * 1000;
            await new Promise(r => setTimeout(r, Math.max(waitMs, 50)));
            continue;
          }
        }
      } catch (err: any) {
        logger.warn(`[rpcRateLimiter] Redis rate limiting failed, falling back to local bucket: ${err.message}`);
      }

      // Local fallback logic
      this.localRefill();
      if (this.localTokens >= tokensNeeded) {
        this.localTokens -= tokensNeeded;
        return;
      }
      const deficit = tokensNeeded - this.localTokens;
      const waitMs = (deficit / this.refillRatePerSec) * 1000;
      await new Promise(r => setTimeout(r, Math.max(waitMs, 50)));
    }
  }
}

export const globalRpcBucket = new TokenBucket();

