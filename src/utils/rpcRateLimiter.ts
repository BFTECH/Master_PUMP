import { config } from '../shared/config';

class TokenBucket {
  private tokens: number;
  private lastRefill: number;
  private maxTokens: number;
  private refillRatePerSec: number;

  constructor() {
    this.maxTokens = config.rpcMaxTokens ?? 5;
    this.refillRatePerSec = config.rpcRefillRate ?? 1.5;
    this.tokens = this.maxTokens;
    this.lastRefill = Date.now();
  }

  private refill() {
    const now = Date.now();
    const elapsedSec = (now - this.lastRefill) / 1000;
    const added = elapsedSec * this.refillRatePerSec;
    this.tokens = Math.min(this.maxTokens, this.tokens + added);
    this.lastRefill = now;
  }

  public async acquire(tokensNeeded = 1): Promise<void> {
    while (true) {
      this.refill();
      if (this.tokens >= tokensNeeded) {
        this.tokens -= tokensNeeded;
        return;
      }
      // Wait roughly the time needed to get enough tokens
      const deficit = tokensNeeded - this.tokens;
      const waitMs = (deficit / this.refillRatePerSec) * 1000;
      await new Promise(r => setTimeout(r, Math.max(waitMs, 50)));
    }
  }
}

export const globalRpcBucket = new TokenBucket();
