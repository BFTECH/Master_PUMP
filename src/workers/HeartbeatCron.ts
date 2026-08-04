import cron from 'node-cron';
import { Telegram } from 'telegraf';
import Alert from '../models/Alert';
import Token from '../models/Token';
import { getSystemConfig } from '../models/SystemConfig';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { QueueManager } from '../queue/QueueManager';
import { MarketRegimeManager } from '../engines/alpha/MarketRegimeManager';
import { HealthMonitor } from '../shared/HealthMonitor';
import { MetricsCollector } from '../shared/metrics';

// BUG-8 FIX: Clean up timeout when original promise resolves first
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, errorMsg: string): Promise<T> {
  let timeoutId: NodeJS.Timeout;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`Timeout after ${timeoutMs}ms: ${errorMsg}`)), timeoutMs);
  });
  return Promise.race([
    promise.then(
      (val) => { clearTimeout(timeoutId); return val; },
      (err) => { clearTimeout(timeoutId); throw err; }
    ),
    timeoutPromise
  ]);
}

export class HeartbeatCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;
  private readonly TIMEOUT_MS = 5000;
  private readonly WINDOW_MS = 15 * 60 * 1000; // 15 minutes

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[HEARTBEAT_CRON] TELEGRAM_TOKEN is missing. Heartbeat alerts cannot be sent.');
    }
  }

  public start() {
    // Run every 2 minutes
    cron.schedule('*/2 * * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;

      try {
        await this.checkHeartbeat();
      } catch (error: any) {
        logger.error('[HEARTBEAT_CRON] Error checking heartbeat:', error.message);
      } finally {
        this.isRunning = false;
      }
    });

    logger.info('[HEARTBEAT_CRON] Heartbeat Cron initialized (runs every 2 mins).');
  }

  private async checkHeartbeat() {
    const redis = QueueManager.getRedisConnection();
    const lockKey = 'pulse:heartbeat:lock';
    const lockValue = `${process.pid}-${Date.now()}`;

    // 1. Acquire distributed lock (ownership safe, expires in 90 seconds)
    const acquired = await redis.set(lockKey, lockValue, 'EX', 90, 'NX');
    if (acquired !== 'OK') {
      logger.debug('[HEARTBEAT_CRON] Distributed lock not acquired, skipping.');
      return;
    }

    try {
      const now = Date.now();

      // 2. Recover or initialize lastRealAlertTime
      let lastRealAlertStr = await redis.get('pulse:alerts:last_real_alert_time');
      let lastRealAlertTime: number;

      if (!lastRealAlertStr) {
        // Fallback to MongoDB
        try {
          const lastAlertDoc = await withTimeout(
            Alert.findOne({}, {}, { sort: { createdAt: -1 } }),
            this.TIMEOUT_MS,
            'find last alert in MongoDB'
          );
          if (lastAlertDoc) {
            lastRealAlertTime = lastAlertDoc.createdAt.getTime();
            logger.info(`[HEARTBEAT_CRON] Recovered last real alert time from MongoDB: ${new Date(lastRealAlertTime).toISOString()}`);
          } else {
            lastRealAlertTime = now;
            logger.info(`[HEARTBEAT_CRON] No alerts found in MongoDB. Initializing last real alert time to now.`);
          }
        } catch (dbErr: any) {
          lastRealAlertTime = now;
          logger.warn(`[HEARTBEAT_CRON] MongoDB query failed during startup recovery: ${dbErr.message}. Defaulting to now.`);
        }
        await redis.set('pulse:alerts:last_real_alert_time', lastRealAlertTime.toString());
      } else {
        lastRealAlertTime = parseInt(lastRealAlertStr, 10);
      }

      // 3. Recover or initialize lastHeartbeatTime
      let lastHeartbeatStr = await redis.get('pulse:alerts:last_heartbeat_time');
      let lastHeartbeatTime: number;

      if (!lastHeartbeatStr) {
        lastHeartbeatTime = now;
        await redis.set('pulse:alerts:last_heartbeat_time', lastHeartbeatTime.toString());
      } else {
        lastHeartbeatTime = parseInt(lastHeartbeatStr, 10);
      }

      // 4. Evaluate silence duration criteria
      const silenceDuration = now - lastRealAlertTime;
      const timeSinceLastHeartbeat = now - lastHeartbeatTime;

      if (silenceDuration < this.WINDOW_MS) {
        logger.debug(`[HEARTBEAT_CRON] Silence duration is insufficient (${Math.round(silenceDuration / 1000)}s / 900s). Skipping heartbeat.`);
        return;
      }

      if (timeSinceLastHeartbeat < this.WINDOW_MS) {
        logger.debug(`[HEARTBEAT_CRON] Time since last heartbeat is insufficient (${Math.round(timeSinceLastHeartbeat / 1000)}s / 900s). Skipping heartbeat.`);
        return;
      }

      logger.info(`[HEARTBEAT_CRON] Heartbeat trigger conditions met. Fetching metrics...`);

      // 5. Gather metrics using Promise.allSettled and timeouts (best effort)
      const fifteenMinutesAgo = new Date(now - 15 * 60 * 1000);

      const [
        tokensAnalyzedResult,
        alertsGeneratedResult,
        snapshotResult,
        regimeResult,
        rpcHealthResult,
      ] = await Promise.allSettled([
        withTimeout(
          Token.countDocuments({ lastUpdatedAt: { $gte: fifteenMinutesAgo } }),
          this.TIMEOUT_MS,
          'count tokens analyzed'
        ),
        withTimeout(
          Alert.countDocuments({ createdAt: { $gte: fifteenMinutesAgo } }),
          this.TIMEOUT_MS,
          'count alerts generated'
        ),
        withTimeout(
          MetricsCollector.getSnapshot(),
          this.TIMEOUT_MS,
          'get metrics snapshot'
        ),
        withTimeout(
          MarketRegimeManager.getActiveParameters(),
          this.TIMEOUT_MS,
          'get active regime parameters'
        ),
        withTimeout(
          HealthMonitor.loadFromRedis(),
          this.TIMEOUT_MS,
          'load RPC health status'
        )
      ]);

      const tokensAnalyzed15m = tokensAnalyzedResult.status === 'fulfilled' ? tokensAnalyzedResult.value : 'N/D';
      const alertsGenerated15m = alertsGeneratedResult.status === 'fulfilled' ? alertsGeneratedResult.value : 'N/D';
      const snapshot = snapshotResult.status === 'fulfilled' ? snapshotResult.value : null;
      const regimeParams = regimeResult.status === 'fulfilled' ? regimeResult.value : null;

      let queueLag = 'N/D';
      if (snapshot && typeof snapshot.avgPipelineLatencyMs === 'number') {
        queueLag = `${(snapshot.avgPipelineLatencyMs / 1000).toFixed(1)} sec`;
      }

      const regime = regimeParams?.regime || 'CHOP';
      const isDegraded = rpcHealthResult.status === 'fulfilled' ? HealthMonitor.isDegradedMode() : false;
      const rpcStatus = isDegraded ? 'DEGRADED' : 'HEALTHY';

      // 6. Format explanation based on regime
      let explanation = '';
      switch (regime) {
        case 'MANIPULATION_CHOP':
          explanation = 'El mercado está en régimen <b>MANIPULATION_CHOP</b> (Manipulación + Rango Lateral). El bot no debe enviar alertas de baja calidad. Los umbrales están correctamente calibrados para evitar falsos positivos en este régimen.';
          break;
        case 'MANIPULATION':
          explanation = 'El mercado está en régimen <b>MANIPULATION</b> (Manipulación extrema/PvP). Los filtros y controles de seguridad están al máximo nivel para proteger el capital contra falsos breakouts y spikes coordinados.';
          break;
        case 'CHOP':
          explanation = 'El mercado está en régimen <b>CHOP</b> (Mercado lateral sin tendencia clara). Los umbrales de alerta y el decaimiento están ajustados para evitar operar en rangos ruidosos sin volumen orgánico.';
          break;
        case 'BULL':
          explanation = 'El mercado está en régimen <b>BULL</b> (Tendencia alcista saludable). El bot está monitoreando activamente pero no se han detectado tokens que cumplan con la puntuación mínima de Alpha Score requerida.';
          break;
        case 'NORMAL':
        default:
          explanation = 'El mercado está en régimen <b>NORMAL</b>. No se han detectado tokens con el volumen, velocidad y distribución de holders necesarios para calificar como alerta segura.';
          break;
      }

      // 7. Dynamic severity levels based on silence duration
      const silenceMin = Math.floor(silenceDuration / 60000);
      const silenceText = silenceMin >= 60 
        ? `${Math.floor(silenceMin / 60)}h ${silenceMin % 60}m` 
        : `${silenceMin} min`;

      let severityEmoji = '🟢';
      let severityHeader = 'PULSE SYSTEM STATUS';
      let severityNotice = 'System operational.';
      
      if (silenceMin >= 180) { // 3 hours
        severityEmoji = '🔴';
        severityHeader = 'PULSE SYSTEM STATUS: CRITICAL ABSENCE';
        severityNotice = 'Critical absence of signals detected (> 3 hours). Verify RPC providers and ingestion pipeline.';
      } else if (silenceMin >= 60) { // 1 hour
        severityEmoji = '🟡';
        severityHeader = 'PULSE SYSTEM STATUS: INACTIVE';
        severityNotice = 'System inactive (No signals detected for > 1 hour).';
      }

      const message = `
🛡️ <b>SAFE EARLY RADAR STATUS</b>

No se han detectado señales SAFE EARLY recientes.

<i>El francotirador está camuflado entre los arbustos. 🥷 La estrategia Safe Early es de gatillo pesado (~20 señales al día). Solo disparamos si la liquidez es sólida y la tracción es 100% humana; no gastamos balas en basura. ¡Paciencia, el objetivo ya caerá!</i>

⏱ <b>Silence Duration:</b> ${silenceText}
🔌 <b>RPC Status:</b> ${rpcStatus}
🧠 <b>Alpha Engine:</b> ONLINE
      `.trim();

      // 8. Fetch Telegram channel destination from DB/config
      const sysConfig = await getSystemConfig();
      const channelId = sysConfig.alertChannelId || config.pulseAlertChatId;

      if (!channelId || !this.telegramClient) {
        logger.warn('[HEARTBEAT_CRON] Telegram credentials or alert channel ID is missing. Skipping message send.');
        return;
      }

      // 9. Verify lock ownership before sending message (prevent double send if TTL expired or was overridden)
      const currentLock = await redis.get(lockKey);
      if (currentLock !== lockValue) {
        logger.warn('[HEARTBEAT_CRON] Distributed lock ownership lost before message send. Aborting.');
        return;
      }

      logger.info(`[HEARTBEAT_CRON] Sending heartbeat message to channel ${channelId} (Silence: ${silenceText})`);
      
      await this.telegramClient.sendMessage(channelId, message, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true }
      });

      // 10. Persist heartbeat timestamp in Redis on success
      await redis.set('pulse:alerts:last_heartbeat_time', Date.now().toString());
      logger.info('[HEARTBEAT_CRON] Heartbeat sent and persisted successfully.');

    } finally {
      // Clean up distributed lock if we are still the owner
      const finalLock = await redis.get(lockKey);
      if (finalLock === lockValue) {
        await redis.del(lockKey);
      }
    }
  }
}

export const heartbeatCron = new HeartbeatCron();
