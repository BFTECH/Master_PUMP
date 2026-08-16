import cron from 'node-cron';
import fs from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { Telegram } from 'telegraf';
import { getSystemConfig } from '../models/SystemConfig';
import { config } from '../shared/config';
import { logger } from '../shared/logger';

const execFileAsync = promisify(execFile);

const APP_NAME = 'fomo-resolver-api';
const CHECK_CRON = '*/5 * * * *';
const RE_ALERT_MS = 60 * 60 * 1000; // re-alert hourly while bad

// max_memory_restart is 160MB; heap was raised to 128MB after the OOM fixes,
// so warn when VmHWM approaches the ceiling (WARN) or gets dangerously close (CRIT).
const WARN_MB = 128;
const CRIT_MB = 145;

interface ProcMem {
  rssKb: number;
  hwmKb: number;
}

interface Pm2App {
  name?: string;
  status?: string;
  pid?: number;
  restart_time?: number;
  pm2_env?: {
    status?: string;
    restart_time?: number;
    pm_uptime?: number;
  };
  monit?: { memory?: number };
}

/**
 * ResolverApiHealthCron — watches the fomo-resolver-api process (standalone_fomo_api.js,
 * port 3005) and sends a Telegram alert when it restarts repeatedly (OOM signature),
 * its heap peak (VmHWM) gets close to the restart ceiling, or the process goes down.
 *
 * Reads PM2's jlist + /proc/<pid>/status, so it must run on the same host as PM2.
 * Runs every 5 minutes inside the `pulse-crons` process.
 */
class ResolverApiHealthCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;
  private lastState: 'healthy' | 'warn' | 'critical' | 'down' | 'unknown' = 'unknown';
  private lastAlertAt = 0;
  private lastRestarts = 0;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[RESOLVER_HEALTH] TELEGRAM_TOKEN is missing. Resolver alerts disabled.');
    }
  }

  public start(): void {
    cron.schedule(CHECK_CRON, async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      try {
        await this.check();
      } catch (err: any) {
        logger.error(`[RESOLVER_HEALTH] check error: ${err.message}`);
      } finally {
        this.isRunning = false;
      }
    });
    logger.info('[RESOLVER_HEALTH] initialized (runs every 5 mins).');
  }

  private async fetchPm2(): Promise<Pm2App | null> {
    try {
      const { stdout } = await execFileAsync('pm2', ['jlist'], {
        timeout: 10000,
        maxBuffer: 8 * 1024 * 1024,
      });
      const list = JSON.parse(stdout) as Pm2App[];
      return list.find((a) => a?.name === APP_NAME) || null;
    } catch (err: any) {
      logger.error(`[RESOLVER_HEALTH] pm2 jlist error: ${err.message}`);
      return null;
    }
  }

  private async readProcMem(pid: number): Promise<ProcMem | null> {
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const rss = /^VmRSS:\s+(\d+) kB$/m.exec(status);
      const hwm = /^VmHWM:\s+(\d+) kB$/m.exec(status);
      if (!rss || !hwm) return null;
      return { rssKb: parseInt(rss[1], 10), hwmKb: parseInt(hwm[1], 10) };
    } catch {
      return null; // pid vanished (restarted between jlist and read) — fine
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
      logger.error(`[RESOLVER_HEALTH] send error: ${err.message}`);
    }
  }

  private async check(): Promise<void> {
    const app = await this.fetchPm2();

    let state: 'healthy' | 'warn' | 'critical' | 'down' | 'unknown' = 'unknown';
    let reason = '';
    let mem: ProcMem | null = null;

    // `status`/`restart_time` live under pm2_env in some PM2 versions and at the
    // top level in others — read both.
    const status = app?.pm2_env?.status || app?.status;
    const restarts = app?.pm2_env?.restart_time ?? app?.restart_time ?? 0;

    if (!app) {
      state = 'down';
      reason = 'proceso no existe en PM2';
    } else if (status && status !== 'online') {
      state = 'down';
      reason = `estado PM2 = ${status}`;
    } else if (typeof app.pid === 'number') {
      mem = await this.readProcMem(app.pid);
      const hwmMb = mem ? mem.hwmKb / 1024 : null;
      if (hwmMb !== null && hwmMb >= CRIT_MB) {
        state = 'critical';
        reason = `VmHWM ${hwmMb.toFixed(0)} MB ≥ ${CRIT_MB} MB (max_memory_restart=160M)`;
      } else if (hwmMb !== null && hwmMb >= WARN_MB) {
        state = 'warn';
        reason = `VmHWM ${hwmMb.toFixed(0)} MB ≥ ${WARN_MB} MB`;
      } else {
        state = 'healthy';
      }
    } else {
      state = 'healthy'; // online but pid unknown — treat as healthy, log only
    }

    const newRestarts = this.lastRestarts ? Math.max(0, restarts - this.lastRestarts) : 0;
    this.lastRestarts = restarts;

    const uptimeMin = app?.pm2_env?.pm_uptime
      ? Math.round((Date.now() - app.pm2_env.pm_uptime) / 60000)
      : null;
    const now = Date.now();
    const hwmMb = mem ? mem.hwmKb / 1024 : null;
    const rssMb = mem ? mem.rssKb / 1024 : null;

    logger.info(
      `[RESOLVER_HEALTH] status=${state} reason="${reason}" VmHWM=${hwmMb !== null ? hwmMb.toFixed(0) : '?'}MB ` +
      `VmRSS=${rssMb !== null ? rssMb.toFixed(0) : '?'}MB restarts=${restarts} uptimeMin=${uptimeMin !== null ? uptimeMin : '?'}`
    );

    // A burst of restarts is usually the OOM crash signature — flag it even if
    // the process recovered by the time we look.
    const restartBurst = newRestarts >= 3;

    const actualState: typeof state = restartBurst && state === 'healthy' ? 'warn' : state;
    const reasonSuffix = restartBurst ? ` (${newRestarts} reinicios desde el último chequeo)` : '';

    const changed = actualState !== this.lastState;
    const shouldRealert = actualState !== 'healthy' && now - this.lastAlertAt > RE_ALERT_MS;

    if (actualState === 'healthy') {
      if (changed && this.lastState !== 'healthy') {
        await this.send(
          `✅ <b>fomo-resolver-api RECUPERADO</b>\n\n` +
            `VmHWM: ${hwmMb !== null ? `${hwmMb.toFixed(0)} MB` : '?'} · VmRSS: ${rssMb !== null ? `${rssMb.toFixed(0)} MB` : '?'}\n` +
            `Reinicios totales: ${restarts} · Uptime: ${uptimeMin !== null ? `${uptimeMin} min` : '?'}`
        );
        this.lastAlertAt = Date.now();
      }
    } else if (changed || shouldRealert) {
      await this.send(
        `⚠️ <b>fomo-resolver-api DEGRADADO</b>\n\n` +
          `Motivo: ${reason}${reasonSuffix}\n` +
          `VmHWM: ${hwmMb !== null ? `${hwmMb.toFixed(0)} MB` : '?'} · VmRSS: ${rssMb !== null ? `${rssMb.toFixed(0)} MB` : '?'}\n` +
          `Heap: 128 MB · max_memory_restart: 160 MB\n` +
          `Reinicios: ${restarts} · Uptime: ${uptimeMin !== null ? `${uptimeMin} min` : '?'}\n\n` +
          `Revisar \`pm2 logs fomo-resolver-api\` (si reinicia → posible OOM de la cache GT).`
      );
      this.lastAlertAt = Date.now();
    }

    this.lastState = actualState;
  }
}

export const resolverApiHealthCron = new ResolverApiHealthCron();