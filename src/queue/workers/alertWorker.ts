import { Worker } from 'bullmq';
import { Telegram, Markup } from 'telegraf';
import { QueueManager } from '../QueueManager';
import { QUEUE_NAMES } from '../queues';
import Alert from '../../models/Alert';
import { AlertFormatter } from '../../bot/alerts/alertFormatter';
import { MetricsCollector } from '../../shared/metrics';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { getSystemConfig } from '../../models/SystemConfig';
import { signalSourceGate } from '../../engines/fomo/SignalSourceGate';

let telegramClient: Telegram | null = null;
try {
  if (config.telegramToken) {
    telegramClient = new Telegram(config.telegramToken);
    logger.info('Telegram client initialized for Alert Worker.');
  } else {
    logger.warn('TELEGRAM_TOKEN is missing in config. Alerts will not be sent to Telegram.');
  }
} catch (error: any) {
  logger.error('Failed to initialize Telegram client in Alert Worker:', error.message);
}

export const alertWorker = new Worker(
  QUEUE_NAMES.ALERTS,
  async (job) => {
    logger.debug(`[alertWorker] Processing job ${job.id} - alert: ${job.data.alertId}`);
    const start = Date.now();
    try {
      const alertId = job.data.alertId;
      const alert = await Alert.findById(alertId);
      if (!alert) {
        logger.warn(`[alertWorker] Alert document not found: ${alertId}`);
        return;
      }

      const sysConfig = await getSystemConfig();
      let channelId = sysConfig.alertChannelId || config.pulseAlertChatId;

      // If it is NOT high_conviction, check if we should route it to the secondary radar channel
      if (alert.alertType !== 'high_conviction') {
        if (sysConfig.radarChannelId) {
          channelId = sysConfig.radarChannelId;
        } else {
          logger.debug(`[alertWorker] Alert ${alertId} is '${alert.alertType}' but no radarChannelId is configured. Falling back to alertChannelId.`);
        }
      }

      // Format Bloomberg style HTML message
      const formattedMessage = await AlertFormatter.format(alert, job.data.smartMoneyContext);
      if (!formattedMessage) {
        logger.warn(`[alertWorker] Failed to format message for alert: ${alertId}`);
        return;
      }

      // ─── SIGNAL SOURCE GATE: FOMO ONLY mode check ────────────────
      const wallets: string[] = (job.data.smartMoneyContext?.walletAttribution || []).map((a: any) => a.wallet);
      if (wallets.length > 0) {
        let allowed = false;
        for (const w of wallets) {
          const gateResult = await signalSourceGate.evaluate(w, alert.alertType);
          if (gateResult.allowed) {
            allowed = true;
            break;
          }
        }
        if (!allowed) {
          logger.info(
            `[alertWorker] BLOCKED by signal source gate: ${alert.tokenMint} ` +
            `(alertType=${alert.alertType}, wallets=${wallets.length})`
          );
          return;
        }
      }

      if (!channelId) {
        logger.warn(`[alertWorker] No Telegram channel ID configured for alerts. Skipping send.`);
        MetricsCollector.incrementSignalsNoChannel();
        return;
      }

      if (telegramClient) {
        logger.info(`[alertWorker] Sending Telegram alert for ${alert.tokenMint} to channel ${channelId}`);
        const keyboard = Markup.inlineKeyboard([
          [
            Markup.button.url('👻 COMPRAR', `https://phantom.app/ul/swap?inputMint=So11111111111111111111111111111111111111112&outputMint=${alert.tokenMint}`),
            Markup.button.url('💊 PumpFun', `https://pump.fun/${alert.tokenMint}`)
          ],
          [
            Markup.button.url('📊 DexScreener', `https://dexscreener.com/solana/${alert.tokenMint}`)
          ]
        ]);

        const tgMsg = await telegramClient.sendMessage(channelId, formattedMessage, {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
          reply_markup: keyboard.reply_markup
        });

        // Update alert document
        alert.telegramSent = true;
        alert.telegramMessageId = tgMsg.message_id;
        await alert.save();
        
        MetricsCollector.incrementSignalsSent();

        // Update last real alert timestamp in Redis if sent to primary alert channel
        const primaryChannel = sysConfig.alertChannelId || config.pulseAlertChatId;
        if (channelId === primaryChannel) {
          try {
            const redis = QueueManager.getRedisConnection();
            await redis.set('pulse:alerts:last_real_alert_time', Date.now().toString());
          } catch (redisErr: any) {
            logger.error(`[alertWorker] Failed to update last real alert time in Redis: ${redisErr.message}`);
          }
        }
      } else {
        logger.warn(`[alertWorker] Telegram client unavailable. Alert printed to logs: \n${formattedMessage}`);
        MetricsCollector.incrementSignalsNoChannel();
      }
      MetricsCollector.recordLatency(Date.now() - start);
    } catch (error: any) {
      MetricsCollector.recordLatency(Date.now() - start);
      logger.error(`[alertWorker] Error sending alert in job ${job.id}:`, error.message);
      throw error;
    }
  },
  {
    connection: QueueManager.getRedisConnection() as any,
    concurrency: 2, // Low concurrency is sufficient for alerts and respects Telegram rate limits
  }
);

logger.info('Initialized Telegram Alert Worker.');
export async function closeAlertWorker() {
  await alertWorker.close();
}
