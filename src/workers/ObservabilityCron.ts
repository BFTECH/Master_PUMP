import cron from 'node-cron';
import Token from '../models/Token';
import Trade from '../models/Trade';
import Alert from '../models/Alert';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { MarketRegimeManager } from '../engines/alpha/MarketRegimeManager';
import { Telegraf } from 'telegraf';

const HC_THRESHOLD_BY_REGIME: Record<string, number> = {
  BULL:              0.60,
  NORMAL:            0.65,
  CHOP:              0.70,
  MANIPULATION:      0.80,
  MANIPULATION_CHOP: 0.75,
};

const EA_THRESHOLD_BY_REGIME: Record<string, number> = {
  BULL:              0.50,
  NORMAL:            0.55,
  CHOP:              0.60,
  MANIPULATION:      0.70,
  MANIPULATION_CHOP: 0.65,
};

export class ObservabilityCron {
  private isRunning = false;

  public start() {
    // Run every hour at minute 0: '0 * * * *'
    cron.schedule('0 * * * *', async () => {
      await this.runReport();
    });

    logger.info('[OBSERVABILITY_CRON] Observability Dashboard Cron initialized (runs hourly).');
    
    // Proactively run once on start after a short delay (10s) to populate the initial dashboard and confirm it works
    setTimeout(() => {
      this.runReport().catch(err => 
        logger.error('[OBSERVABILITY_CRON] Error running initial startup report:', err.message)
      );
    }, 10000);
  }

  public async runReport() {
    if (this.isRunning) return;
    this.isRunning = true;
    logger.info('[OBSERVABILITY_CRON] Starting hourly observability report generation...');

    try {
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);

      // 1. Fetch tokens processed in the last 1 hour
      const tokens = await Token.find({
        lastUpdatedAt: { $gte: oneHourAgo },
        layer1MomentumScore: { $exists: true }
      }).lean();

      // 2. Fetch alerts in the last 1 hour
      const alerts = await Alert.find({
        createdAt: { $gte: oneHourAgo }
      }).lean();

      // 3. Fetch trade counts in the last 1 hour
      const mints = tokens.map(t => t.mint);
      const tradeCounts = await Trade.aggregate([
        { $match: { mint: { $in: mints }, timestamp: { $gte: oneHourAgo } } },
        { $group: { _id: '$mint', count: { $sum: 1 } } }
      ]);
      const tradeCountMap = new Map(tradeCounts.map(tc => [tc._id, tc.count]));

      // 4. Calculate percentiles helper
      const getPercentiles = (arr: number[]) => {
        if (arr.length === 0) return { p50: 0, p90: 0, p95: 0, p99: 0, max: 0 };
        const sorted = [...arr].sort((a, b) => a - b);
        return {
          p50: sorted[Math.floor(sorted.length * 0.5)],
          p90: sorted[Math.floor(sorted.length * 0.90)],
          p95: sorted[Math.floor(sorted.length * 0.95)],
          p99: sorted[Math.floor(sorted.length * 0.99)],
          max: sorted[sorted.length - 1]
        };
      };

      // 5. Gather metrics arrays
      const momentumScores = tokens.map(t => t.layer1MomentumScore ?? 0);
      const reconstructedTrades = tokens.map(t => tradeCountMap.get(t.mint) || 0);

      const momStats = getPercentiles(momentumScores);
      const tradeStats = getPercentiles(reconstructedTrades);

      const countAbove35 = momentumScores.filter(s => s >= 0.35).length;
      const countAbove45 = momentumScores.filter(s => s >= 0.45).length;

      // 6. Calculate rejects
      const regimeParams = await MarketRegimeManager.getActiveParameters();
      const regime = regimeParams.regime;
      const eaThreshold = EA_THRESHOLD_BY_REGIME[regime] ?? 0.55;
      const hcThreshold = HC_THRESHOLD_BY_REGIME[regime] ?? 0.65;

      const eaMomentumRejects = tokens.filter(t => 
        (t.layer3FinalScore || 0) >= eaThreshold && 
        (t.layer2RiskScore || 0) <= 0.45 && 
        (t.layer1MomentumScore || 0) < 0.35
      ).length;

      const hcMomentumRejects = tokens.filter(t => 
        (t.layer3FinalScore || 0) >= hcThreshold && 
        (t.layer2RiskScore || 0) <= 0.35 && 
        (t.layer1MomentumScore || 0) < 0.45
      ).length;

      const eaAlertsCount = alerts.filter(a => a.alertType === 'early_alpha').length;
      const hcAlertsCount = alerts.filter(a => a.alertType === 'high_conviction').length;

      // 7. Format Telegram Message
      const message = 
        `📊 *SOLSWAP OBSERVALIDAD EN CALIENTE (Última Hora)*\n` +
        `-----------------------------------------\n` +
        `🤖 *Momentum (Layer 1)*\n` +
        `  • P50:  \`${momStats.p50.toFixed(4)}\`\n` +
        `  • P90:  \`${momStats.p90.toFixed(4)}\`\n` +
        `  • P95:  \`${momStats.p95.toFixed(4)}\`\n` +
        `  • P99:  \`${momStats.p99.toFixed(4)}\`\n` +
        `  • Max:  \`${momStats.max.toFixed(4)}\`\n\n` +
        `⚡ *Filtros de Momentum*\n` +
        `  • Tokens >= 0.35:  \`${countAbove35}\`\n` +
        `  • Tokens >= 0.45:  \`${countAbove45}\`\n\n` +
        `🔌 *Trades Reconstruidos*\n` +
        `  • P50:  \`${tradeStats.p50} trades\`\n` +
        `  • P90:  \`${tradeStats.p90} trades\`\n` +
        `  • P95:  \`${tradeStats.p95} trades\`\n` +
        `  • Max:  \`${tradeStats.max} trades\`\n\n` +
        `🔔 *Alertas Emitidas*\n` +
        `  • Early Alpha:      \`${eaAlertsCount}\`\n` +
        `  • High Conviction:  \`${hcAlertsCount}\`\n\n` +
        `❌ *Rechazos por Momentum*\n` +
        `  • Early Alpha (<0.35):      \`${eaMomentumRejects}\`\n` +
        `  • High Conviction (<0.45):  \`${hcMomentumRejects}\`\n` +
        `-----------------------------------------\n` +
        `⚙️ *Régimen Activo:* \`${regime}\` (Mult: \`${regimeParams.regimeMultiplier.toFixed(2)}\`)`;

      // 8. Send to Telegram log group
      const logGroupId = config.pulseAlertChatId;
      if (config.telegramToken && logGroupId) {
        const bot = new Telegraf(config.telegramToken);
        await bot.telegram.sendMessage(logGroupId, message, { parse_mode: 'Markdown' });
        logger.info('[OBSERVABILITY_CRON] Hourly report successfully sent to Telegram.');
      } else {
        logger.warn('[OBSERVABILITY_CRON] Telegram token or log group ID missing. Printing to console:');
        console.log(message);
      }
    } catch (err: any) {
      logger.error('[OBSERVABILITY_CRON] Error during report generation:', err.message);
    } finally {
      this.isRunning = false;
      logger.info('[OBSERVABILITY_CRON] Hourly report cycle finished.');
    }
  }
}

export const observabilityCron = new ObservabilityCron();
