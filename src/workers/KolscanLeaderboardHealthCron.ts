import cron from 'node-cron';
import fs from 'fs';
import path from 'path';
import { Telegram } from 'telegraf';
import { config } from '../shared/config';
import { logger } from '../shared/logger';

const CHECK_CRON = '*/5 * * * *';
const RE_ALERT_MS = 60 * 60 * 1000; // re-alert hourly while bad

// The crawler rewrites the file every 2h; allow 30 min of slack before calling
// it stale, so a single slow or failed cycle does not page anyone.
const REFRESH_MS = 2 * 60 * 60 * 1000;
const STALE_MS = REFRESH_MS + 30 * 60 * 1000;

// Below this many wallets the export is suspiciously small: the leaderboard
// yields ~50, so a handful means a partial parse (site layout change) rather
// than a legitimately short list.
const MIN_REASONABLE_WALLETS = 10;

// Same knob the wallet monitor uses, so both agree on which file is the scope.
const SCOPE_PATH =
  process.env.KOLSCAN_ACTIVE_WALLETS_PATH ||
  // dist/workers/ → up 2 → project root
  path.resolve(__dirname, '../../kolscan_active_wallets.json');

export interface ScopeSnapshot {
  kind: 'ok' | 'missing' | 'unreadable';
  updatedAtMs?: number;
  count?: number;
  mtimeMs?: number;
  error?: string;
}

export interface ScopeVerdict {
  status: 'healthy' | 'warn' | 'unhealthy';
  reason: string;
  ageMin: number | null;
  // The file could not be parsed but was written too recently to be a real
  // outage (a torn read landing mid-write) — healthy, but worth a log line.
  tornRead?: boolean;
}

/**
 * Pure evaluation of a scope snapshot, so the thresholds are unit-testable
 * without cron, Telegram or the filesystem.
 *
 * Note the count check: syncLeaderboardToDb() has NO guard for an empty parse,
 * so a layout change makes it rewrite the file with `count: 0` and a FRESH
 * `updatedAt`. A pure staleness check would call that healthy while the
 * observation scope is empty — the exact silent failure we must catch.
 */
export function evaluateScope(state: ScopeSnapshot, now: number): ScopeVerdict {
  if (state.kind === 'missing') {
    return { status: 'unhealthy', reason: `el archivo de wallets NO EXISTE (${SCOPE_PATH})`, ageMin: null };
  }

  if (state.kind === 'unreadable') {
    // writeFileSync is NOT atomic, so a read landing mid-write sees a torn file.
    // Only treat it as an outage if the file has ALSO stopped being rewritten.
    const sinceWrite = state.mtimeMs ? now - state.mtimeMs : Infinity;
    if (sinceWrite > STALE_MS) {
      return {
        status: 'unhealthy',
        reason: `el archivo no se puede parsear (${state.error}) y no se reescribe desde hace ${Math.round(sinceWrite / 60000)} min`,
        ageMin: null,
      };
    }
    return {
      status: 'healthy',
      reason: 'lectura cortada durante una escritura (writeFileSync no es atómico)',
      ageMin: null,
      tornRead: true,
    };
  }

  const count = state.count ?? 0;
  if (count <= 0) {
    return {
      status: 'unhealthy',
      reason: 'exportó 0 wallets (posible cambio de layout de kolscan.io o bloqueo de cuenta) — el monitor conserva el scope anterior',
      ageMin: null,
    };
  }

  if (!state.updatedAtMs) {
    return { status: 'unhealthy', reason: 'el archivo no tiene un updatedAt válido', ageMin: null };
  }

  const age = now - state.updatedAtMs;
  const ageMin = Math.round(age / 60000);

  if (age > STALE_MS) {
    return {
      status: 'unhealthy',
      reason: `sin exportar wallets desde ${new Date(state.updatedAtMs).toISOString()} (hace ${ageMin} min)`,
      ageMin,
    };
  }

  if (count < MIN_REASONABLE_WALLETS) {
    return { status: 'warn', reason: `solo ${count} wallets exportadas (¿parseo parcial?)`, ageMin };
  }

  return { status: 'healthy', reason: `${count} wallets, hace ${ageMin} min`, ageMin };
}

/**
 * KolscanLeaderboardHealthCron — watches the kolscan-leaderboard crawler
 * (scripts/kolscan-leaderboard.js) and alerts when it stops exporting wallets.
 *
 * The crawler rewrites kolscan_active_wallets.json every 2h. That file IS the
 * observation scope of FomoWalletMonitor, so when it goes stale the monitor
 * keeps watching the last known set while the real top traders rotate away —
 * silently, because a failing cycle only `console.error`s and leaves the file
 * untouched.
 *
 * Runs every 5 minutes inside the `pulse-crons` process, on the same host (the
 * check is a local file read).
 *
 * Runs UNCONDITIONALLY on purpose: the leaderboard app is always started by PM2
 * and gating the check on a signal-provider flag is how the fomo-scraper health
 * check ended up permanently skipped in this deployment.
 */
class KolscanLeaderboardHealthCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;
  private lastState: 'healthy' | 'warn' | 'unhealthy' | 'unknown' = 'unknown';
  private lastReason = '';
  private lastAlertAt = 0;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[KOLSCAN_LB_HEALTH] TELEGRAM_TOKEN is missing. Leaderboard alerts disabled.');
    }
  }

  public start(): void {
    cron.schedule(CHECK_CRON, async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      try {
        await this.check();
      } catch (err: any) {
        logger.error(`[KOLSCAN_LB_HEALTH] check error: ${err.message}`);
      } finally {
        this.isRunning = false;
      }
    });
    logger.info(`[KOLSCAN_LB_HEALTH] initialized (runs every 5 mins, watching ${SCOPE_PATH})`);
  }

  private readScope(): ScopeSnapshot {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(SCOPE_PATH);
    } catch {
      return { kind: 'missing' };
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(SCOPE_PATH, 'utf8'));
      // wallets.length — NOT parsed.count — is the source of truth: it is what
      // the monitor actually consumes.
      const count = Array.isArray(parsed?.wallets) ? parsed.wallets.length : 0;
      const updatedAtMs = parsed?.updatedAt ? Date.parse(parsed.updatedAt) : NaN;
      return {
        kind: 'ok',
        count,
        updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : undefined,
        mtimeMs: stat.mtimeMs,
      };
    } catch (err: any) {
      return { kind: 'unreadable', mtimeMs: stat.mtimeMs, error: err.message };
    }
  }

  private async send(message: string): Promise<void> {
    try {
      const adminId = config.masterAdminId || 1100961095;
      if (!adminId || !this.telegramClient) return;
      await this.telegramClient.sendMessage(adminId, message, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
      logger.warn(`[KOLSCAN_LB_HEALTH] alert sent to ${adminId}: ${message.split('\n')[0].replace(/<[^>]+>/g, '')}`);
    } catch (err: any) {
      logger.error(`[KOLSCAN_LB_HEALTH] send error: ${err.message}`);
    }
  }

  private async check(): Promise<void> {
    const state = this.readScope();
    const now = Date.now();
    const verdict = evaluateScope(state, now);
    const { status, reason, ageMin } = verdict;

    if (verdict.tornRead) {
      logger.warn(`[KOLSCAN_LB_HEALTH] ${reason}`);
    }

    // Log every check so the watchdog's own liveness is verifiable from the logs.
    logger.info(
      `[KOLSCAN_LB_HEALTH] status=${status} count=${state.count ?? '?'} ageMin=${ageMin ?? '?'} reason="${reason}"`
    );

    const changed = status !== this.lastState;
    const reasonChanged = status !== 'healthy' && reason !== this.lastReason;
    const shouldRealert = status !== 'healthy' && now - this.lastAlertAt > RE_ALERT_MS;

    if (status === 'healthy') {
      if (changed && this.lastState !== 'healthy' && this.lastState !== 'unknown') {
        await this.send(
          `✅ <b>kolscan-leaderboard RECUPERADO</b>\n\n` +
            `Wallets exportadas: ${state.count ?? '?'}\n` +
            `Última exportación: ${state.updatedAtMs ? new Date(state.updatedAtMs).toISOString() : '—'}`
        );
        this.lastAlertAt = now;
      }
    } else if (changed || reasonChanged || shouldRealert) {
      const emoji = status === 'warn' ? '⚠️' : '🔴';
      await this.send(
        `${emoji} <b>kolscan-leaderboard DEGRADADO</b>\n\n` +
          `Motivo: ${reason}\n` +
          `Wallets exportadas: ${state.count ?? '?'}\n` +
          `Última exportación: ${state.updatedAtMs ? new Date(state.updatedAtMs).toISOString() : '—'}\n` +
          `Archivo: ${SCOPE_PATH}\n\n` +
          `El monitor seguirá usando el último scope bueno. Revisar \`pm2 logs kolscan-leaderboard\`.`
      );
      this.lastAlertAt = now;
    }

    this.lastState = status;
    this.lastReason = status === 'healthy' ? '' : reason;
  }
}

export const kolscanLeaderboardHealthCron = new KolscanLeaderboardHealthCron();
