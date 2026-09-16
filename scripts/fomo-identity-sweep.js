/**
 * fomo-identity-sweep.js — barrido diario de descubrimiento + validación de
 * identidades de fomo.family.
 * ===========================================================================
 * Job de una sola pasada (pensado para cron). Arranca un Chromium headless con
 * la sesión Privy (los mismos ficheros que usa fomo-headless-scraper.js),
 * lee el leaderboard 24h de FOMO y resuelve cada handle a su wallet autoritativa
 * con la API autenticada de FOMO:
 *
 *   prod-api.fomo.family/v2/users/userHandle/{handle} → responseObject.address
 *
 * Cada resolución se reenvía a la API local del resolver
 * (127.0.0.1:3005/api/fomo/identity-resolve), que hace upsert de FomoIdentity
 * con isActive=true + verified=true — la fuente de autoridad que alimenta
 * `hasAuthorityBuyer` en el clasificador de MOON_TOKEN.
 *
 * POR QUÉ EXISTE
 * --------------
 * El índice FomoIdentity se poblaba por dos vías que no son un cron:
 *   1. la extensión del navegador (verificationSource: 'fomoscan_extension'),
 *      que resuelve a medida que la gente navega;
 *   2. el scraper de swaps, mientras crawlea (forwardIdentity).
 * Si el scraper está caído —o un handle nunca entra en su work set— nada
 * refresca el índice, y un handle que deja de resolver degrada en silencio la
 * compuerta de autoridad. Este job es la red de seguridad: descubre handles
 * nuevos en el leaderboard y revalida los que llevan días sin verificarse.
 *
 * USO
 * ---
 *   node scripts/fomo-identity-sweep.js                  # dry-run (sin POST ni escrituras)
 *   node scripts/fomo-identity-sweep.js --apply          # resuelve + POST + añade handles
 *   node scripts/fomo-identity-sweep.js --limit 200      # profundidad del leaderboard (200)
 *   node scripts/fomo-identity-sweep.js --max 500        # tope de handles resueltos (500)
 *   node scripts/fomo-identity-sweep.js --no-validate    # sólo descubrimiento
 *
 * FOMO_SCRAPER_HANDLES_MAX (def. 500) acota el TAMAÑO del work set, no el append
 * de una pasada: el fichero sólo crecía (160 → 187 el primer día) y el coste lo
 * acaba pagando quien corre el scraper a mano. Al llegar al tope el barrido avisa
 * y deja de añadir; podar cobertura es decisión del operador, nunca el efecto
 * colateral de un job de descubrimiento.
 *
 * ── AVISO ───────────────────────────────────────────────────────────────────
 * Igual que el scraper: usar la API interna de fomo.family headlessmente tiene
 * riesgo real de ban de IP/cuenta. Cadencia conservadora (una vez al día) y
 * cuenta dedicada.
 *
 * ── EL ÍNDICE TIENE DOS ESPACIOS DE NOMBRES (y esto casi lo rompe) ──────────
 * FomoIdentity mezcla, en el mismo campo `handle`:
 *   a) handles REALES de fomo.family, resueltos contra su API
 *      (verificationSource 'fomoscan_extension'), y
 *   b) NOMBRES PARA MOSTRAR de Kolscan, volcados por scripts/kolscan-leaderboard.js
 *      (source 'manual', sin verificationSource).
 * Un mismo nombre puede ser DOS personas distintas. En la primera ejecución
 * (2026-09-15) el barrido resolvió nombres de Kolscan contra FOMO, obtuvo la
 * wallet de la otra persona y —vía el endpoint de entonces, que desactivaba la
 * wallet anterior del handle— sacó 30 wallets del scope del monitor (53 → 23).
 * Dos candados lo impiden ahora:
 *   1. aquí: la revalidación sólo toca identidades con procedencia FOMO
 *      comprobada (verificationSource 'fomoscan_extension');
 *   2. en standalone_fomo_api.js: con source 'IDENTITY_SWEEP' el endpoint NO
 *      reasigna a lo bruto; sólo crea y revalida, y responde `skipped` cuando el
 *      handle ya está tomado o la wallet es de otro handle.
 *
 * ── EXCEPCIÓN, DELIBERADA: LA ROTACIÓN DE WALLET ────────────────────────────
 * Negarse siempre tiene un coste: el handle se rechaza en CADA pasada, así que
 * el índice nunca converge y se queda con una wallet que puede venir de una
 * forma de API que FOMO ya no devuelve (así estuvieron 6 identidades hasta el
 * 2026-09-16, corregidas a mano). Ahora el endpoint SÍ rota, pero sólo cuando la
 * política puede probarlo (src/engines/fomo/IdentityRotationPolicy.ts):
 *   · la entrada tiene procedencia FOMO comprobada, Y
 *   · NO hay evidencia de que el handle sea de otra persona (userId distinto), Y
 *   · la wallet anterior NO está en el scope de Kolscan (soltarla pararía su
 *     vigilancia: ese fue el daño del incidente), Y
 *   · el scope se pudo leer (si no, no se prueba nada y se rechaza).
 * La wallet anterior no se pierde: `setActiveWallet` la deja en previousWallets.
 * Por eso este job manda también el `fomoUserId` (no cuesta petición extra) y
 * registra, en cada rechazo, si es MISMA persona o handle RECICLADO.
 */

