import { logger } from '../../shared/logger';
import FomoFirstBuy from '../../models/FomoFirstBuy';

/**
 * FomoFirstBuyFilter — implements FIRST_BUY_PER_TRADER_PER_TOKEN.
 * =============================================================================
 * Rule: for each (canonicalHandle, tokenMint) pair, only the FIRST observed BUY
 * is a signal event. Later BUYs of the same token by the same trader are
 * ignored by the convergence pipeline.
 *
 * Layer order (see ConvergenceDetector.registerFomoBuy):
 *
 *     FIRST BUY FILTER   ← this file
 *         ↓
 *     Convergence
 *         ↓
 *     existing unique-buyer dedup (by wallet, inside the window)
 *
 * The two layers answer different questions:
 *   - first-buy filter: "has this trader already opened an entry on this token?"
 *   - unique-buyer dedup: "is this buyer already registered in this window?"
 *
 * Persistence / restart semantics:
 *   - The in-memory `sessionKeys` set is only a fast-path cache.
 *   - The DB unique index on `FomoFirstBuy.key` is the authority. After a PM2
 *     restart the cache is empty, but a repeat BUY hits E11000 on insert and is
 *     correctly reported as a repeat — traders are NOT re-considered first
 *     buyers. No startup rebuild required.
 *   - ONLY E11000 is interpreted as "repeat". Any other MongoDB error is
 *     rethrown (and logged) so a real failure is never silently swallowed.
 *
 * Idempotency:
 *   - Re-observing the same eventId never yields a second FIRST: the key is
 *     already taken, so the duplicate collapses to IGNORE_REPEAT (or DUPLICATE
 *     when the exact eventId is re-seen within the same session).
 *
 * "first" here means FIRST OBSERVED in the feed, not the trader's actual first
 * on-chain buy (the feed is the only source of truth; it may miss earlier buys).
 */

export type FirstBuyReason = 'FIRST' | 'IGNORE_REPEAT' | 'DUPLICATE';

export interface FirstBuyDecision {
  isFirst: boolean;
  reason: FirstBuyReason;
  key: string;
}

export interface FirstBuyRecordInput {
  key: string;
  handle: string;
  tokenMint: string;
  firstObservedBuyAt: Date;
  eventId?: string;
}

/** Minimal persistence seam — injectable for tests (no infra beyond MongoDB). */
export interface FirstBuyStore {
  /** Returns true if this record became the first buy; false if the key already existed. */
  insert(rec: FirstBuyRecordInput): Promise<boolean>;
}

class MongoFirstBuyStore implements FirstBuyStore {
  async insert(rec: FirstBuyRecordInput): Promise<boolean> {
    try {
      await FomoFirstBuy.create({
        key: rec.key,
        handle: rec.handle,
        tokenMint: rec.tokenMint,
        firstObservedBuyAt: rec.firstObservedBuyAt,
        eventId: rec.eventId,
      });
      return true;
    } catch (err: any) {
      // E11000 = duplicate key → a first buy for this (handle, token) already
      // exists. ONLY this code means "repeat". Any other error is a real
      // failure and must NOT be silently converted to a false repeat.
      if (err && err.code === 11000) return false;
      logger.error(
        `[FOMO_FIRST_BUY] store.insert failed for key=${rec.key}: ${err?.message || err}`
      );
      throw err;
    }
  }
}

export interface FirstBuyStats {
  total: number;
  first: number;
  repeat: number;
  repeatRatio: number; // repeat / total (0..1)
}

export class FomoFirstBuyFilter {
  private static readonly MAX_CACHE_SIZE = 50_000;
  private sessionKeys = new Set<string>();
  private sessionEventIds = new Set<string>();
  private store: FirstBuyStore;

  private total = 0;
  private first = 0;
  private repeat = 0;
  private statsTimer: NodeJS.Timeout | null = null;

  constructor(store?: FirstBuyStore) {
    this.store = store || new MongoFirstBuyStore();
  }

  private addKeyToCache(key: string): void {
    if (this.sessionKeys.size >= FomoFirstBuyFilter.MAX_CACHE_SIZE) {
      const first = this.sessionKeys.values().next().value;
      if (first !== undefined) this.sessionKeys.delete(first);
    }
    this.sessionKeys.add(key);
  }

