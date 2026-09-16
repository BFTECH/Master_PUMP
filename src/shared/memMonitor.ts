import fs from 'fs';
import v8 from 'v8';
import { logger } from './logger';

/**
 * RSS and its PEAK from /proc (Linux).
 *
 * `process.memoryUsage().rss` is a snapshot, and this monitor samples once a
 * minute — but `max_memory_restart` fires on a SPIKE between samples. Measured on
 * pulse-fomo (2026-09-16): the log never showed more than 162MB while a 15s
 * external sampler caught 186MB and VmHWM 192.1MB, i.e. the line that exists to
 * explain a recycle was blind to the very spike that caused it. VmHWM is the
 * high-water mark the kernel keeps, so one sample a minute is enough to see the
 * peak.
 */
function readProcRss(): { rssMb: number; peakMb: number } | null {
  try {
    const status = fs.readFileSync('/proc/self/status', 'utf8');
    const grab = (key: string): number => {
      const m = status.match(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm'));
      return m ? parseInt(m[1], 10) / 1024 : 0;
    };
    return { rssMb: grab('VmRSS'), peakMb: grab('VmHWM') };
  } catch {
    return null; // not Linux, or /proc not readable
  }
}

export function startMemoryMonitoring(serviceName: string, intervalMs = 60000): NodeJS.Timeout {
  return setInterval(() => {
    const mem = process.memoryUsage();
    const stats = v8.getHeapStatistics();
    const heapLimit = stats.heap_size_limit;
    const heapUsedRatio = mem.heapUsed / heapLimit;
    
    const rssMB = (mem.rss / 1024 / 1024).toFixed(1);
    const heapUsedMB = (mem.heapUsed / 1024 / 1024).toFixed(1);
    const heapTotalMB = (mem.heapTotal / 1024 / 1024).toFixed(1);
    const externalMB = (mem.external / 1024 / 1024).toFixed(1);
    const arrayBuffersMB = ((mem.arrayBuffers || 0) / 1024 / 1024).toFixed(1);
    const limitMB = (heapLimit / 1024 / 1024).toFixed(1);
    
    let activeTimersStr = '';
    try {
      const { PollingScheduler } = require('../engines/pollingScheduler/PollingScheduler');
      activeTimersStr = ` | activeTimers: ${PollingScheduler.getActiveCount()}`;
    } catch (e) {}

    const proc = readProcRss();
    const peakStr = proc ? ` | peak(HWM): ${proc.peakMb.toFixed(1)}MB` : '';

    logger.info(`[MEMORY_MONITOR] [${serviceName}] rss: ${rssMB}MB | heapUsed: ${heapUsedMB}MB / ${limitMB}MB (${(heapUsedRatio * 100).toFixed(1)}%) | heapTotal: ${heapTotalMB}MB | external: ${externalMB}MB | arrayBuffers: ${arrayBuffersMB}MB${peakStr}${activeTimersStr}`);
    
    // Force GC when heap pressure is high (requires --expose-gc)
    if (heapUsedRatio > 0.75 && typeof global.gc === 'function') {
      const before = mem.heapUsed;
      const gcStart = Date.now();
      global.gc();
      const gcMs = Date.now() - gcStart;
      const after = process.memoryUsage().heapUsed;
      const freedMB = ((before - after) / 1024 / 1024).toFixed(1);
      logger.info(`[MEMORY_MONITOR] [${serviceName}] Forced GC: freed ${freedMB}MB in ${gcMs}ms (${((before-after)/before*100).toFixed(1)}% of heapUsed)`);
    }

    if (heapUsedRatio > 0.95) {
      logger.error(`[MEMORY_MONITOR] [${serviceName}] CRITICAL: Heap usage is at ${(heapUsedRatio * 100).toFixed(1)}%! Near OOM limit!`);
      // Aggressive double-GC at critical level
      if (typeof global.gc === 'function') {
        global.gc();
        setTimeout(() => { if (typeof global.gc === 'function') global.gc(); }, 100);
      }
    } else if (heapUsedRatio > 0.85) {
      logger.warn(`[MEMORY_MONITOR] [${serviceName}] WARNING: Heap usage is at ${(heapUsedRatio * 100).toFixed(1)}%`);
    }
  }, intervalMs);
}