const puppeteer = require('puppeteer');
const axios = require('axios');
const fs = require('fs');
const os = require('os');
const path = require('path');

// El recorte del work set vive en el código compilado, compartido con sus tests.
// Si falta el build, el job tiene que morir AQUÍ: seguir sin tope sería volver al
// crecimiento sin límite que esto viene a arreglar, y hacerlo en silencio.
let selectWorkSetAppend;
try {
  ({ selectWorkSetAppend } = require('../dist/engines/fomo/WorkSetCap'));
} catch (e) {
  console.error('[SWEEP] fatal: falta dist/engines/fomo/WorkSetCap.js — ejecuta `npm run build`.');
  process.exit(1);
}

const FOMO_HOME = process.env.FOMO_HOME || 'https://fomo.family';
const FOMO_API = process.env.FOMO_API || 'https://prod-api.fomo.family';
const LOCAL_API = process.env.FOMO_LOCAL_API || 'http://127.0.0.1:3005';
// Perfil temporal propio: el scraper mantiene un lock sobre el suyo, así que el
// barrido nunca debe compartir userDataDir con él.
const PROFILE_DIR = process.env.FOMO_SWEEP_PROFILE || path.join(os.tmpdir(), `fomo-identity-sweep-${process.pid}`);
const HANDLES_FILE = process.env.FOMO_SCRAPER_HANDLES_FILE || path.join(__dirname, '..', 'fomo_scraper_handles.txt');
const COOKIES_FILE = process.env.FOMO_SCRAPER_COOKIES || path.join(__dirname, '..', 'fomo_scraper_cookies.json');
const LOCALSTORAGE_FILE = process.env.FOMO_SCRAPER_LOCALSTORAGE || path.join(__dirname, '..', 'fomo_scraper_localstorage.json');
const STATE_FILE = process.env.FOMO_IDENTITY_SWEEP_STATE || path.join(__dirname, '..', 'fomo_identity_sweep_state.json');
const BOOTSTRAP_MS = parseInt(process.env.FOMO_SCRAPER_BOOTSTRAP_MS || '20000', 10);

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const NO_VALIDATE = args.includes('--no-validate');
function argValue(name, fallback) {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const n = parseInt(args[i + 1], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
const leaderboardLimit = argValue('--limit', parseInt(process.env.FOMO_IDENTITY_SWEEP_LIMIT || '200', 10));
const maxResolve = argValue('--max', parseInt(process.env.FOMO_IDENTITY_SWEEP_MAX || '500', 10));
// Revalidación: sólo identidades activas cuyo lastVerifiedAt sea más viejo que
// esto. No se re-toca el índice entero cada día — sería tráfico sin valor.
const revalidateDays = parseFloat(process.env.FOMO_IDENTITY_REVALIDATE_DAYS || '7');
const revalidateMax = parseInt(process.env.FOMO_IDENTITY_REVALIDATE_MAX || '150', 10);
const HANDLE_DELAY_MS = parseInt(process.env.FOMO_IDENTITY_SWEEP_DELAY_MS || '1200', 10);
const HANDLE_JITTER_MS = parseInt(process.env.FOMO_IDENTITY_SWEEP_JITTER_MS || '600', 10);
const REQUEST_TIMEOUT_MS = parseInt(process.env.FOMO_IDENTITY_SWEEP_TIMEOUT_MS || '20000', 10);
// Tope del work set del scraper (número de handles distintos, no append por pasada).
const WORK_SET_MAX = Math.max(1, parseInt(process.env.FOMO_SCRAPER_HANDLES_MAX || '500', 10) || 500);

const REAL_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (max) => (max > 0 ? Math.floor(Math.random() * max) : 0);
// OJO con el orden: recortar ANTES de quitar el @. Al revés, una línea del
// fichero con espacios delante (" @alice") quedaba como "@alice" — distinta de
// "alice" para el Set, así que se colaba como duplicado en el work set y el tope
// de WorkSetCap contaba una ranura de más. Debe coincidir con normalizeHandle().
const norm = (h) => String(h || '').trim().toLowerCase().replace(/^@+/, '');

// ─── Cookie / localStorage (mismos loaders que el scraper) ──────────────────
function mapSameSite(s) {
  const m = { no_restriction: 'None', none: 'None', lax: 'Lax', strict: 'Strict' };
  return m[String(s || '').toLowerCase()] || undefined;
}
function loadCookies() {
  try {
    if (!fs.existsSync(COOKIES_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(COOKIES_FILE, 'utf-8'));
    const arr = Array.isArray(parsed) ? parsed : (parsed.cookies || []);
    return arr
      .filter((c) => c && c.name && c.value !== undefined && (c.domain || c.url))
      .map((c) => ({
        name: c.name,
        value: String(c.value),
        domain: c.domain,
        url: c.url,
        path: c.path || '/',
        expires: c.expires || c.expirationDate || -1,
        httpOnly: !!c.httpOnly,
        secure: !!c.secure,
        sameSite: mapSameSite(c.sameSite),
      }));
  } catch (e) {
    console.error('[SWEEP] cookies ilegibles:', e.message);
    return [];
  }
}
function loadLocalStorage() {
  try {
    if (!fs.existsSync(LOCALSTORAGE_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(LOCALSTORAGE_FILE, 'utf-8'));
    const out = {};
    for (const [k, v] of Object.entries(parsed || {})) out[k] = String(v);
    return out;
  } catch (e) {
    console.error('[SWEEP] localStorage ilegible:', e.message);
    return {};
  }
}

// ─── Write-back de sesión ───────────────────────────────────────────────────
// Privy rota el refresh_token dentro del navegador en cada renovación. Sin
// volcarlo a disco, el fichero se queda con el token viejo y el siguiente
// arranque (mañana) muere con la sesión revocada. Igual que el scraper: se
// persiste el estado vivo tras obtener un token fresco.
function isUsablePrivyValue(v) {
  return typeof v === 'string' && v.length > 0 && v !== '"deprecated"' && v !== 'deprecated';
}
async function persistSession(page, reason) {
  try {
    const fresh = await page.evaluate(() => {
      const out = {};
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf('privy') === 0) out[k] = localStorage.getItem(k);
      }
      return out;
    });
    const usable = Object.keys(fresh).filter((k) => isUsablePrivyValue(fresh[k]));
    if (usable.length === 0) {
      console.warn(`[SWEEP] persist(${reason}): el navegador no tiene estado privy usable — no se escribe`);
      return false;
    }
    const disk = loadLocalStorage();
    const merged = { ...disk };
    const changed = [];
    for (const k of usable) {
      if (disk[k] !== fresh[k]) { merged[k] = fresh[k]; changed.push(k); }
    }
    if (changed.length === 0) {
      console.log(`[SWEEP] persist(${reason}): estado privy sin cambios`);
      return false;
    }
    const tmp = LOCALSTORAGE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2));
    fs.renameSync(tmp, LOCALSTORAGE_FILE);
    console.log(`[SWEEP] persist(${reason}): ${changed.length} clave(s) rotada(s) escritas${changed.includes('privy:refresh_token') ? ' (refresh_token ✓)' : ''}`);
    return true;
  } catch (e) {
    console.warn(`[SWEEP] persist(${reason}): FALLÓ (${e.message}) — se continúa sin write-back`);
    return false;
  }
}

