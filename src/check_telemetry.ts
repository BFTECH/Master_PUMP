import { QueueManager } from '/root/workspace/master_pump/src/queue/QueueManager';
import { HealthMonitor } from '/root/workspace/master_pump/src/shared/HealthMonitor';
import { config } from '/root/workspace/master_pump/src/shared/config';
import { SignalThrottler } from '/root/workspace/master_pump/src/engines/alpha/SignalThrottler';

async function checkLiveState() {
  try {
    const redis = QueueManager.getRedisConnection();
    console.log("=========================================");
    console.log("TELEMETRÍA EN VIVO (PRODUCCIÓN)");
    console.log("=========================================\n");

    // 1. Check Signal Throttler State
    console.log("🛡️ ESTADO DEL SIGNAL THROTTLER (Nuevo Candado Atómico)");
    const hcRanking = await SignalThrottler.getRanking('high_conviction');
    const eaRanking = await SignalThrottler.getRanking('early_alpha');
    
    console.log(`- High Conviction (Cupos usados): ${hcRanking.length}/5`);
    if (hcRanking.length > 0) console.dir(hcRanking);
    
    console.log(`- Early Alpha (Cupos usados): ${eaRanking.length}/15`);
    if (eaRanking.length > 0) console.dir(eaRanking);

  } catch (err) {
    console.error("Error obteniendo telemetría:", err);
  } finally {
    process.exit(0);
  }
}

checkLiveState();
