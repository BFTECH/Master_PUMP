import v8 from 'v8';
import { logger } from './logger';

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

    logger.info(`[MEMORY_MONITOR] [${serviceName}] rss: ${rssMB}MB | heapUsed: ${heapUsedMB}MB / ${limitMB}MB (${(heapUsedRatio * 100).toFixed(1)}%) | heapTotal: ${heapTotalMB}MB | external: ${externalMB}MB | arrayBuffers: ${arrayBuffersMB}MB${activeTimersStr}`);
    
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