// ─── Page op guard (misma protección que el scraper) ────────────────────────
let pageLock = Promise.resolve();
function withPageLock(fn) {
  const run = pageLock.then(fn);
  pageLock = run.then(() => undefined, () => undefined);
  return run;
}
function isDetachedFrame(e) {
  return /detached frame|execution context was destroyed|cannot find context/i.test(String(e && e.message));
}
async function safeEvaluate(page, fn, ...fnArgs) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await withPageLock(() => page.evaluate(fn, ...fnArgs));
    } catch (e) {
      if (isDetachedFrame(e) && attempt < 2) {
        console.warn(`[SWEEP] detached frame — reintentando (${attempt + 1}/2)…`);
        await sleep(1000);
        continue;
      }
      throw e;
    }
  }
}

async function setupPage(page) {
  await page.setUserAgent(REAL_UA);
  await page.setExtraHTTPHeaders({ Origin: 'https://fomo.family' });
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
    if (!window.chrome) window.chrome = {};
    if (!window.chrome.runtime) window.chrome.runtime = {};
  });
}

function decodeExp(token) {
  if (!token) return null;
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf-8')).exp || null; } catch (e) { return null; }
}
async function readToken(page) {
  return safeEvaluate(page, () => {
    const raw = localStorage.getItem('privy:token');
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return raw; }
  });
}
async function waitForFreshToken(page, timeoutMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const t = await readToken(page);
    const exp = decodeExp(t);
    if (exp && exp > Date.now() / 1000 + 60) return t;
    await sleep(5000);
  }
  return null;
}

