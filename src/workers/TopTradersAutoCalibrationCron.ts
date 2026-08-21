import cron from 'node-cron';
import FomoIdentity from '../models/FomoIdentity';
import SignalSourceModeConfig from '../models/SignalSourceModeConfig';
import SmartWallet from '../models/SmartWallet';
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
   * Audita la base de datos y calibra la lista de Top Traders
   * Umbral estricto: wins >= 4, losses === 0, winRate === 1.0 (100% puro)
   * Capacidad: hasta 20 traders (o los que cumplan estrictamente: 16, 17, 18...)
   */
  public async calibrateTopTraders(): Promise<string[]> {
    logger.info('[TOP_TRADERS_CALIBRATION] Calibrating Top Traders (strict threshold: >= 4 wins, 0 losses, 100% WR)...');

    // 1. Identidades activas en FOMO
    const activeIdentities = await FomoIdentity.find({ isActive: true }).select('handle').lean();
    const identityHandles = new Set(
      activeIdentities.map((id: any) => String(id.handle).toLowerCase().replace(/^@+/, '').trim())
    );

    // 2. Consultar SmartWallets que cumplan estrictamente >= 4 victorias y 0 derrotas
    const qualifiedWallets = await SmartWallet.find({
      winRate: { $gte: 0.999 },
      losses: 0,
      wins: { $gte: 4 },
    })
      .sort({ wins: -1, avgROI: -1 })
      .lean();

    const selectedHandles = qualifiedWallets
      .map((sw: any) => String(sw.fomoHandle || '').toLowerCase().replace(/^@+/, '').trim())
      .filter((h: string) => h && identityHandles.has(h))
      .slice(0, 20);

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
