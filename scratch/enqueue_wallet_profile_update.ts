import mongoose from 'mongoose';
import { connectDB } from '../src/utils/db';
import Alert from '../src/models/Alert';
import Trade from '../src/models/Trade';
import WalletProfile from '../src/models/WalletProfile';
import { walletProfileUpdateQueue } from '../src/queue/queues';

async function main() {
  console.log('=== ENQUEUING WALLET PROFILE UPDATES FOR RECENT ALERTS ===');
  await connectDB();

  // Find 3 alerts that have roi24h defined
  const alerts = await Alert.find({
    'roiSnapshots.roi24h': { $exists: true }
  }).sort({ createdAt: -1 }).limit(3);

  console.log(`Found ${alerts.length} alerts with 24h ROI snapshot:`);

  if (alerts.length === 0) {
    console.log('No alerts found with 24h ROI. Falling back to latest 3 alerts and simulating ROI.');
    const fallbackAlerts = await Alert.find().sort({ createdAt: -1 }).limit(3);
    for (const a of fallbackAlerts) {
      const simulatedRoi = Math.random() > 0.5 ? 45 : -35;
      a.roiSnapshots = { roi24h: simulatedRoi, roi1h: simulatedRoi / 2, roi6h: simulatedRoi };
      await a.save();
      alerts.push(a);
    }
  }

  for (const alert of alerts) {
    const roi24h = alert.roiSnapshots?.roi24h ?? 0;
    let outcome: 'graduated' | 'dead' | 'rugged' = 'dead';
    if (roi24h >= 20) {
      outcome = 'graduated';
    } else if (roi24h <= -80) {
      outcome = 'rugged';
    }

    // Get buyers
    const uniqueBuyers = await Trade.distinct('wallet', {
      mint: alert.tokenMint,
      side: 'buy'
    });

    console.log(`Alert ${alert._id} | Token: ${alert.tokenMint.slice(0, 8)} | ROI24h: ${roi24h.toFixed(1)}% | Outcome: ${outcome} | Buyers count: ${uniqueBuyers.length}`);

    if (uniqueBuyers.length > 0) {
      // Pick top 30 buyers to avoid massive logs but still test batching
      const testWallets = uniqueBuyers.slice(0, 40);
      
      const job = await walletProfileUpdateQueue.add(
        `test-update-profiles-${alert.tokenMint}`,
        {
          wallets: testWallets,
          mint: alert.tokenMint,
          outcome,
          roi24h
        },
        {
          removeOnComplete: true,
          removeOnFail: true
        }
      );
      console.log(`  Enqueued job ${job.id} for ${testWallets.length} wallets`);
    } else {
      // Create some fake buyers for testing if none exist
      const mockWallets = Array.from({ length: 15 }, () => 
        'MockWallet' + Math.floor(Math.random() * 1000000) + 'Xyz'
      );
      // Let's insert mock trades so calculations can fetch them later
      for (const w of mockWallets) {
        await Trade.create({
          wallet: w,
          mint: alert.tokenMint,
          side: 'buy',
          amountSol: 1.5,
          amountToken: 100000,
          timestamp: new Date(),
          source: 'pumpportal'
        });
      }
      
      const job = await walletProfileUpdateQueue.add(
        `test-update-profiles-${alert.tokenMint}`,
        {
          wallets: mockWallets,
          mint: alert.tokenMint,
          outcome,
          roi24h
        },
        {
          removeOnComplete: true,
          removeOnFail: true
        }
      );
      console.log(`  Created mock trades and enqueued job ${job.id} for ${mockWallets.length} mock wallets`);
    }
  }

  // Wait 10 seconds for the BullMQ worker to pick up and finish
  console.log('\nWaiting 10 seconds for the background worker to process...');
  await new Promise(resolve => setTimeout(resolve, 10000));

  const totalProfiles = await WalletProfile.countDocuments();
  console.log(`\nNew total Wallet Profiles count: ${totalProfiles}`);

  if (totalProfiles > 0) {
    const samples = await WalletProfile.find().sort({ tokensBought: -1 }).limit(5).lean();
    console.log('\nSample profiles created/updated:');
    samples.forEach(p => {
      console.log(`  Wallet: ${p.wallet} | Bought: ${p.tokensBought} | QualityScore: ${p.qualityScore.toFixed(4)} | Confidence: ${p.qualityConfidence.toFixed(4)} | ROI: ${p.medianROI24h}%`);
    });
  }

  mongoose.connection.close();
}

main().catch(console.error);