// ─── Leaderboard 24h ────────────────────────────────────────────────────────
async function fetchLeaderboard(page, token, limit) {
  return safeEvaluate(page, async ({ api, token, limit }) => {
    const H = {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      'X-Supported-Chains': '56,143,4663,8453,1399811149',
    };
    const r = await fetch(`${api}/v2/leaderboard/24h?limit=${limit}`, { headers: H });
    if (r.status !== 200) return { error: 'leaderboard status ' + r.status };
    const d = await r.json();
    const rows = d?.responseObject?.leaderboard || [];
    return { rows: rows.map((x) => String(x.userHandle || x.handle || x.username || '').toLowerCase().replace(/^@+/, '').trim()).filter(Boolean) };
  }, { api: FOMO_API, token, limit });
}

// ─── Resolución handle → address (contexto de página: pasa Cloudflare) ──────
// Devuelve también el `id` (userId de FOMO) porque es el único dato que
// distingue un CAMBIO DE WALLET de la misma persona (mismo userId, otra address)
// de un handle que ahora pertenece a OTRA persona (userId distinto). No cuesta
// ninguna petición extra: viene en la misma respuesta que la address.
async function resolveHandle(page, token, handle) {
  return safeEvaluate(page, async ({ api, token, handle }) => {
    const H = {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      'X-Supported-Chains': '56,143,4663,8453,1399811149',
    };
    const r = await fetch(`${api}/v2/users/userHandle/${handle}`, { headers: H });
    if (r.status !== 200) return { error: 'userHandle status ' + r.status };
    const d = await r.json();
    const address = d?.responseObject?.address || null;
    if (!address) return { error: 'sin address' };
    return { address, id: d?.responseObject?.id || null };
  }, { api: FOMO_API, token, handle });
}

// ─── Alta/validación en el índice (resolver local = único escritor) ─────────
// `fomoUserId` viaja en el payload porque es la línea base con la que el
// endpoint distingue "la misma persona cambió de wallet" (se puede rotar) de
// "el handle lo usa otra persona" (se rechaza). Viene en la MISMA respuesta que
// la address, así que no cuesta ninguna petición extra.
async function postIdentity(handle, address, fomoUserId = null) {
  const r = await axios.post(`${LOCAL_API}/api/fomo/identity-resolve`, {
    handle,
    address,
    ...(fomoUserId ? { fomoUserId } : {}),
    source: 'IDENTITY_SWEEP',
    evidence: {
      endpoint: 'prod-api.fomo.family/v2/users/userHandle/{handle}',
      field: 'responseObject.address',
      observedAt: new Date().toISOString(),
    },
  }, { timeout: 8000, validateStatus: () => true });
  return r;
}

