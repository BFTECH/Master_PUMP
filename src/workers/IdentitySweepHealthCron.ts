import cron from 'node-cron';
import fs from 'fs';
import path from 'path';
import { Telegram } from 'telegraf';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { evaluateIdentitySweep, parseSweepState, IdentitySweepSnapshot } from '../engines/fomo/IdentitySweepHealth';

const CHECK_CRON = '*/30 * * * *';

/**
 * A failure here usually needs a MANUAL fix (re-export the Privy session), so it
 * cannot self-heal between checks. Re-alerting hourly like the 5-minute watchdogs
 * would only train the operator to mute the bot; 6h keeps the failure visible
 * without becoming noise.
 */
const RE_ALERT_MS = 6 * 60 * 60 * 1000;
/** The work-set cap is a standing condition, not an incident: once a day is enough. */
const WARN_RE_ALERT_MS = 24 * 60 * 60 * 1000;

// Same knob the sweep reads, so both agree on which file holds the state.
const STATE_PATH =
  process.env.FOMO_IDENTITY_SWEEP_STATE ||
  // dist/workers/ → up 2 → project root
  path.resolve(__dirname, '../../fomo_identity_sweep_state.json');

/**
 * IdentitySweepHealthCron — watches the daily identity sweep
 * (PM2 app `fomo-identity-sweep`, scripts/fomo-identity-sweep.js) and alerts when
 * it stops running or its last pass failed.
 *
 * WHY PM2 CANNOT BE THE SIGNAL
 * ----------------------------
 * The job runs with `autorestart: false`, so after a pass it sits in `stopped`.
 * A pass that EXITS 1 leaves exactly the same `stopped` status — verified live on
 * 2026-09-15 by injecting a deterministic failure (exit_code=1 → status=stopped).
 * The only trace is a field nobody reads, which is the same silent-failure shape
 * that made the emptied identity index invisible for 79 minutes earlier that day.
 *
 * TWO DIFFERENT FAULTS, TWO DIFFERENT DETECTIONS
 * ---------------------------------------------
 *   - "it ran and failed": read from the state file's own verdict (ok/reason).
 *   - "it never ran": the state file stops advancing, so staleness catches it.
 * The second one is the reason a freshness check is needed at all — a cron that
 * silently stops firing leaves a state file that looks perfectly fine, forever.
 *
 * Runs every 30 minutes inside `pulse-crons` (a local file read; the daily
 * cadence of the job does not justify checking more often).
 */
class IdentitySweepHealthCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;
  private lastState: 'healthy' | 'warn' | 'unhealthy' | 'unknown' = 'unknown';
  private lastReason = '';
  private lastAlertAt = 0;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[IDENTITY_SWEEP_HEALTH] TELEGRAM_TOKEN is missing. Sweep alerts disabled.');
    }
  }

  public start(): void {
    cron.schedule(CHECK_CRON, async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      try {
        await this.check();
      } catch (err: any) {
        logger.error(`[IDENTITY_SWEEP_HEALTH] check error: ${err.message}`);
      } finally {
        this.isRunning = false;
      }
    });

    // Run once at boot so a deployment inherits the check immediately.
    this.checkNow();

    logger.info(
      `[IDENTITY_SWEEP_HEALTH] initialized (runs every 30 mins; stale after ` +
        `${config.fomoIdentitySweepStaleHours}h, watching ${STATE_PATH})`
    );
  }

  /** Exposed so the same code path can be driven once by hand (alert testing). */
  public async checkNow(): Promise<void> {
    try {
      await this.check();
    } catch (err: any) {
      logger.error(`[IDENTITY_SWEEP_HEALTH] initial check error: ${err.message}`);
    }
  }

  private readState(): IdentitySweepSnapshot {
    try {
      fs.statSync(STATE_PATH);
    } catch {
      return { kind: 'missing' };
    }

    try {
      const snapshot = parseSweepState(fs.readFileSync(STATE_PATH, 'utf8'));
      if (!snapshot) return { kind: 'unreadable', parseError: 'JSON inválido o no es un objeto' };
      return snapshot;
    } catch (err: any) {
      return { kind: 'unreadable', parseError: err.message };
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
      logger.warn(`[IDENTITY_SWEEP_HEALTH] alert sent to ${adminId}: ${message.split('\n')[0].replace(/<[^>]+>/g, '')}`);
    } catch (err: any) {
      logger.error(`[IDENTITY_SWEEP_HEALTH] send error: ${err.message}`);
    }
  }

  private async check(): Promise<void> {
    const state = this.readState();
    const now = Date.now();
    const verdict = evaluateIdentitySweep(state, now, config.fomoIdentitySweepStaleHours * 60 * 60 * 1000);
    const { status, reason, ageMin } = verdict;

    // Log every check so the watchdog's own liveness is verifiable from the logs.
    logger.info(
      `[IDENTITY_SWEEP_HEALTH] status=${status} ageMin=${ageMin ?? '?'} ` +
        `ok=${state.ok === undefined ? '?' : state.ok} reason="${reason}"`
    );

    const changed = status !== this.lastState;
    const reasonChanged = status !== 'healthy' && reason !== this.lastReason;
    const reAlertMs = status === 'warn' ? WARN_RE_ALERT_MS : RE_ALERT_MS;
    const shouldRealert = status !== 'healthy' && now - this.lastAlertAt > reAlertMs;

    if (status === 'healthy') {
      if (changed && (this.lastState === 'unhealthy' || this.lastState === 'warn')) {
        await this.send(`✅ <b>Barrido de identidades RECUPERADO</b>\n\n${reason}`);
        this.lastAlertAt = now;
      }
    } else if (changed || reasonChanged || shouldRealert) {
      const header =
        status === 'warn' ? '⚠️ <b>Barrido de identidades DEGRADADO</b>' : '🔴 <b>BARRIDO DE IDENTIDADES CAÍDO</b>';
      const advice =
        status === 'warn'
          ? `El barrido sigue corriendo, pero los handles nuevos ya no caben en el work set del scraper. ` +
            `Sube <code>FOMO_SCRAPER_HANDLES_MAX</code> o poda <code>fomo_scraper_handles.txt</code>.`
          : `Si el barrido no corre, el índice de identidades deja de refrescarse y la compuerta de ` +
            `autoridad de MOON_TOKEN se degrada en silencio. Revisar <code>pm2 logs fomo-identity-sweep --err</code> ` +
            `y el campo exit_code de <code>pm2 jlist</code>.`;
      await this.send(
        `${header}\n\n` +
          `Motivo: ${reason}\n` +
          `Estado: ${STATE_PATH}\n` +
          `Umbral de frescura: ${config.fomoIdentitySweepStaleHours}h (FOMO_IDENTITY_SWEEP_STALE_HOURS)\n\n` +
          advice
      );
      this.lastAlertAt = now;
    }

    this.lastState = status;
    this.lastReason = status === 'healthy' ? '' : reason;
  }
}

export const identitySweepHealthCron = new IdentitySweepHealthCron();
