/**
 * fix-identity-drift-2026-09-16.js — corrección revisada del drift que detectó el
 * barrido diario del 2026-09-16 (6 skips HANDLE_TAKEN_BY_OTHER_WALLET).
 * ===========================================================================
 * QUÉ PASÓ
 * El barrido resolvió 6 handles y FOMO devolvió una address DISTINTA a la que el
 * índice tenía guardada, así que el endpoint conservador los rechazó (`skipped`)
 * y dejó la entrada vieja intacta. Verificado uno a uno contra la API hoy:
 *
 *   handle            índice (18–22 ago, vía extensión)                FOMO 16-sep (userId)
 *   @upnext           GK8rXe5LQdG2HuTSmh3q6TLeiiYrBhyxpWY9Xrfmad4x   2onkzwkm7kDduc9zsEp56JHxhUVzgdhAPo34PaNG3jYR
 *   @wallstreetbets   EJ7D3yjvTMdLs7dzcNDQfZCDY87QyvecDUqBphFYQDd4   TWkQJTuGTfYrawZpkoT4Hu5gZGmYREySdxZrUrMBiYj
 *   @vein             C3c418yRv5SiTMYNx8ZFUsFgvVbQeV4aQtLKpPNE7nFQ   7F3hvGqpJHeFPEPsGHMviUXDWv4ynrraKzQESfe4XT5e
 *   @1111112          8hGTZ5czLtv6k3xDQchwLtJvYEGTj74yu1QYFFgMtV6S   B1DGgztAPp6tVZq6CAGg7RGiQqe5swD8g9dDP1wn9aua
 *   @cyberzen         FoeHQUwHXhhRygkwRDMxC9iQXdaq3tsyKW334MZFT5pD   5PUY3qbWnr7vc3LXGHPjvbCrz3tYkddwvZMgyoh8VM5q
 *   @richbull         BodJmtJRmyqRZvXiTFbSL3pGwBaKudeyuvBsJS1FVKcT   8AmJVhZVko82qFqZUi3Rt5Xum8uv57vQpqPTdRid5VWR
 *
 * POR QUÉ SE ACTUALIZA (y no se desactiva)
 * Ni la wallet vieja ni la nueva están en el scope de Kolscan, así que la
 * decisión no mueve nada del monitor HOY; lo que decide es la coherencia del
 * índice. Las 341 identidades que el barrido revalidó usan `responseObject.address`
 * —el campo que devuelve la API actual—, y estas 6 guardan un valor de la era en
 * que la API respondía con otra forma (`user.user.wallets.solana`, ver
 * src/engines/fomo/browser-client/fomo-resolver.js). Mantener la entrada vieja
 * además ATASCA el handle para siempre: el endpoint conservador la rechaza en
 * cada pasada, así que nunca converge. `setActiveWallet` conserva el valor viejo
 * en `previousWallets` (el motor de atribución lo sigue mirando: ver
 * SolanaTradeAttributionEngine), o sea que actualizar no destruye la historia.
 *
 * ADVERTENCIA HONESTA — la address de FOMO NO es necesariamente la wallet con la
 * que la cuenta opera: para @upnext, los swaps que FOMO mismo publicó (2–10 sep)
 * traen `displayWallet = Ck3bKsQNUS32SoCfsNca7rbeVB9BFtiEoWv8Jyu9LR2f` (+ un EVM
 * 0x1c19…), que no es ninguna de las dos. Son TRES valores de FOMO para el mismo
 * handle. Por eso esta corrección alinea el índice con el campo que el resto del
 * índice ya usa, y deja la wallet anterior en previousWallets — no afirma que
 * sea la wallet de trading.
 *
 * USO
 *   node scripts/fix-identity-drift-2026-09-16.js            # dry-run (no escribe)
 *   node scripts/fix-identity-drift-2026-09-16.js --apply    # aplica
 */
require('dotenv').config();
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--apply');