// ─── Handles vigilados (fichero) ────────────────────────────────────────────
function loadHandles() {
  try {
    if (!fs.existsSync(HANDLES_FILE)) return [];
    return Array.from(new Set(fs.readFileSync(HANDLES_FILE, 'utf-8').split(/\r?\n/).map(norm).filter(Boolean)));
  } catch (e) { return []; }
}
// Añade al work set sólo lo que cabe bajo el tope. Devuelve el plan (cuántos
// entraron y cuántos quedaron fuera) para poder reportarlo en el log y dejar el
// recorte visible en el state file que lee IdentitySweepHealthCron.
function appendHandles(missing, existing) {
  const plan = selectWorkSetAppend(existing, missing, WORK_SET_MAX);
  if (plan.accept.length === 0) return { plan };
  // El fichero puede no existir (primer arranque, o alguien lo borró): se crea.
  // Antes esto era un readFileSync a pelo, así que un work set ausente tumbaba la
  // corrida ENTERA al final —después de todo el trabajo y los POSTs— y el state
  // quedaba en FATAL. loadHandles() ya toleraba el fichero ausente; el append no.
  let raw = '';
  try { raw = fs.readFileSync(HANDLES_FILE, 'utf-8'); } catch (e) { raw = ''; }
  const needsNl = raw.length > 0 && !raw.endsWith('\n');
  fs.appendFileSync(HANDLES_FILE, (needsNl ? '\n' : '') + plan.accept.join('\n') + '\n', 'utf-8');
  return { plan };
}

// ─── Identidades activas con verificación vieja (fase de validación) ────────
// OJO — de dónde se seleccionan las identidades a revalidar:
// FomoIdentity mezcla dos espacios de nombres en `handle`: handles REALES de
// fomo.family (verificationSource 'fomoscan_extension') y NOMBRES PARA MOSTRAR
// de Kolscan volcados por scripts/kolscan-leaderboard.js (source 'manual', sin
// verificationSource). Resolver un nombre de Kolscan contra la API de FOMO
// devuelve la wallet de OTRA persona con el mismo nombre, así que sólo se
// revalidan las de procedencia FOMO comprobada.
async function loadStaleIdentities(days, limit) {
  let mongoose = null;
  try {
    mongoose = require('mongoose');
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 8000 });
    const cutoff = new Date(Date.now() - days * 86400000);
    const docs = await mongoose.connection.db.collection('fomoidentities')
      .find({ isActive: true, verified: true, verificationSource: 'fomoscan_extension', $or: [{ lastVerifiedAt: { $lt: cutoff } }, { lastVerifiedAt: null }, { lastVerifiedAt: { $exists: false } }] })
      .sort({ lastVerifiedAt: 1 })
      .limit(limit)
      .project({ handle: 1, wallet: 1 })
      .toArray();
    return docs.map((d) => ({ handle: norm(d.handle), wallet: d.wallet }));
  } catch (e) {
    console.warn(`[SWEEP] no se pudo leer identidades a revalidar (${e.message}) — se salta la fase 2`);
    return [];
  } finally {
    try { if (mongoose) await mongoose.disconnect(); } catch (e) { /* ignore */ }
  }
}

function writeState(state) {
  try {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) { /* el estado es informativo: nunca debe tumbar el job */ }
}

