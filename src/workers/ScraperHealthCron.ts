import cron from 'node-cron';
import mongoose from 'mongoose';
import { Telegram } from 'telegraf';
import { getSystemConfig } from '../models/SystemConfig';
import { config } from '../shared/config';
import { logger } from '../shared/logger';

interface ScraperHealthDoc {
  lastPassAt?: number;
  tokenExp?: number; // epoch seconds
  handlesCount?: number;
  totalForwarded?: number;
  found?: number;
  pass?: number;
  updatedAt?: Date;
}

const STALE_PASS_MS = 10 * 60 * 1000; // no pass in 10 min → unhealthy
const REALERT_MS = 60 * 60 * 1000;    // re-alert hourly while unhealthy

/**
 * ScraperHealthCron — watches the fomo-scraper heartbeat (written by the headless
 * scraper via POST /api/fomo/scraper-heartbeat) and sends a Telegram alert when
 * the scraper is down, stuck, or has lost its Privy session.
 *
 * Runs every 5 minutes inside the `pulse-crons` process.
 */
class ScraperHealthCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;
  private lastState: 'healthy' | 'unhealthy' | 'unknown' = 'unknown';
  private lastAlertAt = 0;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[SCRAPER_HEALTH] TELEGRAM_TOKEN is missing. Scraper alerts disabled.');
    }
  }

  public start(): void {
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
      const sysConfig = await getSystemConfig();
      const channelId = sysConfig.alertChannelId || config.pulseAlertChatId;
      if (!channelId || !this.telegramClient) return;
      await this.telegramClient.sendMessage(channelId, message, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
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
    } else if (changed || shouldRealert) {
      await this.send(
        `⚠️ <b>fomo-scraper DEGRADADO</b>\n\n` +
        `Motivo: ${reason}\n` +
        `Última pasada: ${doc?.lastPassAt ? new Date(doc.lastPassAt).toISOString() : '—'}\n` +
        `Handles: ${doc?.handlesCount ?? '?'}\n\n` +
        `Revisar sesión (fomo_scraper_cookies.json / fomo_scraper_localstorage.json) y \`pm2 list\`.`
      );
      this.lastAlertAt = now;
    }

    this.lastState = state;
  }
}

export const scraperHealthCron = new ScraperHealthCron();
