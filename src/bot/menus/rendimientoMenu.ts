import Alert from '../../models/Alert';
import { Markup } from 'telegraf';
import { MetricsCollector } from '../../shared/metrics';
import { HealthMonitor } from '../../shared/HealthMonitor';
import { getSystemConfig } from '../../models/SystemConfig';
import Token from '../../models/Token';

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, errorMsg: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`Timeout after ${timeoutMs}ms: ${errorMsg}`)), timeoutMs)
    )
  ]);
}

interface ROIStats {
  count: number;
  avg: number | null;
  median: number | null;
  p90: number | null;
  p95: number | null;
  max: number | null;
  survivalRate: number | null;
  winRate: number | null;
  winRate20: number | null;
  maxDrawdown: number | null;
  doubleRate: number | null;
  tenXRate: number | null;
  twentyFiveXRate: number | null;
}

/**
 * Calculates detailed statistics for a set of alert ROIs.
 */
function calculateStats(
  alerts: any[],
  roiKey: 'roi1h' | 'roi6h' | 'roi24h',
  typeFilter?: string
): ROIStats {
  const filtered = typeFilter
    ? alerts.filter(a => a.alertType === typeFilter)
    : alerts;

  const values = filtered
    .map(a => a.roiSnapshots?.[roiKey])
    .filter((v): v is number => v !== undefined && v !== null);

  if (values.length === 0) {
    return {
      count: 0,
      avg: null,
      median: null,
      p90: null,
      p95: null,
      max: null,
      survivalRate: null,
      winRate: null,
      winRate20: null,
      maxDrawdown: null,
      doubleRate: null,
      tenXRate: null,
      twentyFiveXRate: null,
    };
  }

  const sorted = [...values].sort((a, b) => a - b);
  const len = sorted.length;

  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const avg = sum / len;

  // Median
  let median: number;
  const mid = Math.floor(len / 2);
  if (len % 2 === 0) {
    median = (sorted[mid - 1] + sorted[mid]) / 2;
  } else {
    median = sorted[mid];
  }

  // P90, P95, Max — percentiles only meaningful with n >= 20
  const p90 = len >= 20 ? sorted[Math.min(len - 1, Math.max(0, Math.ceil(0.90 * len) - 1))] : null;
  const p95 = len >= 20 ? sorted[Math.min(len - 1, Math.max(0, Math.ceil(0.95 * len) - 1))] : null;
  const max = sorted[len - 1];

  // Survival Rate: ROI > -90% (token did not lose more than 90% of value)
  const survivors = sorted.filter(v => v > -90).length;
  const survivalRate = (survivors / len) * 100;

  // Actionable rates for memecoin analysis
  const winRate = (sorted.filter(v => v > 0).length / len) * 100;
  const winRate20 = (sorted.filter(v => v >= 20).length / len) * 100;
  const maxDrawdown = sorted[0];
  const doubleRate = (sorted.filter(v => v > 100).length / len) * 100;
  const tenXRate = (sorted.filter(v => v > 900).length / len) * 100;
  const twentyFiveXRate = (sorted.filter(v => v > 2400).length / len) * 100;

  return {
    count: len,
    avg,
    median,
    p90,
    p95,
    max,
    survivalRate,
    winRate,
    winRate20,
    maxDrawdown,
    doubleRate,
    tenXRate,
    twentyFiveXRate,
  };
}

function fmtRoi(val: number | null): string {
  if (val === null) return 'N/D';
  const sign = val >= 0 ? '+' : '';
  return `${sign}${val.toFixed(1)}%`;
}

function fmtPercent(val: number | null): string {
  if (val === null) return 'N/D';
  return `${val.toFixed(1)}%`;
}

function roiEmoji(val: number | null): string {
  if (val === null) return '⏳';
  if (val >= 50) return '🚀';
  if (val >= 20) return '📈';
  if (val >= 0) return '🟢';
  return '🔴';
}

/**
 * Builds the Performance Dashboard by aggregating Alert documents from MongoDB.
 * All ROI data is already populated by RoiTrackerCron (every 15 min).
 */
