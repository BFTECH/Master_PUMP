import cron from 'node-cron';
import Alert from '../models/Alert';
import Token from '../models/Token';
import Trade from '../models/Trade';
import { DefiLlamaStub } from '../providers/DefiLlamaStub';
import { logger } from '../shared/logger';

export class RoiTrackerCron {
  private isRunning = false;

  public start() {
    // Run every 15 minutes
    cron.schedule('*/15 * * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      logger.info('[ROI_TRACKER] Starting ROI update cycle...');

      try {
        await this.processSnapshots();
      } catch (error: any) {
        logger.error('[ROI_TRACKER] Error during ROI update:', error.message);
      } finally {
        this.isRunning = false;
        logger.info('[ROI_TRACKER] ROI update cycle finished.');
      }
    });

    logger.info('[ROI_TRACKER] Cron job initialized (runs every 15 mins).');
  }

  private async processSnapshots() {
    const now = Date.now();
    const oneHourMs = 60 * 60 * 1000;
    const sixHoursMs = 6 * oneHourMs;
    const twentyFourHoursMs = 24 * oneHourMs;

    // Find up to 50 alerts that are pending at least one ROI snapshot
    const alerts = await Alert.find({
      $or: [
        { 'roiSnapshots.roi1h': { $exists: false }, createdAt: { $lte: new Date(now - oneHourMs) } },
        { 'roiSnapshots.roi6h': { $exists: false }, createdAt: { $lte: new Date(now - sixHoursMs) } },
        { 'roiSnapshots.roi24h': { $exists: false }, createdAt: { $lte: new Date(now - twentyFourHoursMs) } }
      ]
    }).limit(50);

    if (alerts.length === 0) {
      logger.debug('[ROI_TRACKER] No alerts pending ROI update.');
      return;
    }

    logger.info(`[ROI_TRACKER] Updating ROI for ${alerts.length} alerts...`);

    // Fetch SOL Price from stub to calculate historical marketcaps
    let solPriceUsd = 150;
    try {
      const conditions = await DefiLlamaStub.getMarketConditions();
      if (conditions && conditions.solPriceUsd) {
        solPriceUsd = conditions.solPriceUsd;
      }
    } catch (e: any) {
      logger.warn(`[ROI_TRACKER] Failed to get SOL price from DefiLlamaStub, using fallback $150: ${e.message}`);
    }

    for (const alert of alerts) {
      try {
        const ageMs = now - alert.createdAt.getTime();
        let changed = false;

        if (!alert.roiSnapshots) {
          alert.roiSnapshots = {};
        }

        const initialMc = alert.marketcapAtAlert;
        if (!initialMc || initialMc <= 0) {
          logger.debug(`[ROI_TRACKER] Alert ${alert._id} for token ${alert.tokenMint} has invalid initial marketcap (${initialMc}), skipping.`);
          continue;
        }

        // Minimum marketcap floor: skip ROI calculation for tokens with tiny initial MC
        // to prevent extreme outlier percentages (e.g. $0.01 -> $100K = 999,999,900%)
        const MIN_MC_FOR_ROI = 500; // $500 USD minimum
        if (initialMc < MIN_MC_FOR_ROI) {
          logger.debug(`[ROI_TRACKER] Alert ${alert._id} for token ${alert.tokenMint} has MC below floor ($${initialMc} < $${MIN_MC_FOR_ROI}), skipping ROI.`);
          continue;
        }

        // Cap maximum ROI to prevent statistical distortion (100x = 10000%)
        const MAX_ROI_CAP = 10000;

        // Cache real-time MC per alert during this loop iteration to minimize API calls
        let currentMcRealTime = 0;
        const fetchRealTimeMc = async () => {
          if (currentMcRealTime > 0) return currentMcRealTime;
          try {
            const apiRes = await fetch(`https://frontend-api-v3.pump.fun/coins/${alert.tokenMint}`);
            if (apiRes.ok) {
              const data: any = await apiRes.json();
              if (data && typeof data.usd_market_cap === 'number') {
                currentMcRealTime = data.usd_market_cap;
                logger.debug(`[ROI_TRACKER] Fetched real-time MC for ${alert.tokenMint} from pump.fun: $${currentMcRealTime}`);
              }
            } else {
              logger.warn(`[ROI_TRACKER] Pump.fun API returned status ${apiRes.status} for ${alert.tokenMint}`);
            }
          } catch (apiErr: any) {
            logger.warn(`[ROI_TRACKER] Failed to fetch real-time marketcap from pump.fun for ${alert.tokenMint}: ${apiErr.message}`);
          }
          // Fallback to MongoDB token document
          if (!currentMcRealTime) {
            const token = await Token.findOne({ mint: alert.tokenMint }, { marketcap: 1 }).lean();
            if (token && token.marketcap) {
              currentMcRealTime = token.marketcap;
            }
          }
          return currentMcRealTime;
        };

        const calculateHistoricalMc = async (targetTime: Date) => {
          // Find the trade closest to the target time (the state of the pool at that time)
          const trade = await Trade.findOne({
            mint: alert.tokenMint,
            timestamp: { $lte: targetTime }
          }).sort({ timestamp: -1 });

          if (trade && trade.amountToken > 0) {
            const priceSol = trade.amountSol / trade.amountToken;
            const marketcapSol = priceSol * 1000000000;
            return marketcapSol * solPriceUsd;
          }
          return 0;
        };

        // 1h ROI Update
        if (alert.roiSnapshots.roi1h === undefined && ageMs >= oneHourMs) {
          // If we are within 30 minutes of the 1h mark, we use the real-time price. Otherwise, use historical.
          if (ageMs - oneHourMs < 30 * 60 * 1000) {
            const currentMc = await fetchRealTimeMc();
            if (currentMc > 0) {
              alert.roiSnapshots.roi1h = Math.min(MAX_ROI_CAP, ((currentMc - initialMc) / initialMc) * 100);
              changed = true;
              logger.info(`[ROI_TRACKER] Updated 1h ROI for ${alert.tokenMint} using real-time MC: ${alert.roiSnapshots.roi1h.toFixed(2)}%`);
            }
          } else {
            const histMc = await calculateHistoricalMc(new Date(alert.createdAt.getTime() + oneHourMs));
            if (histMc > 0) {
              alert.roiSnapshots.roi1h = Math.min(MAX_ROI_CAP, ((histMc - initialMc) / initialMc) * 100);
              changed = true;
              logger.info(`[ROI_TRACKER] Recovered 1h ROI for ${alert.tokenMint} using historical trade: ${alert.roiSnapshots.roi1h.toFixed(2)}%`);
            }
          }
        }

        // 6h ROI Update
        if (alert.roiSnapshots.roi6h === undefined && ageMs >= sixHoursMs) {
          // If we are within 30 minutes of the 6h mark, we use the real-time price. Otherwise, use historical.
          if (ageMs - sixHoursMs < 30 * 60 * 1000) {
            const currentMc = await fetchRealTimeMc();
            if (currentMc > 0) {
              alert.roiSnapshots.roi6h = Math.min(MAX_ROI_CAP, ((currentMc - initialMc) / initialMc) * 100);
              changed = true;
              logger.info(`[ROI_TRACKER] Updated 6h ROI for ${alert.tokenMint} using real-time MC: ${alert.roiSnapshots.roi6h.toFixed(2)}%`);
            }
          } else {
            const histMc = await calculateHistoricalMc(new Date(alert.createdAt.getTime() + sixHoursMs));
            if (histMc > 0) {
              alert.roiSnapshots.roi6h = Math.min(MAX_ROI_CAP, ((histMc - initialMc) / initialMc) * 100);
              changed = true;
              logger.info(`[ROI_TRACKER] Recovered 6h ROI for ${alert.tokenMint} using historical trade: ${alert.roiSnapshots.roi6h.toFixed(2)}%`);
            }
          }
        }

        // 24h ROI Update
        if (alert.roiSnapshots.roi24h === undefined && ageMs >= twentyFourHoursMs) {
          // If we are within 30 minutes of the 24h mark, we use the real-time price. Otherwise, use historical.
          if (ageMs - twentyFourHoursMs < 30 * 60 * 1000) {
            const currentMc = await fetchRealTimeMc();
            if (currentMc > 0) {
              alert.roiSnapshots.roi24h = Math.min(MAX_ROI_CAP, ((currentMc - initialMc) / initialMc) * 100);
              changed = true;
              logger.info(`[ROI_TRACKER] Updated 24h ROI for ${alert.tokenMint} using real-time MC: ${alert.roiSnapshots.roi24h.toFixed(2)}%`);
            }
          } else {
            const histMc = await calculateHistoricalMc(new Date(alert.createdAt.getTime() + twentyFourHoursMs));
            if (histMc > 0) {
              alert.roiSnapshots.roi24h = Math.min(MAX_ROI_CAP, ((histMc - initialMc) / initialMc) * 100);
              changed = true;
              logger.info(`[ROI_TRACKER] Recovered 24h ROI for ${alert.tokenMint} using historical trade: ${alert.roiSnapshots.roi24h.toFixed(2)}%`);
            }
          }
        }

        if (alert.roiSnapshots.roi24h !== undefined && alert.ttpObserved === undefined) {
          const r1h = alert.roiSnapshots.roi1h || 0;
          const r6h = alert.roiSnapshots.roi6h || 0;
          const r24h = alert.roiSnapshots.roi24h || 0;
          let ttpObs = 1.0;
          if (r6h > r1h && r6h >= r24h) {
            ttpObs = 6.0;
          } else if (r24h > r1h && r24h > r6h) {
            ttpObs = 24.0;
          }
          alert.ttpObserved = ttpObs;
          if (alert.ttpEstimated !== undefined) {
            alert.ttpError = Math.abs(alert.ttpEstimated - ttpObs);
          }
          if (alert.exitRoi !== undefined) {
            alert.efficiencyGain = alert.exitRoi > r24h ? (alert.exitRoi - r24h) : 0.0;
          }
          await this.backfillExecutionTrade(alert._id, r24h, alert.exitRoi);
          changed = true;
        }

        if (changed) {
          const r1h = alert.roiSnapshots.roi1h || 0;
          const r6h = alert.roiSnapshots.roi6h || 0;
          const r24h = alert.roiSnapshots.roi24h || 0;
          const peak = Math.max(0, r1h, r6h, r24h);
          
          let actual = 0;
          if (alert.roiSnapshots.roi24h !== undefined) {
            actual = alert.roiSnapshots.roi24h;
          } else if (alert.roiSnapshots.roi6h !== undefined) {
            actual = alert.roiSnapshots.roi6h;
          } else if (alert.roiSnapshots.roi1h !== undefined) {
            actual = alert.roiSnapshots.roi1h;
          }
          
          alert.peakRoi = peak;
          alert.actualRoi = actual;
          alert.expectedMoveCaptureRatio = peak > 0 ? actual / peak : 0.0;

          if (alert.roiSnapshots.roi24h !== undefined) {
            let ttpObs = 1.0;
            if (r6h > r1h && r6h >= r24h) {
              ttpObs = 6.0;
            } else if (r24h > r1h && r24h > r6h) {
              ttpObs = 24.0;
            }
            alert.ttpObserved = ttpObs;
            if (alert.ttpEstimated !== undefined) {
              alert.ttpError = Math.abs(alert.ttpEstimated - ttpObs);
            }
            if (alert.exitRoi !== undefined) {
              alert.efficiencyGain = alert.exitRoi > r24h ? (alert.exitRoi - r24h) : 0.0;
            }
            await this.backfillExecutionTrade(alert._id, r24h, alert.exitRoi);
          }

          await alert.save();

          // Sync ROI updates to FeatureSnapshot (Phase 2)
          try {
            const FeatureSnapshot = require('../models/FeatureSnapshot').default;
            await FeatureSnapshot.updateOne(
              { alertId: alert._id },
              {
                $set: {
                  roi1h: alert.roiSnapshots?.roi1h,
                  roi6h: alert.roiSnapshots?.roi6h,
                  roi24h: alert.roiSnapshots?.roi24h
                }
              }
            );
          } catch (snapshotErr: any) {
            logger.error(`[ROI_TRACKER] Failed to update FeatureSnapshot for alert ${alert._id}: ${snapshotErr.message}`);
          }

          // Trigger asynchronous wallet profile updates (Milestone V7B)
          if (alert.roiSnapshots.roi24h !== undefined) {
            try {
              let outcome: 'graduated' | 'dead' | 'rugged' = 'dead';
              if (r24h >= 20) {
                outcome = 'graduated';
              } else if (r24h <= -80) {
                outcome = 'rugged';
              }

              const uniqueBuyers = await Trade.distinct('wallet', {
                mint: alert.tokenMint,
                side: 'buy'
              });

              if (uniqueBuyers.length > 0) {
                const { walletProfileUpdateQueue } = require('../queue/queues');
                await walletProfileUpdateQueue.add(
                  `update-profiles-${alert.tokenMint}`,
                  {
                    wallets: uniqueBuyers,
                    mint: alert.tokenMint,
                    outcome,
                    roi24h: r24h
                  },
                  {
                    removeOnComplete: true,
                    removeOnFail: true
                  }
                );
                logger.info(`[ROI_TRACKER] Enqueued wallet profile updates for ${uniqueBuyers.length} buyers of ${alert.tokenMint}`);
              }
            } catch (err: any) {
              logger.error(`[ROI_TRACKER] Failed to queue wallet profile updates for ${alert.tokenMint}: ${err.message}`);
            }
          }
        }
      } catch (err: any) {
        logger.warn(`[ROI_TRACKER] Failed to update ROI for ${alert.tokenMint}: ${err.message}`);
      }
    }
  }

  private async backfillExecutionTrade(alertId: any, r24h: number, exitRoi?: number) {
    try {
      const ExecutionTrade = require('../models/ExecutionTrade').default;
      const executionTrade = await ExecutionTrade.findOne({ alertId });
      if (executionTrade) {
        const finalRoi = r24h;
        executionTrade.theoreticalExitMc = executionTrade.theoreticalEntryMc * (1.0 + finalRoi / 100.0);
        executionTrade.theoreticalPnL = finalRoi;
        
        const realizedPnL = executionTrade.realizedPnL || 0.0;
        let eer = 1.0;
        if (finalRoi > 0) {
          eer = realizedPnL / finalRoi;
        } else if (finalRoi < 0) {
          if (realizedPnL >= 0) {
            eer = 1.5 + (realizedPnL / 100.0);
          } else {
            eer = finalRoi / realizedPnL;
          }
        }
        executionTrade.eer = eer;
        
        const eg = exitRoi !== undefined && exitRoi > finalRoi ? (exitRoi - finalRoi) : 0.0;
        const avoidedDrawdownFactor = Math.max(0, eg / 100.0);
        executionTrade.raEer = eer * (1.0 + avoidedDrawdownFactor);
        await executionTrade.save();
      }
    } catch (err: any) {
      logger.error(`[ROI_TRACKER] Error backfilling execution trade EER: ${err.message}`);
    }
  }
}

export const roiTrackerCron = new RoiTrackerCron();
