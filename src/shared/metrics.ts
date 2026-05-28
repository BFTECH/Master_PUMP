import { logger } from './logger';

export class MetricsCollector {
  private static eventsProcessed = 0;
  private static tokensAnalyzed = 0;
  private static tokensDiscarded = 0;
  private static pipelineLatencies: number[] = [];
  private static errorsByModule: Record<string, number> = {};
  
  private static intervalId: NodeJS.Timeout | null = null;

  public static incrementEvents() {
    this.eventsProcessed++;
  }

  public static incrementTokensAnalyzed() {
    this.tokensAnalyzed++;
  }

  public static incrementTokensDiscarded() {
    this.tokensDiscarded++;
  }

  public static recordLatency(ms: number) {
    this.pipelineLatencies.push(ms);
    // Keep a rolling window of the last 100 latencies
    if (this.pipelineLatencies.length > 100) {
      this.pipelineLatencies.shift();
    }
  }

  public static incrementError(moduleName: string) {
    this.errorsByModule[moduleName] = (this.errorsByModule[moduleName] || 0) + 1;
  }

  public static startReporting(intervalMs = 60000) {
    if (this.intervalId) return;

    this.intervalId = setInterval(() => {
      this.report();
    }, intervalMs);
  }

  public static stopReporting() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  private static report() {
    const avgLatency = this.pipelineLatencies.length > 0
      ? this.pipelineLatencies.reduce((a, b) => a + b, 0) / this.pipelineLatencies.length
      : 0;

    logger.info('--- SYSTEM METRICS DUMP ---', {
      eventsProcessedPerMin: this.eventsProcessed,
      tokensAnalyzed: this.tokensAnalyzed,
      tokensDiscarded: this.tokensDiscarded,
      avgPipelineLatencyMs: avgLatency.toFixed(2),
      errorsByModule: this.errorsByModule
    });

    // Reset periodic counters
    this.eventsProcessed = 0;
  }

  public static getSnapshot() {
    const avgLatency = this.pipelineLatencies.length > 0
      ? this.pipelineLatencies.reduce((a, b) => a + b, 0) / this.pipelineLatencies.length
      : 0;

    return {
      tokensAnalyzed: this.tokensAnalyzed,
      tokensDiscarded: this.tokensDiscarded,
      avgPipelineLatencyMs: avgLatency,
      errorsByModule: { ...this.errorsByModule }
    };
  }
}
