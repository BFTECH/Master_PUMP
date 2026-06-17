import { logger } from '../shared/logger';

/**
 * ObservabilityCron — DESACTIVADO
 *
 * El reporte horario de observabilidad en caliente ha sido desactivado.
 * La clase se conserva para no romper imports externos.
 */
export class ObservabilityCron {
  public start() {
    logger.info('[OBSERVABILITY_CRON] Observability cron is DISABLED. No reports will be sent.');
  }

  public async runReport(): Promise<void> {
    // Desactivado — no enviar reporte.
  }
}

export const observabilityCron = new ObservabilityCron();