  private addEventIdToCache(eventId: string): void {
    if (this.sessionEventIds.size >= FomoFirstBuyFilter.MAX_CACHE_SIZE) {
      const first = this.sessionEventIds.values().next().value;
      if (first !== undefined) this.sessionEventIds.delete(first);
    }
    this.sessionEventIds.add(eventId);
  }

  /**
   * Canonical handle normalization shared by the whole pipeline: lowercase and
   * strip any leading '@' (matches FomoIdentity.handle storage convention).
   */
  public static canonicalHandle(raw: string): string {
    return String(raw || '').toLowerCase().replace(/^@/, '').trim();
  }

  /**
   * Registers/checks the FIRST BUY for (handle, tokenMint). Returns FIRST for
   * the first observed buy and IGNORE_REPEAT (or DUPLICATE for a re-seen
   * eventId) for everything after. Never returns FIRST twice for the same key.
   */
  public async checkAndRecord(
    handle: string,
    tokenMint: string,
    eventId?: string
  ): Promise<FirstBuyDecision> {
    // Canonicalize defensively so any caller (feed raw handle, gate handle,
    // test input) collapses to the same trader identity.
    const canonical = FomoFirstBuyFilter.canonicalHandle(handle);
    const key = `${canonical}:${tokenMint}`;

    this.total++;

    if (this.sessionKeys.has(key)) {
      const duplicate = !!eventId && this.sessionEventIds.has(eventId);
      const decision: FirstBuyDecision = {
        isFirst: false,
        reason: duplicate ? 'DUPLICATE' : 'IGNORE_REPEAT',
        key,
      };
      this.repeat++;
      this.log(decision, canonical, tokenMint, eventId);
      return decision;
    }

    const inserted = await this.store.insert({
      key,
      handle: canonical,
      tokenMint,
      firstObservedBuyAt: new Date(),
      eventId,
    });

    if (inserted) {
      this.addKeyToCache(key);
      if (eventId) this.addEventIdToCache(eventId);
      this.first++;
      const decision: FirstBuyDecision = { isFirst: true, reason: 'FIRST', key };
      this.log(decision, canonical, tokenMint, eventId);
      return decision;
    }

    // Key already exists in DB (seen before this session, or a concurrent
    // insert won the race). It is a repeat regardless.
    this.addKeyToCache(key);
    if (eventId) this.addEventIdToCache(eventId);
    this.repeat++;
    const decision: FirstBuyDecision = { isFirst: false, reason: 'IGNORE_REPEAT', key };
    this.log(decision, canonical, tokenMint, eventId);
    return decision;
  }

  /** Current session counters + repeat ratio (§19 metrics). */
  public getStats(): FirstBuyStats {
    return {
      total: this.total,
      first: this.first,
      repeat: this.repeat,
      repeatRatio: this.total > 0 ? this.repeat / this.total : 0,
    };
  }

  /** Starts a low-frequency stats summary log (every 5 min). */
  public start(): void {
    if (this.statsTimer) return;
    this.statsTimer = setInterval(() => {
      const s = this.getStats();
      if (s.total === 0) return;
      logger.info(
        `[FOMO_FIRST_BUY] stats total=${s.total} first=${s.first} repeat=${s.repeat} repeatRatio=${(s.repeatRatio * 100).toFixed(1)}%`
      );
    }, 5 * 60 * 1000);
  }

  public stop(): void {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  private log(decision: FirstBuyDecision, handle: string, tokenMint: string, eventId?: string): void {
    const tokenLabel = tokenMint.slice(0, 8);
    const id = eventId ? ` eventId=${eventId}` : '';
    if (decision.isFirst) {
      logger.info(`[FOMO_FIRST_BUY] FIRST @${handle} → ${tokenLabel}${id}`);
    } else if (decision.reason === 'DUPLICATE') {
      logger.info(`[FOMO_FIRST_BUY] DUPLICATE @${handle} → ${tokenLabel}${id}`);
    } else {
      logger.info(`[FOMO_FIRST_BUY] IGNORE_REPEAT @${handle} → ${tokenLabel}${id}`);
    }
  }
}

export const fomoFirstBuyFilter = new FomoFirstBuyFilter();
