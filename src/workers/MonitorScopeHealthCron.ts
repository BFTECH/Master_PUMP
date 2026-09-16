import cron from 'node-cron';
import { Telegram } from 'telegraf';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { readScopeReport, MonitorScopeSnapshot } from '../engines/fomo/MonitorScopeState';

const CHECK_CRON = '*/5 * * * *';
const RE_ALERT_MS = 60 * 60 * 1000; // re-alert hourly while bad

/**
 * The monitor re-resolves its scope every 60s (FomoWalletMonitor.refreshInterval).
 * Ten minutes of silence means it stopped resolving — a wedged poll loop, a dead
 * process, or a Redis write that stopped landing. Generous enough that a slow
 * cycle never pages anyone.
 */
export const SCOPE_STALE_MS = 10 * 60 * 1000;

/**
 * A deploy legitimately publishes a small or empty scope while the wallet index
 * warms up. Paging on that would train the operator to ignore the watchdog — the
 * exact failure documented on the fomo-scraper health check.
 */
export const STARTUP_GRACE_MS = 3 * 60 * 1000;

export interface MonitorScopeVerdict {
  status: 'healthy' | 'unhealthy' | 'unknown';
  reason: string;
  ageMin: number | null;
  scoped: number | null;
  total: number | null;
}

/**
 * Pure evaluation of a scope snapshot, so the thresholds are unit-testable
 * without cron, Telegram or Redis.
 *
 * `unknown` is deliberate and load-bearing: "the monitor has not published yet"
 * is NOT "the monitor is watching zero wallets". Conflating the two is how a
 * missing measurement becomes a fake outage — and, in the other direction, how a
 * real outage hides behind a missing value.
 *
 * Note the shape of the incident this guards: `total` (identities in the index)
 * and `scoped` (wallets actually polled) can disagree wildly. Reporting both in
 * the reason is what points the operator straight at the cause — "index has 727
 * identities but only 3 intersect the Kolscan scope" is a diagnosis, while
 * "scope is low" is a symptom.
 */
export function evaluateMonitorScope(
  state: MonitorScopeSnapshot,
  now: number,
  minScope: number,
  staleMs: number = SCOPE_STALE_MS,
  graceMs: number = STARTUP_GRACE_MS
): MonitorScopeVerdict {
  if (state.kind === 'missing') {
    return {
      status: 'unknown',
      reason: 'el monitor todavía no publicó su scope (arrancando, o Redis sin la clave)',
      ageMin: null,
      scoped: null,
      total: null,
    };
  }

  if (state.kind === 'unreadable') {
    return {
      status: 'unhealthy',
      reason: `el informe del monitor no se puede leer (${state.error})`,
      ageMin: null,
      scoped: null,
      total: null,
    };
  }

  const { scoped, total, startedAtMs, atMs } = state.report;
  const ageMs = now - atMs;
  const ageMin = Math.round(ageMs / 60000);

  // Staleness is checked BEFORE the count: an old report describes a past state,
  // so its numbers must not be presented as current.
  if (ageMs > staleMs) {
    return {
      status: 'unhealthy',
      reason:
        `el monitor no resuelve su scope desde hace ${ageMin} min ` +
        `(último informe ${new Date(atMs).toISOString()}) — el proceso puede estar colgado o caído`,
      ageMin,
      scoped,
      total,
    };
  }

  if (scoped < minScope && now - startedAtMs < graceMs) {
    return {
      status: 'unknown',
      reason: `scope aún calentando tras el arranque (${scoped} wallets, hace ${Math.round((now - startedAtMs) / 1000)}s)`,
      ageMin,
      scoped,
      total,
    };
  }

  if (scoped === 0) {
    return {
      status: 'unhealthy',
      reason:
        `el monitor está vigilando 0 wallets. El índice FOMO tiene ${total} identidades activas, ` +
        `así que la intersección con el scope de Kolscan quedó vacía — el canal dejará de emitir señales ` +
        `en silencio aunque el crawler de Kolscan siga exportando con normalidad`,
      ageMin,
      scoped,
      total,
    };
  }

  if (scoped < minScope) {
    return {
      status: 'unhealthy',
      reason:
        `solo ${scoped} wallets vigiladas, por debajo del mínimo ${minScope} ` +
        `(índice FOMO: ${total} identidades activas)`,
      ageMin,
      scoped,
      total,
    };
  }

  return {
    status: 'healthy',
    reason: `${scoped}/${total} wallets vigiladas, hace ${ageMin} min`,
    ageMin,
    scoped,
    total,
  };
}