export async function renderRendimientoMenu(perf?: { mongoQueryTime?: number; formattingTime?: number }) {
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);

  const startQueries = Date.now();
  // ── 1. Load alerts sent today ───────────────────────────────────
  const alertsToday = await Alert.find({
    telegramSent: true,
    createdAt: { $gte: oneDayAgo }
  }).select('alertType').lean();

  const radarHoy = alertsToday.filter(a => a.alertType === 'radar').length;
  const earlyHoy = alertsToday.filter(a => a.alertType === 'early_alpha').length;
  const convictionHoy = alertsToday.filter(a => a.alertType === 'high_conviction').length;
  const totalHoy = alertsToday.length;

  // ── 2. Load alerts from last 5 days ──────────────────────────────────────
  const rawAlerts = await Alert.find({
    createdAt: { $gte: fiveDaysAgo }
  }).select('alertType roiSnapshots scoreSnapshot marketcapAtAlert').lean();

  const raw1h = rawAlerts.filter(a => a.roiSnapshots?.roi1h !== undefined && a.roiSnapshots?.roi1h !== null);
  const raw6h = rawAlerts.filter(a => a.roiSnapshots?.roi6h !== undefined && a.roiSnapshots?.roi6h !== null);
  const raw24h = rawAlerts.filter(a => a.roiSnapshots?.roi24h !== undefined && a.roiSnapshots?.roi24h !== null);

  // ── 8. Pending ROI snapshots (data debt) ─────────────────────────────────
  const pendingHoy = await Alert.countDocuments({
    telegramSent: true,
    createdAt: { $lte: new Date(Date.now() - 60 * 60 * 1000) }, // older than 1h
    'roiSnapshots.roi1h': { $exists: false },
  });
  if (perf) perf.mongoQueryTime = Date.now() - startQueries;

  const startFormatting = Date.now();
  const preprocessAlerts = (alerts: any[]) => {
    return alerts
      .filter(a => a.marketcapAtAlert === undefined || a.marketcapAtAlert === null || a.marketcapAtAlert >= 500)
      .map(a => {
        const roiSnapshots = { ...a.roiSnapshots };
        if (roiSnapshots.roi1h !== undefined && roiSnapshots.roi1h !== null) {
          roiSnapshots.roi1h = Math.min(10000, roiSnapshots.roi1h);
        }
        if (roiSnapshots.roi6h !== undefined && roiSnapshots.roi6h !== null) {
          roiSnapshots.roi6h = Math.min(10000, roiSnapshots.roi6h);
        }
        if (roiSnapshots.roi24h !== undefined && roiSnapshots.roi24h !== null) {
          roiSnapshots.roi24h = Math.min(10000, roiSnapshots.roi24h);
        }
        return {
          ...a,
          roiSnapshots
        };
      });
  };

  const alertsWith1h = preprocessAlerts(raw1h);
  const alertsWith6h = preprocessAlerts(raw6h);
  const alertsWith24h = preprocessAlerts(raw24h);

  // ── 3. Calculate Global Statistics ───────────────────────────────────────
  const stats1h = calculateStats(alertsWith1h, 'roi1h');
  const stats6h = calculateStats(alertsWith6h, 'roi6h');
  const stats24h = calculateStats(alertsWith24h, 'roi24h');

  // ── 4. Calculate Segmented Statistics (Radar) ──────────────────────────
  const rad1h = calculateStats(alertsWith1h, 'roi1h', 'radar');
  const rad6h = calculateStats(alertsWith6h, 'roi6h', 'radar');
  const rad24h = calculateStats(alertsWith24h, 'roi24h', 'radar');

  // ── 5. Calculate Segmented Statistics (Early Signal / early_alpha) ──────
  const ear1h = calculateStats(alertsWith1h, 'roi1h', 'early_alpha');
  const ear6h = calculateStats(alertsWith6h, 'roi6h', 'early_alpha');
  const ear24h = calculateStats(alertsWith24h, 'roi24h', 'early_alpha');

  // ── 6. Calculate Segmented Statistics (High Conviction) ─────────────────
  const hc1h = calculateStats(alertsWith1h, 'roi1h', 'high_conviction');
  const hc6h = calculateStats(alertsWith6h, 'roi6h', 'high_conviction');
  const hc24h = calculateStats(alertsWith24h, 'roi24h', 'high_conviction');

  // ── 7. Best signal in last 7 days (by 24h ROI) ───────────────────────────
  let bestSignalLine = '  Aún sin datos suficientes (&lt; 24h)';
  if (alertsWith24h.length > 0) {
    const sorted = [...alertsWith24h].sort(
      (a, b) => (b.roiSnapshots?.roi24h ?? -Infinity) - (a.roiSnapshots?.roi24h ?? -Infinity)
    );
    const best = sorted[0];
    const bestRoi = best.roiSnapshots?.roi24h;
    if (bestRoi !== undefined) {
      bestSignalLine = `  Score ${best.scoreSnapshot.alphaScore} → ${fmtRoi(bestRoi)} en 24h`;
    }
  }

  // ── 10. Load pipeline and queue statistics (best effort with timeouts) ───
  let queueLag = 'N/D';
  let p50 = 'N/D';
  let p90 = 'N/D';
  let p95 = 'N/D';
  let maxAlpha = 'N/D';
  let discovered = 'N/D';
  let evaluated = 'N/D';
  let sig24h = 'N/D';
  let scoreGte40 = 'N/D';
  let earlyAlphaGenerated = 'N/D';
  let hcActiveCount = 'N/D';
  let rpcStatus = 'HEALTHY';
  let qWaiting = '0';
  let qActive = '0';
  let qFailed = '0';

  const timeoutMs = 4000;
  
  try {
    const sysConfig = await getSystemConfig();
    const thresholdVal = sysConfig.minAlphaScoreForAlert || 40;

    const [
      snapshotResult,
      distResult,
      rpcHealthResult,
      queueStatsResult
    ] = await Promise.allSettled([
      withTimeout(MetricsCollector.getSnapshot(), timeoutMs, 'get snapshot'),
      withTimeout(MetricsCollector.getAlphaDistributionSnapshot(24, thresholdVal), timeoutMs, 'get distribution'),
      withTimeout(HealthMonitor.loadFromRedis(), timeoutMs, 'load RPC health'),
      withTimeout((async () => {
        const {
          newTokensQueue,
          tokenTradesQueue,
          accountTradesQueue,
          riskAnalysisQueue,
          alphaScoringQueue,
          alertsQueue
        } = await import('../../queue/queues');
        const waiting = await Promise.all([
          newTokensQueue.getWaitingCount(),
          tokenTradesQueue.getWaitingCount(),
          accountTradesQueue.getWaitingCount(),
          riskAnalysisQueue.getWaitingCount(),
          alphaScoringQueue.getWaitingCount(),
          alertsQueue.getWaitingCount()
        ]);
        const active = await Promise.all([
          newTokensQueue.getActiveCount(),
          tokenTradesQueue.getActiveCount(),
          accountTradesQueue.getActiveCount(),
          riskAnalysisQueue.getActiveCount(),
          alphaScoringQueue.getActiveCount(),
          alertsQueue.getActiveCount()
        ]);
        const failed = await Promise.all([
          newTokensQueue.getFailedCount(),
          tokenTradesQueue.getFailedCount(),
          accountTradesQueue.getFailedCount(),
          riskAnalysisQueue.getFailedCount(),
          alphaScoringQueue.getFailedCount(),
          alertsQueue.getFailedCount()
        ]);
        return {
          waiting: waiting.reduce((a, b) => a + b, 0),
          active: active.reduce((a, b) => a + b, 0),
          failed: failed.reduce((a, b) => a + b, 0)
        };
      })(), timeoutMs, 'get queue counts')
    ]);

    const snapshot = snapshotResult.status === 'fulfilled' ? snapshotResult.value : null;
    const dist = distResult.status === 'fulfilled' ? distResult.value : null;
    const qStats = queueStatsResult.status === 'fulfilled' ? queueStatsResult.value : null;

    if (snapshot) {
      if (typeof snapshot.avgPipelineLatencyMs === 'number') {
        queueLag = `${(snapshot.avgPipelineLatencyMs / 1000).toFixed(1)} sec`;
      }
      discovered = snapshot.tokensAnalyzed?.toLocaleString() || 'N/D';
      evaluated = snapshot.funnel?.alphaEvaluated?.toLocaleString() || 'N/D';
      scoreGte40 = snapshot.funnel?.alphaAboveThreshold?.toLocaleString() || 'N/D';
      earlyAlphaGenerated = snapshot.funnel?.signalsGenerated?.toLocaleString() || 'N/D';
      hcActiveCount = snapshot.funnel?.highConvictionCandidatesCount?.toLocaleString() || 'N/D';
    }

    if (dist) {
      p50 = dist.median?.toString() || 'N/D';
      p90 = dist.p90?.toString() || 'N/D';
      p95 = dist.p95?.toString() || 'N/D';
      maxAlpha = dist.max?.toString() || 'N/D';
      sig24h = dist.significantCount?.toLocaleString() || 'N/D';
    }

    if (rpcHealthResult.status === 'fulfilled') {
      rpcStatus = HealthMonitor.isDegradedMode() ? 'DEGRADED' : 'HEALTHY';
    }

    if (qStats) {
      qWaiting = qStats.waiting.toString();
      qActive = qStats.active.toString();
      qFailed = qStats.failed.toString();
    }

  } catch (err: any) {
    // Non-fatal
  }

  // ── 9. Build telegram message ─────────────────────────────────────────────
  const lines = [
    '📊 <b>DASHBOARD DE RENDIMIENTO (5D)</b>',
    '',
    '<b>📅 Alertas enviadas hoy:</b>',
    `  👁️ Radar:          <b>${radarHoy}</b>`,
    `  🟢 Early Signal:   <b>${earlyHoy}</b>`,
    `  🚀 High Conviction: <b>${convictionHoy}</b>`,
    `  ━━━━━━━━━━━━━━━━━━━`,
    `  Total:            <b>${totalHoy}</b>`,
    '',
    '<b>📈 Estadísticas Globales de ROI:</b>',
    `  ${roiEmoji(stats1h.avg)} <b>+1h</b> (${stats1h.count} muestras):`,
    `    Avg: <code>${fmtRoi(stats1h.avg)}</code> | Mediana: <code>${fmtRoi(stats1h.median)}</code>`,
    `    Win (>0%): <b>${fmtPercent(stats1h.winRate)}</b> | Win (>20%): <b>${fmtPercent(stats1h.winRate20)}</b>`,
    `    Max Drawdown: <code>${fmtRoi(stats1h.maxDrawdown)}</code> | Max: <code>${fmtRoi(stats1h.max)}</code>`,
    `    Superv: <b>${fmtPercent(stats1h.survivalRate)}</b> (ROI > -90%)`,
    '',
    `  ${roiEmoji(stats6h.avg)} <b>+6h</b> (${stats6h.count} muestras):`,
    `    Avg: <code>${fmtRoi(stats6h.avg)}</code> | Mediana: <code>${fmtRoi(stats6h.median)}</code>`,
    `    Win (>0%): <b>${fmtPercent(stats6h.winRate)}</b> | Win (>20%): <b>${fmtPercent(stats6h.winRate20)}</b>`,
    `    Max Drawdown: <code>${fmtRoi(stats6h.maxDrawdown)}</code> | Max: <code>${fmtRoi(stats6h.max)}</code>`,
    `    Superv: <b>${fmtPercent(stats6h.survivalRate)}</b>`,
    '',
    `  ${roiEmoji(stats24h.avg)} <b>+24h</b> (${stats24h.count} muestras):`,
    `    Avg: <code>${fmtRoi(stats24h.avg)}</code> | Mediana: <code>${fmtRoi(stats24h.median)}</code>`,
    `    Win (>0%): <b>${fmtPercent(stats24h.winRate)}</b> | Win (>20%): <b>${fmtPercent(stats24h.winRate20)}</b>`,
    `    Max Drawdown: <code>${fmtRoi(stats24h.maxDrawdown)}</code> | Max: <code>${fmtRoi(stats24h.max)}</code>`,
    `    Superv: <b>${fmtPercent(stats24h.survivalRate)}</b>`,
    '',
    '<b>🔬 Rendimiento por Nivel de Señal:</b>',
    '',
    '  👁️ <b>RADAR:</b>',
    `    • +1h: Avg <code>${fmtRoi(rad1h.avg)}</code> | Mediana <code>${fmtRoi(rad1h.median)}</code> | Win(>20%): <b>${fmtPercent(rad1h.winRate20)}</b> | DD: <code>${fmtRoi(rad1h.maxDrawdown)}</code>`,
    `    • +6h: Avg <code>${fmtRoi(rad6h.avg)}</code> | Mediana <code>${fmtRoi(rad6h.median)}</code> | Win(>20%): <b>${fmtPercent(rad6h.winRate20)}</b> | DD: <code>${fmtRoi(rad6h.maxDrawdown)}</code>`,
    `    • +24h: Avg <code>${fmtRoi(rad24h.avg)}</code> | Mediana <code>${fmtRoi(rad24h.median)}</code> | Win(>20%): <b>${fmtPercent(rad24h.winRate20)}</b> | DD: <code>${fmtRoi(rad24h.maxDrawdown)}</code>`,
    '',
    '  🟢 <b>EARLY SIGNAL:</b>',
    `    • +1h: Avg <code>${fmtRoi(ear1h.avg)}</code> | Mediana <code>${fmtRoi(ear1h.median)}</code> | Win(>20%): <b>${fmtPercent(ear1h.winRate20)}</b> | DD: <code>${fmtRoi(ear1h.maxDrawdown)}</code>`,
    `    • +6h: Avg <code>${fmtRoi(ear6h.avg)}</code> | Mediana <code>${fmtRoi(ear6h.median)}</code> | Win(>20%): <b>${fmtPercent(ear6h.winRate20)}</b> | DD: <code>${fmtRoi(ear6h.maxDrawdown)}</code>`,
    `    • +24h: Avg <code>${fmtRoi(ear24h.avg)}</code> | Mediana <code>${fmtRoi(ear24h.median)}</code> | Win(>20%): <b>${fmtPercent(ear24h.winRate20)}</b> | DD: <code>${fmtRoi(ear24h.maxDrawdown)}</code>`,
    '',
    '  🚀 <b>HIGH CONVICTION:</b>',
    `    • +1h: Avg <code>${fmtRoi(hc1h.avg)}</code> | Mediana <code>${fmtRoi(hc1h.median)}</code> | Win(>20%): <b>${fmtPercent(hc1h.winRate20)}</b> | DD: <code>${fmtRoi(hc1h.maxDrawdown)}</code>`,
    `    • +6h: Avg <code>${fmtRoi(hc6h.avg)}</code> | Mediana <code>${fmtRoi(hc6h.median)}</code> | Win(>20%): <b>${fmtPercent(hc6h.winRate20)}</b> | DD: <code>${fmtRoi(hc6h.maxDrawdown)}</code>`,
    `    • +24h: Avg <code>${fmtRoi(hc24h.avg)}</code> | Mediana <code>${fmtRoi(hc24h.median)}</code> | Win(>20%): <b>${fmtPercent(hc24h.winRate20)}</b> | DD: <code>${fmtRoi(hc24h.maxDrawdown)}</code>`,
    '',
    '<b>🏆 Mejor señal (5d):</b>',
    bestSignalLine,
    '',
    '<b>📊 ESTADO DEL PIPELINE Y COLAS (BULLMQ)</b>',
    `• Lag del Pipeline: <b>${queueLag}</b>`,
    `• Colas BullMQ (Wait/Act/Fail): <b>${qWaiting} / ${qActive} / ${qFailed}</b>`,
    `• RPC Health: <b>${rpcStatus}</b>`,
    '',
    '<b>🧠 ALPHA ENGINE STATS (24H)</b>',
    `• P50 Alpha (Mediana): <b>${p50}</b>`,
    `• P90 / P95 Alpha: <b>${p90} / ${p95}</b>`,
    `• Max Alpha Obtenido: <b>${maxAlpha}</b>`,
    '',
    '<b>🎯 EMBUDO DE CONVERSIÓN DE SEÑALES</b>',
    `• Tokens Descubiertos: <b>${discovered}</b>`,
    `• Tokens Evaluados (Alpha): <b>${evaluated}</b>`,
    `• Score Significativo (>=10): <b>${sig24h}</b>`,
    `• Umbral de Gating (>=40): <b>${scoreGte40}</b>`,
    `• Early Alpha Generadas: <b>${earlyAlphaGenerated}</b>`,
    `• High Conviction Activos: <b>${hcActiveCount}</b>`,
    '',
    pendingHoy > 0
      ? `<i>⏳ ${pendingHoy} alertas pendientes de snapshot ROI (cron cada 15 min)</i>`
      : '<i>✅ Todos los snapshots ROI al día</i>',
  ];

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('🔄 Actualizar', 'menu:rendimiento')],
    [Markup.button.callback('🏠 Menú Principal', 'menu:main')],
  ]);

  if (perf) perf.formattingTime = Date.now() - startFormatting;

  return {
    text: lines.join('\n'),
    keyboard,
  };
}
