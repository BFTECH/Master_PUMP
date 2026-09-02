import cron from 'node-cron';
import FomoIdentity from '../models/FomoIdentity';
import SignalSourceModeConfig from '../models/SignalSourceModeConfig';
import { selectQualifiedTopTraders } from '../engines/smartMoney/liveReputation';
import { logger } from '../shared/logger';

export class TopTradersAutoCalibrationCron {
  private isRunning = false;

  public start() {
    // Programar ejecución cada hora (al minuto 0: 01:00, 02:00, 03:00...)
    cron.schedule('0 * * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      try {
        await this.calibrateTopTraders();
      } catch (error: any) {
        logger.error('[TOP_TRADERS_CALIBRATION] Error during auto-calibration:', error.message);
      } finally {
        this.isRunning = false;
      }
    });

    // Ejecutar calibración inicial al arrancar el proceso
    this.calibrateTopTraders().catch((err) => {
      logger.error('[TOP_TRADERS_CALIBRATION] Initial calibration error:', err.message);
    });

    logger.info('[TOP_TRADERS_CALIBRATION] Top Traders Auto Calibration Cron initialized (runs hourly).');
  }

  /**
   * Audita la base de datos y calibra la lista de Top Traders.
   * Criterio HONESTO (compartido con la reputación — liveReputation.ts):
   *   winsLive >= 4, lossesLive === 0, winRateLive ~= 100% + guardia de datos
   *   (evaluatedBuys >= minTradesForTrusted y cobertura >= 30%).
   * Capacidad: hasta 20 traders (o los que cumplan estrictamente — nunca rellena
   * con wallets sin probar).
   */
  public async calibrateTopTraders(): Promise<string[]> {
    logger.info('[TOP_TRADERS_CALIBRATION] Calibrating Top Traders (honest live criterion: >= 4 live wins, 0 live losses, ~100% live WR, coverage >= 30%)...');

    // 1. Identidades activas en FOMO (los top traders deben tener identidad verificada).
    const activeIdentities = await FomoIdentity.find({ isActive: true }).select('handle').lean();
    const identityHandles = new Set(
      activeIdentities.map((id: any) => String(id.handle).toLowerCase().replace(/^@+/, '').trim())
    );

    // 2. Selección con el criterio live + guardia (misma fuente que la reputación).
    const selected = await selectQualifiedTopTraders(identityHandles, 20);
    const selectedHandles = selected.map((s) => s.handle);

    // 3. Comparar con la configuración actual
    const currentDoc = await SignalSourceModeConfig.findOne({ key: 'signal_source_mode' }).lean();
    const currentTop = (currentDoc?.topTraders || []).map((h: string) => String(h).toLowerCase().replace(/^@+/, '').trim());

    const hasChanged =
      selectedHandles.length !== currentTop.length ||
      selectedHandles.some((h: string, i: number) => h !== currentTop[i]);

    if (hasChanged) {
      await SignalSourceModeConfig.updateOne(
        { key: 'signal_source_mode' },
        {
          $set: {
            topTraders: selectedHandles,
            updatedBy: 'auto_calibration_hourly_cron',
            updatedAt: new Date(),
          },
        },
        { upsert: true }
      );

      logger.info(
        `[TOP_TRADERS_CALIBRATION] Updated Top Traders: ${selectedHandles.length} qualified traders [${selectedHandles.join(', ')}]`
      );
    } else {
      logger.info(
        `[TOP_TRADERS_CALIBRATION] Top Traders unchanged (${selectedHandles.length} qualified traders).`
      );
    }

    return selectedHandles;
  }
}

export const topTradersAutoCalibrationCron = new TopTradersAutoCalibrationCron();
