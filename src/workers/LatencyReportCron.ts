import cron from 'node-cron';
import { execFile } from 'child_process';
import path from 'path';
import { Telegram } from 'telegraf';
import { config } from '../shared/config';
import { logger } from '../shared/logger';

/**
 * LatencyReportCron — resumen diario de la latencia end-to-end del pipeline FOMO
 * al admin, para no tener que ejecutar el reporte a mano.
 *
 * Reutiliza `scripts/fomo-latency-report.js` (única fuente de la medición, la
 * misma que se ejecuta a mano con --hours) y solo formatea su salida JSON en un
 * mensaje compacto. La medición en sí corre en un subproceso porque ese script ya
 * abre su propia conexión a Mongo y así no se duplica la lógica de percentiles.
 *
 * Cadena medida: swap.createdAt → detectedAt (poll) → ingestedAt (DB) →
 * feedSignaledAt (decisión BUY) → FomofirstBuy (señal canónica).
 *
 * Programa configurable con LATENCY_REPORT_CRON (node-cron); por defecto 09:00 UTC.
 */

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'fomo-latency-report.js');
const WINDOW_HOURS = process.env.LATENCY_REPORT_HOURS || '24';

interface StageStats {
  n: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

interface Digest {
  windowHours: number;
  totalEvents: number;
  coverage: {
    withDetect: number;
    withProbe: number;
    withSignal: number;
    backfill: number;
    nonSolana: number;
    signalsMatched: number;
    feedCandidates: number;
    identityCacheEntries: number;
  };
  groups: Record<string, Record<string, StageStats>>;
  worst: Array<{ handle: string; n: number; p50: number | null; p95: number | null }>;
}

/** Corre el reporte y devuelve su JSON parseado (null si falla). */
export function runLatencyReport(): Promise<Digest | null> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, '--hours', WINDOW_HOURS, '--json'],
      { cwd: path.join(__dirname, '..', '..'), timeout: 180000, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          logger.error(`[LATENCY_REPORT] report run failed: ${err.message} ${String(stderr).slice(0, 200)}`);
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(stdout) as Digest);
        } catch (e: any) {
          logger.error(`[LATENCY_REPORT] cannot parse report output: ${e.message}`);
          resolve(null);
        }
      }
    );
  });
}

const secs = (ms: number | null | undefined): string =>
  ms === null || ms === undefined ? '—' : (ms / 1000) < 10 ? (ms / 1000).toFixed(1) + 's' : Math.round(ms / 1000) + 's';

const line = (label: string, s?: StageStats): string =>
  !s || s.n === 0 ? `  ${label}: sin datos` : `  ${label}: p50 ${secs(s.p50)} · p95 ${secs(s.p95)} · p99 ${secs(s.p99)} · max ${secs(s.max)}  <i>(n=${s.n})</i>`;

/** Formatea el JSON del reporte en el mensaje diario para el admin. */
export function formatDigest(d: Digest): string {
  const total = d.coverage.withDetect + d.coverage.backfill; // eventos con sonda
  const normal = d.groups['flujo:normal'] || {};
  const totalG = d.groups['TOTAL'] || {};
  const hot = d.groups['capa:hot'] || {};
  const warm = d.groups['capa:warm'] || {};
  const cold = d.groups['capa:cold'] || {};

  // La conclusión clave: si detect ≈ ingest, el tramo scraper→DB no aporta nada
  // y todo el retardo es el intervalo de polling (el dial que se puede ajustar).
  let conclusion = 'Sin eventos en flujo normal en la ventana.';
  if (normal.detect && normal.detect.n > 0 && normal.ingest) {
    const same = normal.ingest.p95 && normal.detect.p95
      ? Math.abs(normal.detect.p95 - normal.ingest.p95) / normal.detect.p95 < 0.1
      : false;
    conclusion = same
      ? 'detect ≈ ingest ⇒ el tramo scraper→DB aporta ~0 s: <b>todo el retardo es el intervalo de polling</b>.'
      : `El tramo scraper→DB aporta p95 ${secs(normal.ingest.p95)}; el resto es intervalo de polling.`;
  }

  const worst = d.worst.slice(0, 5).map((w) => `  @${w.handle}: p95 ${secs(w.p95)}`).join('\n');

  return (
    `📊 <b>Latencia del pipeline FOMO</b> — últimas ${d.windowHours} h\n\n` +
    `Eventos: ${d.totalEvents} · con sonda: ${total} (${d.totalEvents ? Math.round((total / d.totalEvents) * 100) : 0}%)\n` +
    `Backfill: ${d.coverage.backfill} · no-Solana: ${d.coverage.nonSolana}\n` +
    `Señales canónicas enganchadas: ${d.coverage.signalsMatched}/${d.coverage.feedCandidates}\n\n` +
    `<b>FLUJO NORMAL (trade → señal)</b>\n` +
    `${line('detección', normal.detect)}\n` +
    `${line('ingesta', normal.ingest)}\n` +
    `${line('consumo feed', normal.consume)}\n` +
    `${line('señal canónica', normal.signal)}\n\n` +
    `<b>POR CAPA DE POLLING (detección)</b>\n` +
    `${line('HOT ', hot.detect)}\n` +
    `${line('WARM', warm.detect)}\n` +
    `${line('COLD', cold.detect)}\n\n` +
    `<b>CONSUMO DEL FEED (todos)</b>\n` +
    `${line('consume', totalG.consume)}\n\n` +
    (worst ? `<b>Peores handles (p95)</b>\n${worst}\n\n` : '') +
    `🔎 ${conclusion}\n\n` +
    `<i>Caché de identidad: ${d.coverage.identityCacheEntries} handles</i>\n` +
    `<i>Detalle completo: node scripts/fomo-latency-report.js --hours ${d.windowHours}</i>`
  );
}

class LatencyReportCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;

  constructor() {
    if (config.telegramToken) this.telegramClient = new Telegram(config.telegramToken);
    else logger.warn('[LATENCY_REPORT] TELEGRAM_TOKEN missing. Daily latency digest disabled.');
  }

  public start(): void {
    const schedule = process.env.LATENCY_REPORT_CRON || '0 9 * * *'; // 09:00 UTC
    cron.schedule(schedule, async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      try {
        await this.send();
      } catch (err: any) {
        logger.error(`[LATENCY_REPORT] error: ${err.message}`);
      } finally {
        this.isRunning = false;
      }
    });
    logger.info(`[LATENCY_REPORT] initialized (daily latency digest, schedule "${schedule}").`);
  }

  public async send(): Promise<boolean> {
    const adminId = config.masterAdminId;
    if (!adminId || !this.telegramClient) {
      logger.warn('[LATENCY_REPORT] no admin id or telegram client — digest not sent');
      return false;
    }
    const digest = await runLatencyReport();
    const message = digest
      ? formatDigest(digest)
      : `⚠️ <b>Latencia del pipeline FOMO</b>\n\nNo se pudo generar el reporte (falló la ejecución de scripts/fomo-latency-report.js).\n` +
        `Ejecutarlo a mano: <code>node scripts/fomo-latency-report.js --hours 24</code>`;
    try {
      await this.telegramClient.sendMessage(adminId, message, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
      logger.info(`[LATENCY_REPORT] daily digest sent to ${adminId}`);
      return true;
    } catch (err: any) {
      logger.error(`[LATENCY_REPORT] send error: ${err.message}`);
      return false;
    }
  }
}

export const latencyReportCron = new LatencyReportCron();