/**
 * MonitorScopeHealthCron — watches how many wallets FomoWalletMonitor is ACTUALLY
 * polling, and alerts when that number collapses.
 *
 * Complements KolscanLeaderboardHealthCron: that one verifies the scope FILE is
 * being exported, this one verifies the monitor can USE it. On 2026-09-15 the
 * file was perfect and the leaderboard watchdog was green while the monitor
 * watched zero wallets — the identity index it intersects against had been
 * emptied, and the channel went mute without a single error. Neither existing
 * check could see it, because both the file and the crawler were healthy.
 *
 * Runs every 5 minutes inside `pulse-crons`, reading the monitor's published
 * scope from Redis (see MonitorScopeState).
 */
class MonitorScopeHealthCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;
  private lastState: 'healthy' | 'unhealthy' | 'unknown' = 'unknown';
  private lastReason = '';
  private lastAlertAt = 0;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[MONITOR_SCOPE_HEALTH] TELEGRAM_TOKEN is missing. Scope alerts disabled.');
    }
  }

  public start(): void {
    cron.schedule(CHECK_CRON, async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      try {
        await this.check();
      } catch (err: any) {
        logger.error(`[MONITOR_SCOPE_HEALTH] check error: ${err.message}`);
      } finally {
        this.isRunning = false;
      }
    });

    // Run once at boot so a deployment inherits the check immediately.
    this.check().catch((err) => logger.error(`[MONITOR_SCOPE_HEALTH] initial check error: ${err.message}`));

    logger.info(
      `[MONITOR_SCOPE_HEALTH] initialized (runs every 5 mins; minimum scope = ${config.fomoMonitorMinScope} wallets).`
    );
  }

  private async send(message: string): Promise<void> {
    try {
      const adminId = config.masterAdminId || 1100961095;
      if (!adminId || !this.telegramClient) return;
      await this.telegramClient.sendMessage(adminId, message, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
      logger.warn(`[MONITOR_SCOPE_HEALTH] alert sent to ${adminId}: ${message.split('\n')[0].replace(/<[^>]+>/g, '')}`);
    } catch (err: any) {
      logger.error(`[MONITOR_SCOPE_HEALTH] send error: ${err.message}`);
    }
  }

  private async check(): Promise<void> {
    const state = await readScopeReport();
    const now = Date.now();
    const verdict = evaluateMonitorScope(state, now, config.fomoMonitorMinScope);
    const { status, reason, ageMin, scoped, total } = verdict;

    // Log every check so the watchdog's own liveness is verifiable from the logs.
    logger.info(
      `[MONITOR_SCOPE_HEALTH] status=${status} scoped=${scoped ?? '?'} total=${total ?? '?'} ` +
      `ageMin=${ageMin ?? '?'} reason="${reason}"`
    );

    const changed = status !== this.lastState;
    const reasonChanged = status !== 'healthy' && reason !== this.lastReason;
    const shouldRealert = status !== 'healthy' && now - this.lastAlertAt > RE_ALERT_MS;

    if (status === 'healthy') {
      if (changed && this.lastState === 'unhealthy') {
        await this.send(
          `✅ <b>Scope del monitor RECUPERADO</b>\n\n` +
            `Wallets vigiladas: ${scoped}/${total}\n` +
            `Mínimo configurado: ${config.fomoMonitorMinScope}`
        );
        this.lastAlertAt = now;
      }
    } else if (status === 'unhealthy' && (changed || reasonChanged || shouldRealert)) {
      await this.send(
        `🔴 <b>MONITOR SIN SCOPE</b>\n\n` +
          `Motivo: ${reason}\n` +
          `Wallets vigiladas: ${scoped ?? '?'} de ${total ?? '?'} identidades activas\n` +
          `Mínimo configurado: ${config.fomoMonitorMinScope} (FOMO_MONITOR_MIN_SCOPE)\n\n` +
          `Sin wallets vigiladas <b>no se emiten señales</b>, aunque el crawler de Kolscan siga ` +
          `exportando el archivo con normalidad. Revisar el índice de identidades FOMO y el scope.`
      );
      this.lastAlertAt = now;
    }

    this.lastState = status;
    this.lastReason = status === 'healthy' ? '' : reason;
  }
}

export const monitorScopeHealthCron = new MonitorScopeHealthCron();