// Observado con la sesión Privy del sistema el 2026-09-16T13:36Z contra
// prod-api.fomo.family/v2/users/userHandle/{handle} → responseObject.{id,address}.
const OBSERVED_AT = '2026-09-16T13:36Z';
const DRIFT = {
  upnext: { stored: 'GK8rXe5LQdG2HuTSmh3q6TLeiiYrBhyxpWY9Xrfmad4x', observed: '2onkzwkm7kDduc9zsEp56JHxhUVzgdhAPo34PaNG3jYR', userId: '7a0dbc62-0ab5-5fb3-99ec-eae95e419ede' },
  wallstreetbets: { stored: 'EJ7D3yjvTMdLs7dzcNDQfZCDY87QyvecDUqBphFYQDd4', observed: 'TWkQJTuGTfYrawZpkoT4Hu5gZGmYREySdxZrUrMBiYj', userId: 'd32f2d97-601f-5636-9513-e85cbd428e41' },
  vein: { stored: 'C3c418yRv5SiTMYNx8ZFUsFgvVbQeV4aQtLKpPNE7nFQ', observed: '7F3hvGqpJHeFPEPsGHMviUXDWv4ynrraKzQESfe4XT5e', userId: '22b02ef2-07e3-5fda-89e6-43bd0ae3f96c' },
  '1111112': { stored: '8hGTZ5czLtv6k3xDQchwLtJvYEGTj74yu1QYFFgMtV6S', observed: 'B1DGgztAPp6tVZq6CAGg7RGiQqe5swD8g9dDP1wn9aua', userId: '1cd1093f-fc44-5c0a-99ce-b06ce88d5d2c' },
  cyberzen: { stored: 'FoeHQUwHXhhRygkwRDMxC9iQXdaq3tsyKW334MZFT5pD', observed: '5PUY3qbWnr7vc3LXGHPjvbCrz3tYkddwvZMgyoh8VM5q', userId: '3e98efe9-9d61-548c-b5d0-4fe4a255a207' },
  richbull: { stored: 'BodJmtJRmyqRZvXiTFbSL3pGwBaKudeyuvBsJS1FVKcT', observed: '8AmJVhZVko82qFqZUi3Rt5Xum8uv57vQpqPTdRid5VWR', userId: '22bd066c-b9fe-5e83-9b74-8796b5674109' },
};

(async () => {
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 8000 });
  const FomoIdentity = require('../dist/models/FomoIdentity').default;

  console.log(`[DRIFT-FIX] ${APPLY ? 'APLICAR' : 'dry-run'} · evidencia observada ${OBSERVED_AT}\n`);
  let changed = 0;
  let aborted = 0;

  for (const [handle, exp] of Object.entries(DRIFT)) {
    const doc = await FomoIdentity.findOne({ handle, isActive: true });
    // Guardas: si algo no coincide con lo investigado, se aborta ESE handle.
    if (!doc) { console.log(`@${handle.padEnd(16)} ABORTADO: no hay doc activo`); aborted++; continue; }
    if (doc.wallet !== exp.stored) { console.log(`@${handle.padEnd(16)} ABORTADO: la wallet activa cambió (${doc.wallet}) — revisar de nuevo`); aborted++; continue; }
    if (doc.verificationSource !== 'fomoscan_extension') { console.log(`@${handle.padEnd(16)} ABORTADO: procedencia inesperada (${doc.verificationSource})`); aborted++; continue; }
    const clash = await FomoIdentity.findOne({ wallet: exp.observed, isActive: true });
    if (clash && clash.handle !== handle) { console.log(`@${handle.padEnd(16)} ABORTADO: la address observada ya es de @${clash.handle}`); aborted++; continue; }

    const sm = await mongoose.connection.db.collection('smartwallets').findOne({ $or: [{ address: exp.stored }, { wallet: exp.stored }] });
    console.log(`@${handle.padEnd(16)} ${exp.stored.slice(0, 8)}… → ${exp.observed.slice(0, 8)}…  (userId ${exp.userId}, smartwallet previa: ${sm ? sm.reputation : '—'})`);

    if (!APPLY) continue;

    // Camino del propio modelo para una rotación de wallet: desactiva la anterior
    // y la preserva en previousWallets (la atribución sigue mirándola).
    const identity = await FomoIdentity.setActiveWallet(handle, exp.observed);
    // setActiveWallet inserta con `source: 'manual'` y SIN verificationSource, que
    // es la firma de los nombres de Kolscan — y el barrido sólo revalida
    // verificationSource 'fomoscan_extension', así que tal cual se quedaría fuera
    // del ciclo de validación para siempre. Se marca la procedencia real (API
    // autenticada de FOMO) y se conserva el firstSeenAt original del handle.
    await FomoIdentity.updateOne(
      { _id: identity._id },
      {
        $set: {
          verificationSource: 'fomoscan_extension',
          source: 'fomoscan',
          asOf: new Date(OBSERVED_AT),
          firstSeenAt: doc.firstSeenAt || doc.discoveredAt,
          discoveredAt: doc.discoveredAt || doc.firstSeenAt,
          lastUpdated: new Date(),
        },
      }
    );
    const after = await FomoIdentity.findOne({ handle, isActive: true });
    const prev = await FomoIdentity.findById(doc._id);
    console.log(
      `   ✓ activo=${after.wallet.slice(0, 8)}… previousWallets=[${(after.previousWallets || []).map((w) => w.slice(0, 8) + '…').join(', ')}]` +
      ` · doc viejo isActive=${prev.isActive}${prev.deactivatedAt ? ` (deactivatedAt ${prev.deactivatedAt.toISOString()})` : ''}`
    );
    changed++;
  }

  console.log(`\n[DRIFT-FIX] corregidos: ${changed} · abortados: ${aborted}${APPLY ? '' : ' · dry-run: no se escribió nada (--apply para aplicar)'}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('[DRIFT-FIX] fatal:', e.message); process.exit(1); });
