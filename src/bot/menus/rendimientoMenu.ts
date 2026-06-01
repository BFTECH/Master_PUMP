import Alert from '../../models/Alert';
import { Markup } from 'telegraf';

/**
 * Builds the Performance Dashboard by aggregating Alert documents from MongoDB.
 * All ROI data is already populated by RoiTrackerCron (every 15 min).
 */
export async function renderRendimientoMenu() {
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  // ── 1. Count alerts sent today by type ───────────────────────────────────
  const [radarHoy, earlyHoy, convictionHoy, totalHoy] = await Promise.all([
    Alert.countDocuments({ alertType: 'radar', telegramSent: true, createdAt: { $gte: oneDayAgo } }),
    Alert.countDocuments({ alertType: 'early_alpha', telegramSent: true, createdAt: { $gte: oneDayAgo } }),
    Alert.countDocuments({ alertType: 'high_conviction', telegramSent: true, createdAt: { $gte: oneDayAgo } }),
    Alert.countDocuments({ telegramSent: true, createdAt: { $gte: oneDayAgo } }),
  ]);

  // ── 2. ROI stats for last 7 days (alerts with snapshots populated) ────────
  const alertsWith1h = await Alert.find({
    createdAt: { $gte: sevenDaysAgo },
    'roiSnapshots.roi1h': { $exists: true },
  }).select('alertType roiSnapshots scoreSnapshot').lean();

  const alertsWith6h = await Alert.find({
    createdAt: { $gte: sevenDaysAgo },
    'roiSnapshots.roi6h': { $exists: true },
  }).select('alertType roiSnapshots scoreSnapshot').lean();

  const alertsWith24h = await Alert.find({
    createdAt: { $gte: sevenDaysAgo },
    'roiSnapshots.roi24h': { $exists: true },
  }).select('alertType roiSnapshots scoreSnapshot').lean();

  // ── 3. Helper: average ROI by alert type ─────────────────────────────────
  function avgRoi(
    alerts: typeof alertsWith1h,
    roiKey: 'roi1h' | 'roi6h' | 'roi24h',
    typeFilter?: string
  ): number | null {
    const filtered = typeFilter
      ? alerts.filter(a => a.alertType === typeFilter)
      : alerts;
    if (filtered.length === 0) return null;
    const sum = filtered.reduce((acc, a) => acc + (a.roiSnapshots?.[roiKey] ?? 0), 0);
    return sum / filtered.length;
  }

  function fmtRoi(val: number | null): string {
    if (val === null) return 'N/D';
    const sign = val >= 0 ? '+' : '';
    return `${sign}${val.toFixed(1)}%`;
  }

  function roiEmoji(val: number | null): string {
    if (val === null) return '⏳';
    if (val >= 50) return '🚀';
    if (val >= 20) return '📈';
    if (val >= 0) return '🟢';
    return '🔴';
  }

  // Global averages
  const avg1h  = avgRoi(alertsWith1h,  'roi1h');
  const avg6h  = avgRoi(alertsWith6h,  'roi6h');
  const avg24h = avgRoi(alertsWith24h, 'roi24h');

  // Per-level averages (1h)
  const r1h   = avgRoi(alertsWith1h, 'roi1h', 'radar');
  const ea1h  = avgRoi(alertsWith1h, 'roi1h', 'early_alpha');
  const hc1h  = avgRoi(alertsWith1h, 'roi1h', 'high_conviction');

  // ── 4. Best signal in last 7 days (by 24h ROI) ───────────────────────────
  let bestSignalLine = '  Aún sin datos suficientes (< 24h)';
  if (alertsWith24h.length > 0) {
    const sorted = [...alertsWith24h].sort(
      (a, b) => (b.roiSnapshots?.roi24h ?? -Infinity) - (a.roiSnapshots?.roi24h ?? -Infinity)
    );
    const best = sorted[0];
    const bestRoi = best.roiSnapshots?.roi24h;
    if (bestRoi !== undefined) {
      const sign = bestRoi >= 0 ? '+' : '';
      bestSignalLine = `  Score ${best.scoreSnapshot.alphaScore} → ${sign}${bestRoi.toFixed(1)}% en 24h`;
    }
  }

  // ── 5. Pending ROI snapshots (data debt) ─────────────────────────────────
  const pendingHoy = await Alert.countDocuments({
    telegramSent: true,
    createdAt: { $lte: new Date(Date.now() - 60 * 60 * 1000) }, // older than 1h
    'roiSnapshots.roi1h': { $exists: false },
  });

  // ── 6. Build message ──────────────────────────────────────────────────────
  const lines = [
    '📊 <b>DASHBOARD DE RENDIMIENTO</b>',
    '',
    '<b>📅 Alertas enviadas hoy:</b>',
    `  👁️ Radar:          ${radarHoy}`,
    `  🟢 Early Signal:   ${earlyHoy}`,
    `  🚀 High Conviction: ${convictionHoy}`,
    `  ━━━━━━━━━━━━━━━━━━━`,
    `  Total:            ${totalHoy}`,
    '',
    '<b>📈 ROI Promedio — últimos 7 días:</b>',
    `  ${roiEmoji(avg1h)}  +1h:   <b>${fmtRoi(avg1h)}</b>   (${alertsWith1h.length} muestras)`,
    `  ${roiEmoji(avg6h)}  +6h:   <b>${fmtRoi(avg6h)}</b>   (${alertsWith6h.length} muestras)`,
    `  ${roiEmoji(avg24h)}  +24h:  <b>${fmtRoi(avg24h)}</b>   (${alertsWith24h.length} muestras)`,
    '',
    '<b>🔬 ROI +1h por nivel de señal:</b>',
    `  👁️ Radar:           ${fmtRoi(r1h)}`,
    `  🟢 Early Signal:    ${fmtRoi(ea1h)}`,
    `  🚀 High Conviction: ${fmtRoi(hc1h)}`,
    '',
    '<b>🏆 Mejor señal (24h):</b>',
    bestSignalLine,
    '',
    pendingHoy > 0
      ? `<i>⏳ ${pendingHoy} alertas pendientes de snapshot ROI (cron cada 15 min)</i>`
      : '<i>✅ Todos los snapshots ROI al día</i>',
  ];

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('🔄 Actualizar', 'menu:rendimiento')],
    [Markup.button.callback('🏠 Menú Principal', 'menu:main')],
  ]);

  return {
    text: lines.join('\n'),
    keyboard,
  };
}
