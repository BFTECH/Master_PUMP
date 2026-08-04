require('dotenv').config({ path: '/var/www/master_pump/.env' });
const mongoose = require('mongoose');

async function auditShadow() {
  await mongoose.connect(process.env.MONGO_URI);
  const db = mongoose.connection.db;

  console.log('====================================================');
  console.log('   📊 INFORME DE AUDITORÍA: MODO SOMBRA (SHADOW 120s)   ');
  console.log('====================================================');

  const mainAlertsCount = await db.collection('alerts').countDocuments();
  const shadowTracesCount = await db.collection('decisiontraces').countDocuments({ isShadowSignal: true });

  console.log(`\n1. Señales en Producción (Telegram, <=60s): ${mainAlertsCount}`);
  console.log(`2. Señales Capturadas en Modo Sombra (60s-120s): ${shadowTracesCount}`);

  if (shadowTracesCount > 0) {
    const shadowTraces = await db.collection('decisiontraces').find({ isShadowSignal: true }).toArray();
    let winners = 0;
    let rugs = 0;
    let dead = 0;

    for (const t of shadowTraces) {
      if ((t.maxObservedMc || 0) >= 30000) winners++;
      else if (t.finalOutcome === 'RUG') rugs++;
      else dead++;
    }

    console.log(`\nDesglose de Desempeño en Modo Sombra:`);
    console.log(` - Ganadores (MarketCap >= $30k): ${winners} (${((winners/shadowTracesCount)*100).toFixed(1)}%)`);
    console.log(` - Basura / Rugs: ${rugs} (${((rugs/shadowTracesCount)*100).toFixed(1)}%)`);
    console.log(` - Sin movimiento significativo: ${dead}`);
  } else {
    console.log('\n[INFO] Aún no se han acumulado señales sombra en el periodo actual. Deja correr el sistema.');
  }

  process.exit(0);
}

auditShadow().catch(console.error);
