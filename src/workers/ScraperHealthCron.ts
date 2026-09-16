import cron from 'node-cron';
import mongoose from 'mongoose';
import { Telegram } from 'telegraf';
import { getSystemConfig } from '../models/SystemConfig';
import { config } from '../shared/config';
import { logger } from '../shared/logger';

interface ScraperHealthDoc {
  lastPassAt?: number;
  tokenExp?: number; // epoch seconds
  refreshFailing?: boolean; // set by the scraper when the Privy refresh fails
  refreshFailedAt?: number; // epoch ms of the last failed refresh
  handlesCount?: number;
  totalForwarded?: number;
  found?: number;
  pass?: number;
  // Last 4xx returned by the FOMO API. 403 = the account is RESTRICTED by FOMO
  // (the JWT is still valid, so the session looks fine while ingesting nothing).
  apiFailStatus?: number;
  apiFailCount?: number;
  updatedAt?: Date;
}

const STALE_PASS_MS = 10 * 60 * 1000; // no pass in 10 min → unhealthy
const REALERT_MS = 60 * 60 * 1000;    // re-alert hourly while unhealthy

/**
 * ScraperHealthCron — watches the fomo-scraper heartbeat (written by the headless
 * scraper via POST /api/fomo/scraper-heartbeat) and sends a Telegram alert when
 * the scraper is down, stuck, has lost its Privy session, when the session
 * refresh starts failing, or when FOMO starts rejecting the API (401/403 →
 * restricted account, which otherwise looks like a healthy scraper ingesting
 * nothing).
 *
 * Runs every 5 minutes inside the `pulse-crons` process.
 *
 * It does NOT check which signal provider is active: the scraper's health is
 * independent of that, and gating this watchdog on `signalProvider === 'fomo'`
 * silently disabled it (SIGNAL_PROVIDER defaults to 'kolscan'), so the scraper
 * stayed dead for two days — restricted account, feed down since 2026-09-14 —
 * with no alert. The only supported way to silence it is declaring the scraper
 * parked with FOMO_SCRAPER_EXPECTED=false, which is explicit and logged.
 */
class ScraperHealthCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;
  private lastState: 'healthy' | 'unhealthy' | 'unknown' = 'unknown';
  private lastReason = ''; // alerts again when the failure MODE changes (e.g. session → restricted account)
  private lastAlertAt = 0;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[SCRAPER_HEALTH] TELEGRAM_TOKEN is missing. Scraper alerts disabled.');
    }
  }

  public start(): void {
    // Unconditional: no dependency on the active signal provider (see the class
    // comment). Silence must be a declaration, never a side effect — so the
    // opt-out is an explicit flag and it says so in the log.
    if (!config.scraperExpected) {
      logger.warn(
        '[SCRAPER_HEALTH] FOMO_SCRAPER_EXPECTED=false — el scraper está declarado como apagado a propósito; ' +
          'no se alerta por su ausencia. Quita esa variable para volver a vigilarlo.'
      );
      return;
    }

    cron.schedule('*/5 * * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      try {
        await this.check();
      } catch (err: any) {
        logger.error(`[SCRAPER_HEALTH] check error: ${err.message}`);
      } finally {
        this.isRunning = false;
      }
    });
    logger.info('[SCRAPER_HEALTH] initialized (runs every 5 mins).');
  }

  private async readHealth(): Promise<ScraperHealthDoc | null> {
    try {
      if (!mongoose.connection.db) {
        logger.error('[SCRAPER_HEALTH] no DB connection');
        return null;
      }
      const col = mongoose.connection.db.collection('fomo_scraper_health');
      const doc = await col.findOne({ _id: 'scraper' } as any);
      return (doc as ScraperHealthDoc) || null;
    } catch (err: any) {
      logger.error(`[SCRAPER_HEALTH] read error: ${err.message}`);
      return null;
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
      // Log the title line so a sent alert is verifiable from the logs.
      logger.warn(`[SCRAPER_HEALTH] alert sent to ${adminId}: ${message.split('\n')[0].replace(/<[^>]+>/g, '')}`);
    } catch (err: any) {
      logger.error(`[SCRAPER_HEALTH] send error: ${err.message}`);
    }
  }

  private async check(): Promise<void> {
    const doc = await this.readHealth();
    const now = Date.now();

    let state: 'healthy' | 'unhealthy' | 'unknown' = 'unknown';
    let reason = '';

    if (!doc || !doc.lastPassAt) {
      state = 'unknown';
      reason = 'sin heartbeat (el scraper nunca ha reportado)';
    } else if (doc.apiFailStatus === 401 || doc.apiFailStatus === 403) {
      // The JWT authenticates fine but FOMO denies authorization: the account
      // is restricted. Previously this was swallowed ("0 swaps" passes) and
      // the outage went unnoticed for days.
      state = 'unhealthy';
      reason = doc.apiFailStatus === 403
        ? `la API de FOMO responde 403 Forbidden — la CUENTA ESTÁ RESTRINGIDA (FOMO bloqueó el acceso; usar otra cuenta o contactar soporte)`
        : `la API de FOMO responde 401 Unauthorized — la sesión ya no es válida (re-exportar cookies + localStorage)`;
    } else if (doc.refreshFailing) {
      state = 'unhealthy';
      const failedAt = doc.refreshFailedAt ? new Date(doc.refreshFailedAt).toISOString() : 'recientemente';
      reason = `el refresh de sesión Privy está FALLANDO (último fallo ${failedAt}) — re-exportar cookies + localStorage`;
    } else if (doc.tokenExp && doc.tokenExp * 1000 < now) {
      state = 'unhealthy';
      reason = 'sesión Privy caducada (re-exportar cookies + localStorage)';
    } else if (now - doc.lastPassAt > STALE_PASS_MS) {
      state = 'unhealthy';
      reason = `sin pasada desde ${new Date(doc.lastPassAt).toISOString()}`;
    } else {
      state = 'healthy';
    }

    const changed = state !== this.lastState;
    const reasonChanged = state === 'unhealthy' && reason !== this.lastReason;
    const shouldRealert = state === 'unhealthy' && now - this.lastAlertAt > REALERT_MS;

    if (state === 'healthy') {
      if (changed && this.lastState === 'unhealthy') {
        await this.send(
          `✅ <b>fomo-scraper RECUPERADO</b>\n\n` +
          `Última pasada: ${new Date(doc!.lastPassAt ?? Date.now()).toISOString()}\n` +
          `Handles: ${doc!.handlesCount ?? '?'}\n` +
          `Swaps totales: ${doc!.totalForwarded ?? 0}`
        );
        this.lastAlertAt = now;
      }
    } else if (changed || shouldRealert || reasonChanged) {
      await this.send(
        `⚠️ <b>fomo-scraper DEGRADADO</b>\n\n` +
        `Motivo: ${reason}\n` +
        `Última pasada: ${doc?.lastPassAt ? new Date(doc.lastPassAt).toISOString() : '—'}\n` +
        `Handles: ${doc?.handlesCount ?? '?'}\n\n` +
        `Revisar sesión (fomo_scraper_cookies.json / fomo_scraper_localstorage.json) y \`pm2 list\` (el scraper es manual: no tiene runner programado).` +
        `\nSi va a seguir apagado a propósito: FOMO_SCRAPER_EXPECTED=false.`
      );
      this.lastAlertAt = now;
    }

    this.lastState = state;
    this.lastReason = state === 'unhealthy' ? reason : '';
  }
}

export const scraperHealthCron = new ScraperHealthCron();
