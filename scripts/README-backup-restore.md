# Respaldo y restauración de MongoDB

Procedimiento probado el **2026-09-15** contra `master_pump` (server **7.0.42**,
`mongodump` **100.18.0**).

## Respaldo

```bash
./scripts/db-backup.sh
# BACKUP_DIR=/otra/ruta BACKUP_DB=master_pump ./scripts/db-backup.sh
```

Genera `backup_<db>_<fecha>.archive.gz` + un `.manifest` con la **versión del
server de origen**, el `sha256` y el tamaño.

### Por qué el manifiesto importa

El respaldo anterior (`respaldo_septiembre.archive.gz`) se generó con **MongoDB
8.0.23** y el server es **7.0.42**. `mongorestore` lo advierte:

```
WARNING: This archive came from MongoDB `8.0.23`, but you are restoring to `7.0.42`.
Cross-version dump & restore is unsupported. The restored data may be corrupted.
```

y además **aborta al recrear índices** (`IndexKeySpecsConflict` en `smartwallets`),
cortando el restore a mitad. Un respaldo que no se puede restaurar en caliente no
es un respaldo: la versión se comprueba al **crear** el respaldo, no el día que
hace falta.

## Restauración

```bash
# Todo el contenido, remapeado a una base desechable (por defecto respaldo_staging)
./scripts/db-restore.sh /home/admin/Master_PUMP/backup_master_pump_2026-09-15.archive.gz

# Con filtro best-effort
./scripts/db-restore.sh <archive> respaldo_staging fomoidentities
```

### Resultado de la prueba

```
[db-restore] remapeo: master_pump.* -> restore_verify.*
finished restoring `restore_verify.immutableevents` (971538 documents, 0 failures)
1224705 document(s) restored successfully. 0 document(s) failed to restore.
```

Y verificación cruzada contra producción:

| colección | prod | restore_verify |
|---|---:|---:|
| `fomoidentities` | 728 | 728 ✔ |
| `immutableevents` | 971 538 | 971 538 ✔ |
| `decisiontraces` | 201 300 | 201 300 ✔ |
| `smartwallets` | 284 | 284 ✔ |

Producción quedó **sin cambios** en las 48 colecciones.

## ⚠️ Las dos trampas de `mongorestore` (nos costaron datos)

### 1. `--nsFrom/--nsTo` NO filtran

```bash
mongorestore --archive=X --gzip \
  --nsFrom='master_pump.fomoidentities' \
  --nsTo='respaldo_staging.fomoidentities'
```

Renombran **sólo** el namespace que coincide. **Todos los demás namespaces del
archive se restauran contra su nombre original** — es decir, contra la base viva.
Esa línea escribió en producción: **+27 756 documentos** en `fomotradeevents` y
**+283** en `smartwallets`. El error se detectó porque el log mostraba
`restoring master_pump.smartwallets` cuando sólo se había pedido `fomoidentities`.

### 2. `--nsInclude` se IGNORA junto a `--nsFrom/--nsTo`

Al "arreglarlo" añadiendo `--nsInclude='master_pump.fomoidentities'`, el restore
**siguió intentando** `immutableevents` y todas las demás. No hubo escritura en
producción **sólo porque cada documento chocó con su `_id` existente**. La
protección no vino del filtro: vino de la suerte.

### La regla

> La seguridad tiene que ser **estructural**, no un filtro: remapear la base
> **entera** a una base desechable.
>
> ```bash
> --nsFrom="${SRC_DB}.*" --nsTo="${DEST_DB}.*"
> ```
>
> Así ningún namespace del archive puede resolverse a la base viva. `--nsInclude`
> puede seguir pasándose como filtro *best-effort*, pero nunca como protección.

## Pasar datos a producción

**No uses `mongorestore` para esto.** Escribe un merge explícito:

1. Restaura a una base desechable con el script.
2. Inserta **sólo lo que falta**, comparando por `_id` / clave natural.
3. **Nunca** `--drop`, nunca `--nsFrom` apuntando a la base viva.

Ese fue el camino que recuperó **677 identidades** el 15-sep (de 679 en el
respaldo; el resto ya existía).

## Contexto: el incidente del 15-sep

`src/tests/{stability,fomo/BrowserResolutionReceiver}.test.ts` usaban:

```ts
const mongoUri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump_test';
```

`.env` define `MONGO_URI` = **producción**, así que el fallback al DB de test
nunca aplicaba y el `deleteMany({})` siguiente vació `fomoidentities`
(1083 → 1). Sin índice de identidades, el monitor vigilaba 0 wallets y el canal
quedó mudo — con el mismo síntoma que un crawler caído.

Corregido en `src/tests/testDb.ts` (guarda dura: aborta si la base no termina en
`_test`), probado en `src/tests/SafeTestDb.test.ts`.
