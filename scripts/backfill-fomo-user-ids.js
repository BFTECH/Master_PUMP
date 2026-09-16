/**
 * backfill-fomo-user-ids.js — rellena `fomoUserId` en las identidades que ya
 * tenemos resueltas, para que la próxima vez un choque handle↔wallet se pueda
 * clasificar (misma persona con wallet nueva vs handle reciclado).
 * ===========================================================================
 * POR QUÉ
 * `fomoUserId` (responseObject.id de FOMO) es la única línea base que distingue
 * "cambió de wallet" de "el handle lo usa otra persona". El barrido ya lo manda
 * en cada resolución (y desde hoy el endpoint lo guarda), pero sólo lo tendrán
 * las ~400 identidades que resuelve por día: esto adelanta la base con las
 * fuentes que ya existen, sin gastar ni una petición a FOMO.
 *
 * FUENTES (ninguna llama a FOMO)
 *   1. fomo_scraper_identities.json — cache handle→{id,address} del scraper de
 *      swaps (286 handles). Se escribe SÓLO si la address de la cache coincide
 *      con la wallet activa: así se prueba que el id va con ese mismo par.
 *   2. Los 6 handles del drift del 16-sep, cuyo userId se observó con la sesión
 *      del sistema (ver scripts/fix-identity-drift-2026-09-16.js).
 *
 * Nunca se sobreescribe un userId distinto ya guardado: eso sería una
 * contradicción y se reporta para revisión (posible reciclado del handle).
 *
 * USO
 *   node scripts/backfill-fomo-user-ids.js            # dry-run
 *   node scripts/backfill-fomo-user-ids.js --apply
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--apply');
const CACHE_FILE = process.env.FOMO_SCRAPER_IDENTITY_CACHE || path.join(__dirname, '..', 'fomo_scraper_identities.json');

// Observados el 2026-09-16T13:36Z contra prod-api.fomo.family/v2/users/userHandle/{handle}.
const DRIFT_USER_IDS = {
  upnext: '7a0dbc62-0ab5-5fb3-99ec-eae95e419ede',
  wallstreetbets: 'd32f2d97-601f-5636-9513-e85cbd428e41',
  vein: '22b02ef2-07e3-5fda-89e6-43bd0ae3f96c',
  '1111112': '1cd1093f-fc44-5c0a-99ce-b06ce88d5d2c',
  cyberzen: '3e98efe9-9d61-548c-b5d0-4fe4a255a207',
  richbull: '22bd066c-b9fe-5e83-9b74-8796b5674109',
};

(async () => {
  const cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 8000 });
  const FomoIdentity = require('../dist/models/FomoIdentity').default;

  const fromCache = Object.entries(cache).filter(([, v]) => v && v.id);
  const handles = [...fromCache.map(([h]) => h), ...Object.keys(DRIFT_USER_IDS)];
  const docs = await FomoIdentity.find({ handle: { $in: handles }, isActive: true });
  const byHandle = new Map(docs.map((d) => [d.handle, d]));

  const stats = { cache: 0, drift: 0, already: 0, noActive: 0, walletMismatch: 0, conflict: 0 };
  const toSet = [];
  const problems = [];

  for (const [handle, entry] of fromCache) {
    const doc = byHandle.get(handle);
    if (!doc) { stats.noActive++; continue; }
    if (doc.fomoUserId) {
      if (doc.fomoUserId === entry.id) stats.already++;
      else { stats.conflict++; problems.push(`@${handle}: guardado ${doc.fomoUserId} ≠ cache ${entry.id}`); }
      continue;
    }
    if (doc.wallet !== entry.address) { stats.walletMismatch++; continue; }
    toSet.push({ handle, doc, id: entry.id, source: 'cache' });
    stats.cache++;
  }

  for (const [handle, id] of Object.entries(DRIFT_USER_IDS)) {
    const doc = byHandle.get(handle);
    if (!doc) { stats.noActive++; continue; }
    if (doc.fomoUserId) {
      if (doc.fomoUserId === id) stats.already++;
      else { stats.conflict++; problems.push(`@${handle}: guardado ${doc.fomoUserId} ≠ drift ${id}`); }
      continue;
    }
    toSet.push({ handle, doc, id, source: 'drift-16sep' });
    stats.drift++;
  }

  console.log(
    `[USERID-BACKFILL] ${APPLY ? 'APLICAR' : 'dry-run'} · cache ${fromCache.length} handles · ` +
      `a escribir: ${toSet.length} (cache ${stats.cache} + drift ${stats.drift})`
  );
  console.log(
    `                  ya tenían: ${stats.already} · sin doc activo: ${stats.noActive} · ` +
      `wallet distinta de la cache: ${stats.walletMismatch} · conflictos: ${stats.conflict}`
  );
  if (problems.length) {
    console.log('                  ⚠ contradicciones (NO se tocan, revisar):');
    for (const p of problems) console.log(`                    ${p}`);
  }
  for (const t of toSet.slice(0, 8)) {
    console.log(`                  · @${t.handle} → ${t.id} (${t.source}, wallet ${String(t.doc.wallet).slice(0, 8)}…)`);
  }
  if (toSet.length > 8) console.log(`                  … y ${toSet.length - 8} más`);

  if (APPLY) {
    let n = 0;
    for (const t of toSet) {
      // Sólo se rellena el hueco: si algo escribió un userId mientras corríamos,
      // el $exists:false de la guarda impide pisarlo.
      const r = await FomoIdentity.updateOne(
        { _id: t.doc._id, fomoUserId: { $exists: false } },
        { $set: { fomoUserId: t.id, lastUpdated: new Date() } }
      );
      n += r.modifiedCount || 0;
    }
    const total = await FomoIdentity.countDocuments({ isActive: true });
    const withId = await FomoIdentity.countDocuments({ isActive: true, fomoUserId: { $exists: true, $ne: null } });
    console.log(`\n[USERID-BACKFILL] escritos: ${n} · identidades activas con userId: ${withId}/${total}`);
  } else {
    console.log('\n[USERID-BACKFILL] dry-run: no se escribió nada (--apply para aplicar)');
  }
  await mongoose.disconnect();
})().catch((e) => { console.error('[USERID-BACKFILL] fatal:', e.message); process.exit(1); });