async function main() {
  const startedAt = Date.now();
  const stats = {
    dryRun: !APPLY,
    leaderboard: 0,
    resolved: 0,
    created: 0,
    revalidated: 0,
    rotated: 0,
    skipped: 0,
    // Desglose de los descartes: el endpoint conservador rechaza por dos motivos
    // que antes se contaban juntos y no significan lo mismo (ver el log del skip).
    skippedHandleTaken: 0,
    skippedWalletOwned: 0,
    // `drift` = skips en los que FOMO devolvió una wallet DISTINTA de la guardada
    // (desacuerdo real, no colisión de nombres). `handleRecycled` = de esos, los
    // que además traen userId distinto: prueba positiva de que el handle ya es de
    // OTRA persona. Son los dos estados que vigila IdentitySweepHealthCron: sin
    // contarlos en el estado, el aviso sólo viviría en un log que se rota.
    drift: 0,
    handleRecycled: 0,
    discovered: 0,
    conflicts: 0,
    unresolved: 0,
    httpFailed: 0,
  };

  const handles = loadHandles();
  console.log(`[SWEEP] ${APPLY ? 'APLICAR' : 'dry-run'} · leaderboard top-${leaderboardLimit} · handles vigilados: ${handles.length} · revalidar >${revalidateDays}d (máx ${revalidateMax})`);

  const browser = await puppeteer.launch({
    headless: 'new',
    userDataDir: PROFILE_DIR,
    args: [
      '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled', '--disable-web-security',
    ],
    defaultViewport: { width: 1920, height: 1080 },
  });

  try {
    const page = await browser.newPage();
    await setupPage(page);

    const ls = loadLocalStorage();
    if (Object.keys(ls).length === 0) {
      console.error('[SWEEP] FATAL: no hay localStorage de privy — la sesión no autenticará.');
      process.exitCode = 1;
      return;
    }
    await page.evaluateOnNewDocument((entries) => {
      try {
        const dead = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (/CROSS_TAB|LOCK/i.test(k)) dead.push(k);
        }
        dead.forEach((k) => localStorage.removeItem(k));
      } catch (e) {}
      for (const [k, v] of Object.entries(entries)) {
        try { localStorage.setItem(k, String(v)); } catch (e) {}
      }
    }, ls);
    const cookies = loadCookies();
    if (cookies.length > 0) await page.setCookie(...cookies);

    await page.goto(FOMO_HOME, { waitUntil: 'domcontentloaded', timeout: 60000 })
      .catch((e) => console.error('[SWEEP] home nav error:', e.message));
    console.log(`[SWEEP] esperando ${BOOTSTRAP_MS}ms al bootstrap de Privy…`);
    await sleep(BOOTSTRAP_MS);

    const token = await waitForFreshToken(page);
    const exp = decodeExp(token);
    if (!token || !exp || exp <= Date.now() / 1000) {
      console.error('[SWEEP] FATAL: sin token Privy fresco — la sesión está revocada o caducada (re-exportar cookies + localStorage).');
      writeState({ lastRunAt: new Date().toISOString(), ok: false, reason: 'NO_FRESH_TOKEN', ...stats });
      process.exitCode = 1;
      return;
    }
    console.log(`[SWEEP] token listo (exp ${new Date(exp * 1000).toISOString()}) — expira en ${Math.round((exp * 1000 - Date.now()) / 60000)} min`);
    await persistSession(page, 'boot');
    await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});

    // ── Fase 1: descubrimiento (leaderboard 24h) ───────────────────────────
    const lb = await fetchLeaderboard(page, token, leaderboardLimit);
    if (lb && lb.error) {
      console.error(`[SWEEP] leaderboard rechazado: ${lb.error}`);
      writeState({ lastRunAt: new Date().toISOString(), ok: false, reason: 'LEADERBOARD_' + lb.error, ...stats });
      process.exitCode = 1;
      return;
    }
    const lbHandles = Array.from(new Set((lb.rows || []).map(norm).filter(Boolean)));
    stats.leaderboard = lbHandles.length;
    console.log(`[SWEEP] leaderboard: ${lbHandles.length} handles`);

    const known = new Set(handles);
    const discovered = lbHandles.filter((h) => !known.has(h));
    stats.discovered = discovered.length;
    console.log(`[SWEEP] handles nuevos (no vigilados): ${discovered.length}`);

    // Orden de trabajo deliberado: lo NUEVO primero (aporta cobertura al
    // índice), luego las identidades con verificación vieja (es la validación
    // que da nombre al job), y sólo después lo ya vigilado. Si el tope --max
    // corta la cola, que corte refrescos redundantes, no validaciones.
    const work = [];
    const seen = new Set();
    const push = (h, phase) => {
      if (!h || seen.has(h)) return;
      seen.add(h);
      work.push({ handle: h, phase });
    };
    for (const h of discovered) push(h, 'discovery');

    // ── Fase 2: revalidación de identidades activas con verificación vieja ──
    if (!NO_VALIDATE && revalidateMax > 0) {
      const stale = await loadStaleIdentities(revalidateDays, revalidateMax);
      stats.staleCandidates = stale.length;
      console.log(`[SWEEP] identidades a revalidar (>${revalidateDays}d sin verificar): ${stale.length}`);
      for (const s of stale) push(s.handle, 'revalidate');
    }

    for (const h of [...lbHandles, ...handles]) push(h, 'discovery');

    const queue = work.slice(0, maxResolve);
    console.log(`[SWEEP] a resolver en esta pasada: ${queue.length}${work.length > queue.length ? ` (de ${work.length}, tope --max ${maxResolve})` : ''}`);

    // Handles del leaderboard que resolvieron de verdad: sólo esos se añaden al
    // work set del scraper (no se mete basura en la lista que crawlea).
    const resolvedOk = new Set();

    for (const item of queue) {
      const res = await resolveHandle(page, token, item.handle).catch((e) => ({ error: e.message }));
      if (!res || res.error) {
        stats.unresolved++;
        console.log(`[SWEEP] ✗ @${item.handle}: ${res && res.error}`);
        await sleep(HANDLE_DELAY_MS + jitter(HANDLE_JITTER_MS));
        continue;
      }
      stats.resolved++;

      if (!APPLY) {
        console.log(`[SWEEP] (dry) @${item.handle} → ${res.address.slice(0, 8)}… [${item.phase}]`);
      } else {
        try {
          const r = await postIdentity(item.handle, res.address, res.id);
          if (r.status === 200 && r.data && r.data.skipped) {
            // El endpoint conservador no toca lo que ya está tomado: no es un
            // fallo. Pero tampoco es toda la historia — por eso este log imprime
            // LAS DOS wallets (la que devolvió FOMO hoy y la que el índice tiene
            // guardada), que es lo que permite DISTINGUIR los dos casos sin
            // gastar otra llamada a FOMO:
            //   · distintas → DRIFT: o la persona cambió de wallet (para eso está
            //     `previousWallets`) o el handle se recicló a otra persona. En
            //     cualquier caso la entrada guardada puede ser incorrecta.
            //   · iguales   → colisión de nombres: esa wallet ya es de otro handle
            //     y el handle resuelto no es el dueño. No hay nada que actualizar.
            // Sin esto, un skip dejaba sólo el motivo y el drift era indetectable
            // (el barrido NO reasigna, así que no hay otro sitio donde verlo).
            stats.skipped++;
            const observed = res.address;
            const stored = r.data.wallet || null;
            const drift = !!stored && stored !== observed;
            const storedId = r.data.storedUserId || null;
            const observedId = res.id || null;
            if (r.data.skipped === 'HANDLE_TAKEN_BY_OTHER_WALLET') stats.skippedHandleTaken++;
            else stats.skippedWalletOwned++;
            if (drift) stats.drift++;
            if (drift && storedId && observedId && storedId !== observedId) stats.handleRecycled++;
            // Veredicto con el userId: es lo ÚNICO que separa "la misma persona con
            // otra wallet" de "el handle lo usa otra persona". El endpoint devuelve
            // las dos (la guardada y la observada), así que el diagnóstico no
            // cuesta ninguna llamada extra a FOMO.
            let verdict = '';
            if (drift && storedId && observedId) {
              // El porqué del rechazo ya lo imprime `no rotó: <motivo>`; aquí sólo
              // va el veredicto de identidad, para que la línea no se contradiga.
              verdict =
                storedId === observedId
                  ? ' ← MISMA persona (userId coincide): wallet nueva'
                  : ' ← handle RECICLADO: el userId es de OTRA persona';
            } else if (drift) {
              verdict = ' ← wallets DISTINTAS sin userId base para comparar';
            }
            console.warn(
              `[SWEEP] ↷ @${item.handle} [${item.phase}]: ${r.data.skipped} — FOMO devolvió ${observed} ` +
              `(userId ${observedId || '?'}); el índice tiene ${stored || '—'} (userId ${storedId || '?'})` +
              `${r.data.owner ? ` [de @${r.data.owner}]` : ''}${drift ? ' ← wallets DISTINTAS' : ''}` +
              `${r.data.refusedBecause ? ` · no rotó: ${r.data.refusedBecause}` : ''}${verdict}`
            );
          } else if (r.status === 200) {
            const action = (r.data && r.data.action) || 'ok';
            if (action === 'created') stats.created++;
            else if (action === 'rotated') {
              // Rotación: FOMO cambió la wallet de la misma persona (o no había
              // base de userId) y la anterior no estaba siendo vigilada. La entrada
              // anterior queda en previousWallets, así que hay historia.
              stats.rotated++;
              console.warn(
                `[SWEEP] 🔁 @${item.handle} [${item.phase}]: wallet ROTADA ` +
                `${String(r.data.previousWallet || '').slice(0, 8)}… → ${res.address.slice(0, 8)}… (${r.data.reason})`
              );
            } else stats.revalidated++;
            resolvedOk.add(item.handle);
            console.log(`[SWEEP] ✅ @${item.handle} → ${res.address.slice(0, 8)}… [${item.phase}/${action}]`);
          } else if (r.status === 409) {
            stats.conflicts++;
            console.warn(`[SWEEP] ⚠ @${item.handle}: conflicto de índice (409) — ${JSON.stringify(r.data).slice(0, 120)}`);
          } else {
            stats.httpFailed++;
            console.warn(`[SWEEP] ⚠ @${item.handle}: POST ${r.status} — ${JSON.stringify(r.data).slice(0, 120)}`);
          }
        } catch (e) {
          stats.httpFailed++;
          console.warn(`[SWEEP] ⚠ @${item.handle}: resolver API inalcanzable (${e.message})`);
        }
      }
      await sleep(HANDLE_DELAY_MS + jitter(HANDLE_JITTER_MS));
    }

    // Sólo se añaden al work set los que de verdad resolvieron (no se mete
    // basura en la lista que crawlea el scraper).
    if (APPLY && discovered.length > 0) {
      const toAppend = discovered.filter((h) => resolvedOk.has(h));
      if (toAppend.length > 0) {
        const { plan } = appendHandles(toAppend, handles);
        stats.appended = plan.accept.length;
        stats.workSetDropped = plan.dropped;
        if (plan.accept.length > 0) {
          console.log(
            `[SWEEP] work set: +${plan.accept.length} handle(s) añadidos a ${path.basename(HANDLES_FILE)} ` +
            `(${plan.size + plan.accept.length}/${plan.max})`
          );
        }
        if (plan.dropped > 0) {
          console.warn(
            `[SWEEP] work set: TOPE alcanzado (${plan.size}/${plan.max}) — ${plan.dropped} handle(s) resueltos ` +
            `quedaron fuera. Sube FOMO_SCRAPER_HANDLES_MAX o poda ${path.basename(HANDLES_FILE)}.`
          );
        }
      }
    }

    const ok = true;
    writeState({
      lastRunAt: new Date().toISOString(),
      ok,
      durationMs: Date.now() - startedAt,
      tokenExp: new Date(exp * 1000).toISOString(),
      ...stats,
    });

    console.log(
      `[SWEEP] fin — leaderboard ${stats.leaderboard} · resueltos ${stats.resolved} · altas ${stats.created} · ` +
      `revalidados ${stats.revalidated} · rotados ${stats.rotated} · omitidos ${stats.skipped} ` +
      `(handle tomado ${stats.skippedHandleTaken} / wallet ajena ${stats.skippedWalletOwned}) · ` +
      `drift ${stats.drift} (reciclados ${stats.handleRecycled}) · conflictos ${stats.conflicts} · ` +
      `sin resolver ${stats.unresolved} · fallos POST ${stats.httpFailed} ` +
      `(${Math.round((Date.now() - startedAt) / 1000)}s)`
    );
    if (!APPLY) console.log('[SWEEP] dry-run: no se escribió nada. Repetir con --apply.');
  } finally {
    await browser.close().catch(() => {});
    try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch (e) {}
  }
}

main().catch((e) => {
  console.error('[SWEEP] fatal:', e && e.message ? e.message : e);
  try { writeState({ lastRunAt: new Date().toISOString(), ok: false, reason: 'FATAL', error: String(e && e.message) }); } catch (_) {}
  process.exit(1);
});
