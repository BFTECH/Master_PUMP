import { QueueManager } from '../../queue/QueueManager';
import { logger } from '../../shared/logger';

/**
 * Bridge between FomoWalletMonitor and MonitorScopeHealthCron.
 *
 * The monitor runs inside `pulse-fomo`; the watchdog cron runs inside
 * `pulse-crons`. They are different processes, so the monitor's in-memory
 * `activeWallets.size` cannot be read directly — Redis is the channel, the same
 * one the monitor already uses for watermarks and the noisy-wallet backoff.
 *
 * WHY THIS WATCHDOG EXISTS (2026-09-15 incident):
 *   The monitor can only watch wallets that exist BOTH in the FOMO identity index
 *   AND in the Kolscan scope file. Emptying the identity index therefore did not
 *   degrade the system, it turned it OFF — silently, with the same symptom as a
 *   dead crawler: no signals. Meanwhile `kolscan_active_wallets.json` was intact
 *   and its own watchdog was green, because the file was fine. Nothing watched
 *   the one number that matters: how many wallets the monitor is actually
 *   polling.
 */
export const MONITOR_SCOPE_KEY = 'pulse:fomo:scope';

export interface MonitorScopeReport {
  /** Wallets actually monitored (identity index ∩ Kolscan scope, plus pinned). */
  scoped: number;
  /** Active identities in the index (the denominator). */
  total: number;
  /** Top Traders pinned into the scope on top of the intersection. */
  pinned: number;
  /** Monitor boot time, so the watchdog can allow a startup warm-up. */
  startedAtMs: number;
  /** When the monitor resolved this scope. */
  atMs: number;
}

export type MonitorScopeSnapshot =
  | { kind: 'ok'; report: MonitorScopeReport }
  | { kind: 'missing' }
  | { kind: 'unreadable'; error: string };

export function encodeScopeReport(report: MonitorScopeReport): string {
  return JSON.stringify(report);
}

/**
 * Parses a stored report, returning null when it is not usable.
 *
 * A malformed payload must never be read as "scope 0": that would fire a false
 * outage alarm. It is reported as unreadable instead.
 */
export function parseScopeReport(raw: unknown): MonitorScopeReport | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;

    const asCount = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;

    const scoped = asCount((parsed as any).scoped);
    const total = asCount((parsed as any).total);
    const atMs = typeof (parsed as any).atMs === 'number' && Number.isFinite((parsed as any).atMs)
      ? (parsed as any).atMs
      : null;

    // scoped/total/atMs are required; pinned and startedAtMs degrade gracefully.
    if (scoped === null || total === null || atMs === null) return null;

    const pinned = asCount((parsed as any).pinned) ?? 0;
    const startedAtMsRaw = (parsed as any).startedAtMs;
    const startedAtMs =
      typeof startedAtMsRaw === 'number' && Number.isFinite(startedAtMsRaw) ? startedAtMsRaw : atMs;

    return { scoped, total, pinned, startedAtMs, atMs };
  } catch {
    return null;
  }
}

/**
 * Publishes the monitor's current scope.
 *
 * Deliberately has NO TTL. A persistent last-known value is what makes staleness
 * a usable liveness signal: if the monitor dies, the key stays and its `atMs`
 * ages out. With a TTL, a dead monitor would instead leave NO key, which is
 * indistinguishable from "never published yet" — the exact confusion that let a
 * zero-volume channel look like a quiet one elsewhere in this codebase.
 *
 * Best-effort: a Redis hiccup must never affect the monitor.
 */
export async function writeScopeReport(report: MonitorScopeReport): Promise<void> {
  try {
    const redis = QueueManager.getRedisConnection();
    if (!redis) return;
    await redis.set(MONITOR_SCOPE_KEY, encodeScopeReport(report));
  } catch (err: any) {
    logger.debug(`[MONITOR_SCOPE] Could not publish scope report: ${err.message}`);
  }
}

export async function readScopeReport(): Promise<MonitorScopeSnapshot> {
  let raw: string | null;
  try {
    const redis = QueueManager.getRedisConnection();
    if (!redis) return { kind: 'missing' };
    raw = await redis.get(MONITOR_SCOPE_KEY);
  } catch (err: any) {
    return { kind: 'unreadable', error: err.message };
  }

  if (!raw) return { kind: 'missing' };

  const report = parseScopeReport(raw);
  if (!report) return { kind: 'unreadable', error: 'el informe del monitor no se pudo parsear' };

  return { kind: 'ok', report };
}
