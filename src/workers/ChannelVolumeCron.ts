import cron from 'node-cron';
import { Telegram } from 'telegraf';
import ChannelVolumeDaily from '../models/ChannelVolumeDaily';
import { QueueManager } from '../queue/QueueManager';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { channelCounterKey, CHANNEL_COUNTERS_SINCE_KEY } from '../engines/fomo/FomoAlertService';
import {
  dateKeyUTC,
  lastDateKeys,
  shouldRecordDay,
  summarizeVolume,
  evaluateVolumeHealth,
  evaluateWeekOverWeek,
  VOLUME_WINDOW_DAYS,
} from '../engines/fomo/ChannelVolume';

/**
 * ChannelVolumeCron — persists the channel's real output and guards it.
 * =============================================================================
 * Context: the MOON_TOKEN floor gate halved issued signals (754 -> 378 per 7
 * days). Whether that hurt the channel could not be answered from Mongo, because
 * sends are posted, not stored. FomoAlertService now counts them per day in
 * Redis (45-day TTL). This cron makes that history durable and evaluates it.
 *
 * Baseline recorded at deploy time (2026-09-15, pre-gate, from the class report):
 *   7d issued signals 754 -> 378 (-50%). Eligibility is NOT the same as sends, so
 *   the reported baseline uses the counters from here on; the pre-gate number is
 *   the documented reference point for the eligible volume.
 *
 * ALERT CONDITION: the FREE channel posting nothing for DEAD_CHANNEL_DAYS
 * consecutive recorded days. Week-over-week change is logged once 14 recorded
 * days exist; it never pages, because a quiet week is not by itself a fault.
 */
export class ChannelVolumeCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[CHANNEL_VOLUME] TELEGRAM_TOKEN is missing. Alerts disabled.');
    }
  }

  public start() {
    // 08:50 UTC, before the daily class report, so the volume verdict lands first.
    cron.schedule('50 8 * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      try {
        await this.run();
      } catch (error: any) {
        logger.error(`[CHANNEL_VOLUME] Error: ${error.message}`);
      } finally {
        this.isRunning = false;
      }
    });

    logger.info('[CHANNEL_VOLUME] Cron initialized (runs daily at 08:50 UTC).');
  }

  /**
   * Reads the Redis counters for the whole window and upserts them as durable
   * rows. Yesterday is included because a day is only complete once it ends.
   */
  public async collectDailyVolume(nowMs: number = Date.now()): Promise<number> {
    const redis = QueueManager.getRedisConnection();
    if (!redis) {
      logger.warn('[CHANNEL_VOLUME] Redis unavailable — cannot read counters this run.');
      return 0;
    }

    // Days before counting was live have NO row: absence of a counter is not a
    // measurement of zero. Only from the marker onward is "no sends" real.
    const since = (await redis.get(CHANNEL_COUNTERS_SINCE_KEY)) || '';

    let written = 0;
    for (const dateKey of lastDateKeys(VOLUME_WINDOW_DAYS, nowMs)) {
      try {
        if (!shouldRecordDay(dateKey, since, dateKeyUTC(nowMs))) continue;
        const [free, pro] = await Promise.all([
          redis.get(channelCounterKey('free', new Date(`${dateKey}T12:00:00Z`).getTime())),
          redis.get(channelCounterKey('pro', new Date(`${dateKey}T12:00:00Z`).getTime())),
        ]);
        // Counting was live this day, so an absent counter is a genuine zero.
        await ChannelVolumeDaily.updateOne(
          { dateKey },
          { $set: { free: Number(free) || 0, pro: Number(pro) || 0, updatedAt: new Date() } },
          { upsert: true }
        );
        written++;
      } catch (err: any) {
        logger.debug(`[CHANNEL_VOLUME] counter read failed for ${dateKey}: ${err.message}`);
      }
    }
    return written;
  }

  public async run(nowMs: number = Date.now()): Promise<void> {
    const written = await this.collectDailyVolume(nowMs);
    const rows = await ChannelVolumeDaily.find({}).lean();
    const summary = summarizeVolume(rows as any, nowMs);
    const week = evaluateWeekOverWeek(rows as any, nowMs);
    const health = evaluateVolumeHealth(summary);

    logger.info(
      `[CHANNEL_VOLUME] status=${health.status} ${health.reason} ` +
      `(rows written this run: ${written}` +
      `${week === null ? '' : `, week-over-week free: ${week >= 0 ? '+' : ''}${week.toFixed(1)}%`})`
    );

    if (health.status !== 'unhealthy') return;
    await this.alert(health.reason, summary.free, summary.pro);
  }

  private async alert(reason: string, free: number, pro: number): Promise<void> {
    if (!this.telegramClient) return;
    const chatId = config.masterAdminId;
    const msg =
      `🔴 <b>CANAL FREE EN SILENCIO</b>\n\n` +
      `Motivo: ${reason}\n` +
      `Envíos en la ventana: <b>${free}</b> free · <b>${pro}</b> pro\n\n` +
      `El corte de volumen de MOON_TOKEN (piso de MC) redujo las señales emitidas a la mitad. ` +
      `Si el canal dejó de publicar, hay que revisar el set de clases free (<code>FOMO_FREE_CLASSES</code>) ` +
      `o el piso (<code>FOMO_MOON_MIN_MC</code>).`;
    try {
      await this.telegramClient.sendMessage(chatId, msg, { parse_mode: 'HTML' });
      logger.info(`[CHANNEL_VOLUME] alert sent to ${chatId}`);
    } catch (err: any) {
      logger.error(`[CHANNEL_VOLUME] send error: ${err.message}`);
    }
  }
}

export const channelVolumeCron = new ChannelVolumeCron();
