import cron from 'node-cron';
import fs from 'fs';
import path from 'path';
import { logger } from '../shared/logger';
import DecisionTrace, { TokenOutcome, RejectReason } from '../models/DecisionTrace';
import AnalyticsReport from '../models/AnalyticsReport';
import Alert from '../models/Alert';

export class AnalyticsCron {
  private isRunning = false;

  public start() {
    // Run daily at midnight: 0 0 * * *
    cron.schedule('0 0 * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      logger.info('[ANALYTICS_CRON] Starting daily quant analytics cron...');
      try {
        await this.generateReport();
      } catch (error: any) {
        logger.error('[ANALYTICS_CRON] Error during report generation:', error.stack || error.message);
      } finally {
        this.isRunning = false;
        logger.info('[ANALYTICS_CRON] Daily quant analytics report finished.');
      }
    });

    logger.info('[ANALYTICS_CRON] Quant Analytics Cron initialized (runs daily at midnight).');
  }

  public async generateReport(): Promise<string> {
    // RAM safety limit: only load last 30 days of data
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    logger.info(`[ANALYTICS_CRON] Loading DecisionTrace records since ${thirtyDaysAgo.toISOString()}...`);

    const traces = await DecisionTrace.find({
      roi24h: { $exists: true },
      timestamp: { $gte: thirtyDaysAgo }
    }).lean();

    const totalTraces = traces.length;

    if (totalTraces === 0) {
      const msg = 'No traces found with resolved ROI24h in the last 30 days. Cannot generate report.';
      logger.warn(`[ANALYTICS_CRON] ${msg}`);
      return msg;
    }

    logger.info(`[ANALYTICS_CRON] Loaded ${totalTraces} traces into RAM. Calculating stats...`);

    // Helper functions for stats
    const mean = (arr: number[]) => arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
    const median = (arr: number[]) => {
      if (arr.length === 0) return 0;
      const sorted = [...arr].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    };
    const winRate20 = (arr: number[]) => arr.length > 0 ? (arr.filter(v => v >= 20).length / arr.length) * 100 : 0;

    // Pearson / Spearman correlation helper
    const pearson = (x: number[], y: number[]) => {
      const n = x.length;
      if (n === 0 || y.length !== n) return 0;
      let sumX = 0, sumY = 0, sumXY = 0;
      let sumX2 = 0, sumY2 = 0;
      for (let i = 0; i < n; i++) {
        sumX += x[i];
        sumY += y[i];
        sumXY += x[i] * y[i];
        sumX2 += x[i] * x[i];
        sumY2 += y[i] * y[i];
      }
      const num = n * sumXY - sumX * sumY;
      const den = Math.sqrt((n * sumX2 - sumX * sumX) * (n * sumY2 - sumY * sumY));
      return den === 0 ? 0 : num / den;
    };

    const getRanks = (arr: number[]) => {
      const sorted = arr.map((val, idx) => ({ val, idx })).sort((a, b) => a.val - b.val);
      const ranks = new Array(arr.length);
      let i = 0;
      while (i < sorted.length) {
        let j = i + 1;
        while (j < sorted.length && sorted[j].val === sorted[i].val) {
          j++;
        }
        const rank = (i + j - 1) / 2 + 1;
        for (let k = i; k < j; k++) {
          ranks[sorted[k].idx] = rank;
        }
        i = j;
      }
      return ranks;
    };

    const spearman = (x: number[], y: number[]) => {
      if (x.length === 0) return 0;
      return pearson(getRanks(x), getRanks(y));
    };

    // 1. Feature Correlations vs ROI24h (using bestFeatures state)
    const featuresList = [
      { key: 'walletScore', name: 'Wallet Quality Score' },
      { key: 'qualityScore', name: 'Quality Score' },
      { key: 'momentumScore', name: 'Momentum Score' },
      { key: 'socialScore', name: 'Social/Smart Score' },
      { key: 'liquidityScore', name: 'Liquidity Score' },
      { key: 'distributionScore', name: 'Holder Dist Score' },
      { key: 'marketCapScore', name: 'MarketCap Score' }
    ];

    const correlationResults: any[] = [];
    const roiValues = traces.map(t => t.roi24h!);

    for (const f of featuresList) {
      const x = traces.map(t => (t.best.features as any)[f.key] || 0);
      const pCorr = pearson(x, roiValues);
      const sCorr = spearman(x, roiValues);
      correlationResults.push({ name: f.name, key: f.key, pearson: pCorr, spearman: sCorr });
    }

    // 2. Score Deciles & Calibration Curve (grouped by best.finalScore)
    const deciles = Array.from({ length: 10 }, (_, i) => ({
      min: i * 10,
      max: (i + 1) * 10,
      samples: 0,
      rois: [] as number[],
    }));

    for (const t of traces) {
      const score = t.best.finalScore;
      const decileIndex = Math.min(9, Math.floor(score / 10));
      deciles[decileIndex].samples++;
      deciles[decileIndex].rois.push(t.roi24h!);
    }

    // 3. Performance by Market Regime (at time of best score)
    const regimesMap = new Map<string, { samples: number, rois: number[] }>();
    for (const t of traces) {
      const reg = t.best.regime || 'CHOP';
      if (!regimesMap.has(reg)) {
        regimesMap.set(reg, { samples: 0, rois: [] });
      }
      const data = regimesMap.get(reg)!;
      data.samples++;
      data.rois.push(t.roi24h!);
    }

    // 4. Cohorts Analysis
    const ageCohorts = [
      { name: '0-5 min', filter: (t: any) => t.tokenAgeAtDecisionMs <= 5 * 60 * 1000, samples: 0, rois: [] as number[] },
      { name: '5-15 min', filter: (t: any) => t.tokenAgeAtDecisionMs > 5 * 60 * 1000 && t.tokenAgeAtDecisionMs <= 15 * 60 * 1000, samples: 0, rois: [] as number[] },
      { name: '15-30 min', filter: (t: any) => t.tokenAgeAtDecisionMs > 15 * 60 * 1000 && t.tokenAgeAtDecisionMs <= 30 * 60 * 1000, samples: 0, rois: [] as number[] },
      { name: '30-60 min', filter: (t: any) => t.tokenAgeAtDecisionMs > 30 * 60 * 1000 && t.tokenAgeAtDecisionMs <= 60 * 60 * 1000, samples: 0, rois: [] as number[] },
      { name: '60-180 min', filter: (t: any) => t.tokenAgeAtDecisionMs > 60 * 60 * 1000 && t.tokenAgeAtDecisionMs <= 180 * 60 * 1000, samples: 0, rois: [] as number[] },
      { name: '180+ min', filter: (t: any) => t.tokenAgeAtDecisionMs > 180 * 60 * 1000, samples: 0, rois: [] as number[] }
    ];

    const liqCohorts = [
      { name: '< 5k', filter: (t: any) => t.liquidityAtDecision < 5000, samples: 0, rois: [] as number[] },
      { name: '5k-10k', filter: (t: any) => t.liquidityAtDecision >= 5000 && t.liquidityAtDecision < 10000, samples: 0, rois: [] as number[] },
      { name: '10k-25k', filter: (t: any) => t.liquidityAtDecision >= 10000 && t.liquidityAtDecision < 25000, samples: 0, rois: [] as number[] },
      { name: '25k-50k', filter: (t: any) => t.liquidityAtDecision >= 25000 && t.liquidityAtDecision < 50000, samples: 0, rois: [] as number[] },
      { name: '50k+', filter: (t: any) => t.liquidityAtDecision >= 50000, samples: 0, rois: [] as number[] }
    ];

    const buyerCohorts = [
      { name: '< 20', filter: (t: any) => t.uniqueBuyersAtDecision < 20, samples: 0, rois: [] as number[] },
      { name: '20-50', filter: (t: any) => t.uniqueBuyersAtDecision >= 20 && t.uniqueBuyersAtDecision < 50, samples: 0, rois: [] as number[] },
      { name: '50-100', filter: (t: any) => t.uniqueBuyersAtDecision >= 50 && t.uniqueBuyersAtDecision < 100, samples: 0, rois: [] as number[] },
      { name: '100+', filter: (t: any) => t.uniqueBuyersAtDecision >= 100, samples: 0, rois: [] as number[] }
    ];

    for (const t of traces) {
      for (const cohort of ageCohorts) {
        if (cohort.filter(t)) {
          cohort.samples++;
          cohort.rois.push(t.roi24h!);
        }
      }
      for (const cohort of liqCohorts) {
        if (cohort.filter(t)) {
          cohort.samples++;
          cohort.rois.push(t.roi24h!);
        }
      }
      for (const cohort of buyerCohorts) {
        if (cohort.filter(t)) {
          cohort.samples++;
          cohort.rois.push(t.roi24h!);
        }
      }
    }

    // 5. Precision@K Daily (Top 10, 20, 50, 100 scores by day)
    const tracesByDay = new Map<string, any[]>();
    for (const t of traces) {
      const dateStr = new Date(t.first.timestamp).toISOString().split('T')[0];
      if (!tracesByDay.has(dateStr)) {
        tracesByDay.set(dateStr, []);
      }
      tracesByDay.get(dateStr)!.push(t);
    }

    const precisionResultsDaily: Record<string, any> = {};
    for (const [day, dayTraces] of tracesByDay.entries()) {
      const sortedTraces = [...dayTraces].sort((a, b) => b.best.finalScore - a.best.finalScore);
      precisionResultsDaily[day] = {
        top10: sortedTraces.slice(0, 10).map(t => t.roi24h!),
        top20: sortedTraces.slice(0, 20).map(t => t.roi24h!),
        top50: sortedTraces.slice(0, 50).map(t => t.roi24h!),
        top100: sortedTraces.slice(0, 100).map(t => t.roi24h!),
        rest: sortedTraces.slice(100).map(t => t.roi24h!)
      };
    }

    // 6. SHAP-Lite Profiling: Top 1%, Top 10%, Bottom 1%, Bottom 10%
    const sortedByRoi = [...traces].sort((a, b) => a.roi24h! - b.roi24h!);
    const top10PctCount = Math.max(1, Math.floor(totalTraces * 0.10));
    const top1PctCount = Math.max(1, Math.floor(totalTraces * 0.01));
    const bottom10PctCount = Math.max(1, Math.floor(totalTraces * 0.10));
    const bottom1PctCount = Math.max(1, Math.floor(totalTraces * 0.01));

    const bottom1Pct = sortedByRoi.slice(0, bottom1PctCount);
    const bottom10Pct = sortedByRoi.slice(0, bottom10PctCount);
    const top10Pct = sortedByRoi.slice(totalTraces - top10PctCount);
    const top1Pct = sortedByRoi.slice(totalTraces - top1PctCount);

    const getFeatureAverages = (subset: any[]) => {
      const keys = ['walletScore', 'qualityScore', 'momentumScore', 'socialScore', 'liquidityScore', 'distributionScore', 'marketCapScore', 'crossTokenCorrelation', 'lateFpr', 'walletOverlap', 'marketMomentum'];
      const avgs: Record<string, number> = {};
      for (const k of keys) {
        avgs[k] = mean(subset.map(t => {
          if (k === 'crossTokenCorrelation' || k === 'lateFpr' || k === 'walletOverlap' || k === 'marketMomentum') {
            return t[k] || 0;
          }
          return (t.best.features as any)[k] || 0;
        }));
      }
      return avgs;
    };

    const shapAverages = {
      top1: getFeatureAverages(top1Pct),
      top10: getFeatureAverages(top10Pct),
      bottom10: getFeatureAverages(bottom10Pct),
      bottom1: getFeatureAverages(bottom1Pct),
    };

    // 7. High Conviction False Positives vs Winners (from best features)
    const hcFP = traces.filter(t => t.highestSignalReached === 'high' && (t.roi24h! < -80 || t.finalOutcome === TokenOutcome.RUG || t.finalOutcome === TokenOutcome.DEAD));
    const hcWinners = traces.filter(t => t.highestSignalReached === 'high' && t.roi24h! > 50);

    const hcFpAverages = getFeatureAverages(hcFP);
    const hcWinnersAverages = getFeatureAverages(hcWinners);

    // 8. Score Drift
    const winners = traces.filter(t => t.roi24h! >= 20);
    const losers = traces.filter(t => t.roi24h! < 0);
    const scoreDeltaFn = (t: any) => t.best.finalScore - t.first.finalScore;

    const avgDriftWinners = mean(winners.map(scoreDeltaFn));
    const avgDriftLosers = mean(losers.map(scoreDeltaFn));

    // 9. Outcome Distribution (categorización finalOutcome por tipo de alerta)
    const earlyAlerts = traces.filter(t => t.highestSignalReached === 'early');
    const hcAlerts = traces.filter(t => t.highestSignalReached === 'high');

    const getOutcomeStats = (subset: any[]) => {
      const stats: Record<string, number> = { RUG: 0, DEAD: 0, SURVIVED: 0, WINNER: 0, MOONSHOT: 0, UNKNOWN: 0 };
      for (const t of subset) {
        stats[t.finalOutcome || TokenOutcome.UNKNOWN]++;
      }
      const total = subset.length || 1;
      const pcts: Record<string, number> = {};
      for (const k of Object.keys(stats)) {
        pcts[k] = (stats[k] / total) * 100;
      }
      return { counts: stats, pcts, total: subset.length };
    };

    const earlyOutcomeStats = getOutcomeStats(earlyAlerts);
    const hcOutcomeStats = getOutcomeStats(hcAlerts);

    // 10. Missed Opportunities Report (highestSignalReached === 'none' && maxObservedRoi24h >= 200%)
    const missedTraces = traces
      .filter(t => t.highestSignalReached === 'none' && t.maxObservedRoi24h >= 200)
      .sort((a, b) => b.maxObservedRoi24h - a.maxObservedRoi24h)
      .slice(0, 50);

    // Build Markdown Report Content
    let md = '';
    md += `# Reporte Diario de Analíticas Quant y Calibración del Embudo\n`;
    md += `**Generado el**: ${new Date().toISOString()} | **Total Muestras Analizadas (Últimos 30 días)**: ${totalTraces}\n\n`;

    md += `## 1. Correlación de Características vs ROI a las 24h\n`;
    md += `| Característica | Pearson Correlation (Lineal) | Spearman Rank Correlation (Orden) |\n`;
    md += `| :--- | :---: | :---: |\n`;
    for (const r of correlationResults) {
      md += `| ${r.name} | ${r.pearson.toFixed(3)} | ${r.spearman.toFixed(3)} |\n`;
    }
    md += `\n`;

    md += `## 2. Curva de Calibración de Score (Deciles)\n`;
    md += `| Rango de Score | Muestras | ROI24h Promedio | Win Rate >20% | ROI Mediana |\n`;
    md += `| :---: | :---: | :---: | :---: | :---: |\n`;
    for (let i = deciles.length - 1; i >= 0; i--) {
      const d = deciles[i];
      const avgRoi = mean(d.rois);
      const wr = winRate20(d.rois);
      const med = median(d.rois);
      md += `| ${d.min}-${d.max} | ${d.samples} | ${avgRoi.toFixed(1)}% | ${wr.toFixed(1)}% | ${med.toFixed(1)}% |\n`;
    }
    md += `\n`;

    md += `## 3. Rendimiento según Régimen de Mercado (Momento del Best Score)\n`;
    md += `| Régimen de Mercado | Muestras | ROI24h Promedio | Win Rate >20% | ROI Mediana |\n`;
    md += `| :--- | :---: | :---: | :---: | :---: |\n`;
    const regimesList = ['BULL', 'NORMAL', 'CHOP', 'MANIPULATION', 'MANIPULATION_CHOP'];
    for (const reg of regimesList) {
      const data = regimesMap.get(reg) || { samples: 0, rois: [] };
      const avgRoi = mean(data.rois);
      const wr = winRate20(data.rois);
      const med = median(data.rois);
      md += `| ${reg} | ${data.samples} | ${avgRoi.toFixed(1)}% | ${wr.toFixed(1)}% | ${med.toFixed(1)}% |\n`;
    }
    md += `\n`;

    md += `## 4. Análisis por Cohortes del Embudo\n`;
    md += `### Cohorte 1: Antigüedad del Token al Momento del Best Score\n`;
    md += `| Rango de Edad | Muestras | ROI24h Promedio | Win Rate >20% |\n`;
    md += `| :--- | :---: | :---: | :---: |\n`;
    for (const c of ageCohorts) {
      md += `| ${c.name} | ${c.samples} | ${mean(c.rois).toFixed(1)}% | ${winRate20(c.rois).toFixed(1)}% |\n`;
    }
    md += `\n`;

    md += `### Cohorte 2: Liquidez al Momento del Best Score\n`;
    md += `| Rango de Liquidez | Muestras | ROI24h Promedio | Win Rate >20% |\n`;
    md += `| :--- | :---: | :---: | :---: |\n`;
    for (const c of liqCohorts) {
      md += `| ${c.name} | ${c.samples} | ${mean(c.rois).toFixed(1)}% | ${winRate20(c.rois).toFixed(1)}% |\n`;
    }
    md += `\n`;

    md += `### Cohorte 3: Compradores Únicos al Momento del Best Score\n`;
    md += `| Compradores Únicos | Muestras | ROI24h Promedio | Win Rate >20% |\n`;
    md += `| :--- | :---: | :---: | :---: |\n`;
    for (const c of buyerCohorts) {
      md += `| ${c.name} | ${c.samples} | ${mean(c.rois).toFixed(1)}% | ${winRate20(c.rois).toFixed(1)}% |\n`;
    }
    md += `\n`;

    md += `## 5. Precision@K por Día\n`;
    md += `| Día | K | Top 10 ROI | Top 20 ROI | Top 50 ROI | Top 100 ROI | Resto ROI |\n`;
    md += `| :--- | :---: | :---: | :---: | :---: | :---: | :---: |\n`;
    const sortedDays = Array.from(tracesByDay.keys()).sort().reverse().slice(0, 7);
    for (const day of sortedDays) {
      const data = precisionResultsDaily[day];
      md += `| ${day} | ${tracesByDay.get(day)!.length} | `;
      md += `${mean(data.top10).toFixed(1)}% (WR: ${winRate20(data.top10).toFixed(0)}%) | `;
      md += `${mean(data.top20).toFixed(1)}% (WR: ${winRate20(data.top20).toFixed(0)}%) | `;
      md += `${mean(data.top50).toFixed(1)}% (WR: ${winRate20(data.top50).toFixed(0)}%) | `;
      md += `${mean(data.top100).toFixed(1)}% (WR: ${winRate20(data.top100).toFixed(0)}%) | `;
      md += `${mean(data.rest).toFixed(1)}% |\n`;
    }
    md += `\n`;

    md += `## 6. Perfilamiento SHAP-lite Avanzado (Percentiles ROI)\n`;
    md += `| Característica | Bottom 1% ROI | Bottom 10% ROI | Top 10% ROI | Top 1% ROI |\n`;
    md += `| :--- | :---: | :---: | :---: | :---: |\n`;
    const getShapRow = (title: string, key: string) => {
      return `| ${title} | ${shapAverages.bottom1[key].toFixed(3)} | ${shapAverages.bottom10[key].toFixed(3)} | ${shapAverages.top10[key].toFixed(3)} | ${shapAverages.top1[key].toFixed(3)} |\n`;
    };
    md += getShapRow('Wallet Quality Score', 'walletScore');
    md += getShapRow('Quality Score', 'qualityScore');
    md += getShapRow('Momentum Score', 'momentumScore');
    md += getShapRow('Social Score', 'socialScore');
    md += getShapRow('Liquidity Score', 'liquidityScore');
    md += getShapRow('Holder Dist Score', 'distributionScore');
    md += getShapRow('MarketCap Score', 'marketCapScore');
    md += getShapRow('Cross Token Corr', 'crossTokenCorrelation');
    md += getShapRow('Late FPR', 'lateFpr');
    md += getShapRow('Wallet Overlap', 'walletOverlap');
    md += getShapRow('Market Momentum', 'marketMomentum');
    md += `\n`;

    md += `## 7. Análisis de Falsos Positivos en Alta Convicción (HC)\n`;
    md += `*Métricas medias comparando alertas HC que resultaron perdedoras (Falsos Positivos) vs ganadoras.*\n\n`;
    md += `| Característica | HC Ganadoras (>50% ROI) | HC Perdedoras (< -80% / RUG) | Delta (Ganadora - Perdedora) |\n`;
    md += `| :--- | :---: | :---: | :---: |\n`;
    const getHcFpRow = (title: string, key: string) => {
      const winVal = hcWinnersAverages[key] || 0;
      const fpVal = hcFpAverages[key] || 0;
      return `| ${title} | ${winVal.toFixed(3)} | ${fpVal.toFixed(3)} | ${(winVal - fpVal).toFixed(3)} |\n`;
    };
    md += getHcFpRow('Wallet Quality Score', 'walletScore');
    md += getHcFpRow('Momentum Score', 'momentumScore');
    md += getHcFpRow('Quality Score', 'qualityScore');
    md += getHcFpRow('Social/Smart Score', 'socialScore');
    md += getHcFpRow('Liquidity Score', 'liquidityScore');
    md += getHcFpRow('Holder Dist Score', 'distributionScore');
    md += getHcFpRow('Late FPR', 'lateFpr');
    md += getHcFpRow('Wallet Overlap', 'walletOverlap');
    md += getHcFpRow('Market Momentum', 'marketMomentum');
    md += `\n`;

    md += `## 8. Análisis de Deriva de Score (Score Drift)\n`;
    md += `*scoreDelta = best.score - first.score*\n\n`;
    md += `* **Score Drift Medio de Ganadoras (ROI >= 20%):** \`${avgDriftWinners.toFixed(1)} pts\`\n`;
    md += `* **Score Drift Medio de Perdedoras (ROI < 0%):** \`${avgDriftLosers.toFixed(1)} pts\`\n\n`;

    md += `## 9. Distribución de Estados Terminales por Alerta\n`;
    md += `### Early Alpha (Muestras: ${earlyOutcomeStats.total})\n`;
    md += `| Outcome | Muestras | Porcentaje |\n`;
    md += `| :--- | :---: | :---: |\n`;
    for (const key of ['RUG', 'DEAD', 'SURVIVED', 'WINNER', 'MOONSHOT']) {
      md += `| ${key} | ${earlyOutcomeStats.counts[key] || 0} | ${(earlyOutcomeStats.pcts[key] || 0).toFixed(1)}% |\n`;
    }
    md += `\n`;

    md += `### High Conviction (Muestras: ${hcOutcomeStats.total})\n`;
    md += `| Outcome | Muestras | Porcentaje |\n`;
    md += `| :--- | :---: | :---: |\n`;
    for (const key of ['RUG', 'DEAD', 'SURVIVED', 'WINNER', 'MOONSHOT']) {
      md += `| ${key} | ${hcOutcomeStats.counts[key] || 0} | ${(hcOutcomeStats.pcts[key] || 0).toFixed(1)}% |\n`;
    }
    md += `\n`;

    md += `## 10. Oportunidades Perdidas (Missed Opportunities - Top 50)\n`;
    md += `*Tokens que nunca alcanzaron el estado de alerta pero registraron picos de ROI >= 200% en 24h, ordenados por ROI Máximo.*\n\n`;
    md += `| Token (Mint) | ROI Máximo | Cap. Máxima | Score Initial | Score Peak | Motivos de Rechazo |\n`;
    md += `| :--- | :---: | :---: | :---: | :---: | :--- |\n`;
    for (const m of missedTraces) {
      const rejectStr = m.best.rejectReasons && m.best.rejectReasons.length > 0
        ? m.best.rejectReasons.join(', ')
        : 'NONE';
      md += `| \`${m.token.slice(0, 6)}...${m.token.slice(-4)}\` | +${m.maxObservedRoi24h.toFixed(0)}% | $${(m.maxObservedMc / 1000).toFixed(1)}K | ${m.first.finalScore} | ${m.best.finalScore} | ${rejectStr} |\n`;
    }
    md += `\n`;

    // Persist Report to Disk
    const reportsDir = path.join(__dirname, '../../reports');
    if (!fs.existsSync(reportsDir)) {
      fs.mkdirSync(reportsDir, { recursive: true });
    }
    const reportPath = path.join(reportsDir, 'daily_analytics.md');
    fs.writeFileSync(reportPath, md, 'utf-8');
    logger.info(`[ANALYTICS_CRON] Daily quant analytics report written to: ${reportPath}`);

    // Persist Report to MongoDB
    const reportDoc = new AnalyticsReport({
      timestamp: new Date(),
      reportContent: md,
      metrics: {
        totalTraces,
        correlations: correlationResults,
        deciles: deciles.map(d => ({ min: d.min, max: d.max, samples: d.samples, avgRoi: mean(d.rois), wr20: winRate20(d.rois) })),
        shapAverages,
        avgDriftWinners,
        avgDriftLosers
      }
    });
    await reportDoc.save();
    logger.info(`[ANALYTICS_CRON] Daily report saved to MongoDB with ID: ${reportDoc._id}`);

    try {
      await this.generateShadowDashboard();
    } catch (shadowErr: any) {
      logger.error(`[ANALYTICS_CRON] Error during shadow dashboard generation: ${shadowErr.stack || shadowErr.message}`);
    }

    return md;
  }

  public async generateShadowDashboard(): Promise<void> {
    logger.info('[ANALYTICS_CRON] Generating shadow dashboard stats...');
    try {
      const resolvedAlerts = await Alert.find({
        $or: [
          { isShadow: true },
          { isShadow: false },
          { isShadow: { $exists: false } }
        ]
      }).lean();

      // Separate baseline and shadow configs
      const activeAlerts = resolvedAlerts.filter(a => !a.isShadow);
      const shadowAlerts = resolvedAlerts.filter(a => a.isShadow);

      const configs = ['A', 'B', 'C1', 'C2', 'D'];
      const statsMap = new Map<string, any>();

      const getStats = (alertsSubset: any[]) => {
        const rois = alertsSubset
          .map(a => a.roiSnapshots?.roi24h)
          .filter((v): v is number => v !== undefined && v !== null);

        const trades = rois.length;
        if (trades === 0) {
          return {
            trades: 0,
            winRate: 0,
            expectancy: 0,
            profitFactor: 1.0,
            maxDd: 0,
            p2_5: 0,
            p97_5: 0,
            daysActive: 0
          };
        }

        const wins = rois.filter(r => r >= 20.0);
        const losses = rois.filter(r => r < 20.0);
        const winRate = (wins.length / trades) * 100;
        const lossRate = (losses.length / trades) * 100;
        const avgWin = wins.length > 0 ? wins.reduce((sum, val) => sum + val, 0) / wins.length : 0;
        const avgLoss = losses.length > 0 ? Math.abs(losses.reduce((sum, val) => sum + val, 0) / losses.length) : 0;
        const expectancy = (winRate / 100 * avgWin) - (lossRate / 100 * avgLoss);
        
        let profitFactor = 0;
        const sumWins = wins.reduce((sum, val) => sum + val, 0);
        const sumLosses = losses.reduce((sum, val) => sum + val, 0);
        if (sumLosses !== 0) {
          profitFactor = sumWins / Math.abs(sumLosses);
        } else {
          profitFactor = sumWins;
        }

        // Max Drawdown calculation (Portfolio Equity Curve Simulation)
        // Start with 100 units of capital, allocate 1 unit of capital per trade.
        let capital = 100.0;
        const equityCurve: number[] = [capital];
        for (const r of rois) {
          capital += (r / 100.0); // r is in percent (e.g. -100% is -1.0 units)
          equityCurve.push(capital);
        }
        let maxPeak = 100.0;
        let maxDdPercent = 0.0;
        for (const cap of equityCurve) {
          if (cap > maxPeak) maxPeak = cap;
          const ddPercent = ((maxPeak - cap) / maxPeak) * 100.0;
          if (ddPercent > maxDdPercent) maxDdPercent = ddPercent;
        }
        const maxDd = Math.min(100.0, Math.max(0.0, maxDdPercent));

        // Bootstrap EV calculation (1000 trials)
        const bootstrapEvs: number[] = [];
        const n_mc = 1000;
        for (let i = 0; i < n_mc; i++) {
          const sample: number[] = [];
          for (let j = 0; j < trades; j++) {
            const idx = Math.floor(Math.random() * trades);
            sample.push(rois[idx]);
          }
          const w = sample.filter(r => r >= 20.0);
          const l = sample.filter(r => r < 20.0);
          const wr = w.length / trades;
          const lr = l.length / trades;
          const aw = w.length > 0 ? w.reduce((sum, val) => sum + val, 0) / w.length : 0;
          const al = l.length > 0 ? Math.abs(l.reduce((sum, val) => sum + val, 0) / l.length) : 0;
          const ev = (wr * aw) - (lr * al);
          bootstrapEvs.push(ev);
        }
        bootstrapEvs.sort((a, b) => a - b);
        const p2_5 = bootstrapEvs[Math.floor(n_mc * 0.025)] || 0;
        const p97_5 = bootstrapEvs[Math.floor(n_mc * 0.975)] || 0;

        // Days active calculation
        let daysActive = 0;
        if (alertsSubset.length > 0) {
          const dates = alertsSubset.map(a => new Date(a.createdAt).getTime());
          const minDate = Math.min(...dates);
          const maxDate = Math.max(...dates);
          daysActive = Math.ceil((maxDate - minDate) / (1000 * 60 * 60 * 24));
        }

        // Calculate return percentiles (Robustness Diagnostics)
        const sortedRois = [...rois].sort((a, b) => a - b);
        const getPercentile = (arr: number[], p: number) => {
          if (arr.length === 0) return 0.0;
          const idx = Math.floor(arr.length * (p / 100.0));
          return arr[Math.min(arr.length - 1, idx)];
        };
        
        // Global distribution
        const p25 = getPercentile(sortedRois, 25);
        const medianRoi = getPercentile(sortedRois, 50);
        const p75 = getPercentile(sortedRois, 75);
        const p90 = getPercentile(sortedRois, 90);
        const p95 = getPercentile(sortedRois, 95);
        const p99 = getPercentile(sortedRois, 99);

        // Winners distribution (ROI >= 20%)
        const sortedWinners = [...wins].sort((a, b) => a - b);
        const medianWin = getPercentile(sortedWinners, 50);
        const p75Win = getPercentile(sortedWinners, 75);
        const p90Win = getPercentile(sortedWinners, 90);

        // Profit concentration metrics (top contribution)
        const positiveRois = rois.filter(r => r > 0).sort((a, b) => b - a); // descending order
        const sumPos = positiveRois.reduce((sum, val) => sum + val, 0);
        let top1Share = 0.0, top5Share = 0.0, top10Share = 0.0;
        if (sumPos > 0) {
          const top1Count = Math.max(1, Math.floor(positiveRois.length * 0.01));
          const top5Count = Math.max(1, Math.floor(positiveRois.length * 0.05));
          const top10Count = Math.max(1, Math.floor(positiveRois.length * 0.10));
          top1Share = (positiveRois.slice(0, top1Count).reduce((sum, val) => sum + val, 0) / sumPos) * 100.0;
          top5Share = (positiveRois.slice(0, top5Count).reduce((sum, val) => sum + val, 0) / sumPos) * 100.0;
          top10Share = (positiveRois.slice(0, top10Count).reduce((sum, val) => sum + val, 0) / sumPos) * 100.0;
        }

        // Expected Shortfall (CVaR)
        const worst5Count = Math.max(1, Math.floor(sortedRois.length * 0.05));
        const worst1Count = Math.max(1, Math.floor(sortedRois.length * 0.01));
        const cvar95 = sortedRois.length > 0 ? sortedRois.slice(0, worst5Count).reduce((sum, val) => sum + val, 0) / worst5Count : 0.0;
        const cvar99 = sortedRois.length > 0 ? sortedRois.slice(0, worst1Count).reduce((sum, val) => sum + val, 0) / worst1Count : 0.0;

        return {
          trades,
          winRate,
          expectancy,
          profitFactor: isNaN(profitFactor) ? 1.0 : profitFactor,
          maxDd,
          p2_5,
          p97_5,
          daysActive,
          p25,
          medianRoi,
          p75,
          p90,
          p95,
          p99,
          avgWin,
          medianWin,
          p75Win,
          p90Win,
          top1Share,
          top5Share,
          top10Share,
          cvar95,
          cvar99
        };
      };

      const baselineStats = getStats(activeAlerts);
      statsMap.set('Baseline', baselineStats);

      for (const config of configs) {
        const configAlerts = shadowAlerts.filter(a => a.shadowConfiguration === config);
        const stats = getStats(configAlerts);
        statsMap.set(config, stats);
      }

      // Generate dashboard content
      let md = '';
      md += `# Dashboard de Rendimiento de Shadow Mode y Estado de Promoción\n\n`;
      md += `**Generado el**: ${new Date().toISOString()}\n`;
      md += `*Este reporte compara los resultados acumulados de las lógicas en modo sombra con producción activa y evalúa los criterios para su promoción de forma cuantitativa.*\n\n`;

      md += `## 1. Tabla Comparativa de Rendimiento\n\n`;
      md += `| Configuración | Descripción | Trades | Win Rate | Expectancy / Trade | Profit Factor | Max Drawdown | IC95% Bootstrap EV | Estado de Promoción |\n`;
      md += `| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |\n`;
      
      const formatRow = (name: string, desc: string, stats: any, isProd = false) => {
        const pfStr = stats.profitFactor.toFixed(2);
        const evStr = `${stats.expectancy.toFixed(2)}%`;
        const wrStr = `${stats.winRate.toFixed(1)}%`;
        const ddStr = `${stats.maxDd.toFixed(1)}%`;
        const ciStr = `[${stats.p2_5.toFixed(2)}%, ${stats.p97_5.toFixed(2)}%]`;
        
        let promoStatus = '⚠️ EXPERIMENTAL';
        if (isProd) promoStatus = '✅ **ACTIVO**';
        else if (name === 'D') promoStatus = '👻 **BASELINE**';
        else {
          // Check promotion
          const passesDays = stats.daysActive >= 14;
          const passesTrades = stats.trades >= 300;
          const passesExpectancy = stats.expectancy > baselineStats.expectancy;
          const passesPf = stats.profitFactor > 1.3;
          const passesCi = stats.p2_5 > 0;
          const passesDd = stats.maxDd < baselineStats.maxDd;
          
          if (passesDays && passesTrades && passesExpectancy && passesPf && passesCi && passesDd) {
            promoStatus = '🚀 **APROBADO**';
          } else {
            const fails: string[] = [];
            if (!passesDays) fails.push(`días (${stats.daysActive}/14)`);
            if (!passesTrades) fails.push(`trades (${stats.trades}/300)`);
            if (!passesExpectancy) fails.push('Expectancy');
            if (!passesPf) fails.push('PF');
            if (!passesCi) fails.push('IC95%');
            if (!passesDd) fails.push('Drawdown');
            promoStatus = `❌ RECHAZADO (${fails.join(', ')})`;
          }
        }

        return `| **${name}** | ${desc} | ${stats.trades} | ${wrStr} | ${evStr} | ${pfStr} | ${ddStr} | ${ciStr} | ${promoStatus} |\n`;
      };

      md += formatRow('Producción (Active)', 'Baseline de producción activo en tiempo real', baselineStats, true);
      md += formatRow('Sombra A', 'Agresiva Clásica (45s, 1.5 SOL, 0.35 mom, Classic)', statsMap.get('A'));
      md += formatRow('Sombra B', 'Moderada Clásica (90s, 2.5 SOL, 0.35 mom, Classic)', statsMap.get('B'));
      md += formatRow('Sombra C1', 'Candidato Clásico (75s, 1.5 SOL, 0.20 mom, Classic)', statsMap.get('C1'));
      md += formatRow('Sombra C2', 'Candidato Orgánico (75s, 1.5 SOL, 0.20 mom, Organic)', statsMap.get('C2'));
      md += formatRow('Sombra D', 'Baseline Sombra (180s, 5.0 SOL, 0.35 mom, Classic)', statsMap.get('D'));
      md += `\n`;

      md += `## 2. Evaluación Detallada de Criterios de Promoción\n\n`;

      const formatDetail = (name: string, title: string, stats: any) => {
        const passesDays = stats.daysActive >= 14;
        const passesTrades = stats.trades >= 300;
        const passesExpectancy = stats.expectancy > baselineStats.expectancy;
        const passesPf = stats.profitFactor > 1.3;
        const passesCi = stats.p2_5 > 0;
        const passesDd = stats.maxDd < baselineStats.maxDd;

        let detail = `### ${title}\n`;
        detail += `- [${passesDays ? 'x' : ' '}] Tiempo mínimo (14 días): ${stats.daysActive} días transcurridos\n`;
        detail += `- [${passesTrades ? 'x' : ' '}] Mínimo de trades (300): ${stats.trades} / 300\n`;
        detail += `- [${passesExpectancy ? 'x' : ' '}] Expectancy > Baseline (${stats.expectancy.toFixed(2)}% > ${baselineStats.expectancy.toFixed(2)}%)\n`;
        detail += `- [${passesPf ? 'x' : ' '}] Profit Factor > 1.3 (${stats.profitFactor.toFixed(2)} > 1.3)\n`;
        detail += `- [${passesCi ? 'x' : ' '}] IC95% EV > 0 (Límite inferior: ${stats.p2_5.toFixed(2)}%)\n`;
        detail += `- [${passesDd ? 'x' : ' '}] Max Drawdown < Baseline (${stats.maxDd.toFixed(1)}% < ${baselineStats.maxDd.toFixed(1)}%)\n`;
        detail += `- **Distribución Global ROIs**: P25: **${stats.p25.toFixed(1)}%** | Mediana: **${stats.medianRoi.toFixed(1)}%** | P75: **${stats.p75.toFixed(1)}%** | P90: **${stats.p90.toFixed(1)}%** | P95: **${stats.p95.toFixed(1)}%** | P99: **${stats.p99.toFixed(1)}%**\n`;
        detail += `- **Distribución de Ganadores**: Avg Win: **${stats.avgWin.toFixed(1)}%** | Mediana Win: **${stats.medianWin.toFixed(1)}%** | P75 Win: **${stats.p75Win.toFixed(1)}%** | P90 Win: **${stats.p90Win.toFixed(1)}%**\n`;
        detail += `- **Concentración de Retorno**: Top 1% contribuye al **${stats.top1Share.toFixed(1)}%** | Top 5%: **${stats.top5Share.toFixed(1)}%** | Top 10%: **${stats.top10Share.toFixed(1)}%** del beneficio total.\n`;
        detail += `- **Métricas de Riesgo de Cola**: CVaR95 (Expected Shortfall): **${stats.cvar95.toFixed(2)}%** | CVaR99: **${stats.cvar99.toFixed(2)}%**\n\n`;
        return detail;
      };

      md += formatDetail('C1', 'Sombra C1 (Candidato Clásico)', statsMap.get('C1'));
      md += formatDetail('C2', 'Sombra C2 (Candidato Orgánico)', statsMap.get('C2'));

      md += `> [!NOTE]\n`;
      md += `> **Metodología de Drawdown**: El Max Drawdown se calcula sobre una cartera sintética con riesgo fijo de 1 unidad por operación. No representa el drawdown real de una estrategia con capital variable ni reinversión compuesta.\n\n`;

      // Write to reports directory
      const reportsDir = path.join(__dirname, '../../reports');
      if (!fs.existsSync(reportsDir)) {
        fs.mkdirSync(reportsDir, { recursive: true });
      }
      const dashboardPath = path.join(reportsDir, 'shadow_dashboard.md');
      fs.writeFileSync(dashboardPath, md, 'utf-8');
      logger.info(`[ANALYTICS_CRON] Shadow dashboard report written to: ${dashboardPath}`);
    } catch (err: any) {
      logger.error(`[ANALYTICS_CRON] Failed to generate shadow dashboard: ${err.message}`);
    }
  }
}

export const analyticsCron = new AnalyticsCron();
