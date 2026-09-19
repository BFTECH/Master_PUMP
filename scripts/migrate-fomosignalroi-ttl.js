/**
 * migrate-fomosignalroi-ttl — alinea el TTL del índice `firstSeenAt` de la
 * colección `fomosignalrois` con el valor del modelo (src/models/FomoSignalRoi.ts).
 * ==========================================================================
 * Por qué hace falta: Mongoose `autoIndex` crea índices que no existen, pero
 * NO modifica uno existente con otro `expireAfterSeconds` (MongoDB responde
 * IndexOptionsConflict y el modelo sigue con el TTL viejo de 3 días, es decir,
 * los reportes "a 30 días" siguen midiendo ≤3 días). `collMod` cambia el TTL
 * in-place, sin reconstruir el índice ni tocar documentos.
 *
 * Uso:
 *   node scripts/migrate-fomosignalroi-ttl.js            # aplica
 *   node scripts/migrate-fomosignalroi-ttl.js --dry-run  # solo informa
 */
require('dotenv').config({ path: '/var/www/master_pump/.env' });
const mongoose = require('mongoose');

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';
const COLLECTION = 'fomosignalrois';
// Mantener en sincronía con FOMO_SIGNAL_ROI_TTL_SEC (src/models/FomoSignalRoi.ts).
const TARGET_TTL_SEC = 31 * 24 * 3600;

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  await mongoose.connect(MONGO_URI);
  const db = mongoose.connection.db;

  const indexes = await db.collection(COLLECTION).indexes();
  const ttlIndex = indexes.find(
    (ix) => ix.key && ix.key.firstSeenAt === 1 && Object.keys(ix.key).length === 1
  );

  if (!ttlIndex) {
    console.log(`[TTL] No existe índice {firstSeenAt:1} en ${COLLECTION}; el modelo lo creará con TTL=${TARGET_TTL_SEC}s en el próximo arranque.`);
    return;
  }

  const current = ttlIndex.expireAfterSeconds;
  console.log(`[TTL] índice ${ttlIndex.name}: expireAfterSeconds actual=${current} objetivo=${TARGET_TTL_SEC}`);
  if (current === TARGET_TTL_SEC) {
    console.log('[TTL] Ya está alineado. Nada que hacer.');
    return;
  }
  if (dryRun) {
    console.log('[TTL] --dry-run: no se aplica ningún cambio.');
    return;
  }

  const res = await db.command({
    collMod: COLLECTION,
    index: { name: ttlIndex.name, expireAfterSeconds: TARGET_TTL_SEC },
  });
  console.log(`[TTL] collMod aplicado: ${JSON.stringify(res)}`);
}

main()
  .catch((err) => {
    console.error(`[TTL] fatal: ${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
