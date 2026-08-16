/**
 * sweep-leaderboard.js — one-shot discovery sweep of the FOMO 24h leaderboard.
 * =============================================================================
 * Authenticates with the same Privy session (cookies + localStorage files) as
 * fomo-headless-scraper.js, fetches the top-N of /v2/leaderboard/24h, compares
 * against the monitored handles file, and (with --apply) appends any handles we
 * don't already track.
 *
 * Usage:
 *   node scripts/sweep-leaderboard.js                # dry-run: report the diff
 *   node scripts/sweep-leaderboard.js --apply        # append missing handles
 *   node scripts/sweep-leaderboard.js --limit 100    # top-N (default 100)
 *
 * It uses a SEPARATE (temp) Chrome profile so it can run while the main
 * scraper holds its own profile lock. The new handles only start being crawled
 * after the scraper restarts (it loads the handles file once at boot); the
 * scraper then resolves each new handle → address via /api/fomo/identity-resolve,
 * which marks it isActive+verified so it can produce feed signals.
 */

const puppeteer = require('puppeteer');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FOMO_HOME = process.env.FOMO_HOME || 'https://fomo.family';
const FOMO_API = process.env.FOMO_API || 'https://prod-api.fomo.family';
const PROFILE_DIR = process.env.FOMO_SWEEP_PROFILE || path.join(os.tmpdir(), `fomo-sweep-profile-${process.pid}`);
const HANDLES_FILE = process.env.FOMO_SCRAPER_HANDLES_FILE || path.join(__dirname, '..', 'fomo_scraper_handles.txt');
const COOKIES_FILE = process.env.FOMO_SCRAPER_COOKIES || path.join(__dirname, '..', 'fomo_scraper_cookies.json');
const LOCALSTORAGE_FILE = process.env.FOMO_SCRAPER_LOCALSTORAGE || path.join(__dirname, '..', 'fomo_scraper_localstorage.json');
const BOOTSTRAP_MS = parseInt(process.env.FOMO_SCRAPER_BOOTSTRAP_MS || '20000', 10);

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const limitIdx = args.indexOf('--limit');
const LIMIT = limitIdx >= 0
  ? parseInt(args[limitIdx + 1], 10)
  : parseInt(process.env.FOMO_SWEEP_LIMIT || '100', 10);

const REAL_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const norm = (h) => String(h || '').toLowerCase().replace(/^@+/, '').trim();

// ─── Page op guard (same detached-Frame protection as the scraper) ───────────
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
        console.warn(`[SWEEP] evaluate hit detached frame — retrying (${attempt + 1}/2)…`);
        await sleep(1000);
        continue;
      }
      throw e;
    }
  }
}

// ─── Cookies / localStorage loaders (mirror fomo-headless-scraper.js) ────────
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
    console.error('[SWEEP] failed to parse cookies file:', e.message);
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
    console.error('[SWEEP] failed to parse localStorage file:', e.message);
    return {};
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

async function readToken(page) {
  return safeEvaluate(page, () => {
    const raw = localStorage.getItem('privy:token');
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return raw; }
  });
}
function decodeExp(token) {
  if (!token) return null;
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf-8')).exp || null; } catch { return null; }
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

function loadHandles() {
  try {
    if (!fs.existsSync(HANDLES_FILE)) return [];
    return Array.from(new Set(
      fs.readFileSync(HANDLES_FILE, 'utf-8').split(/\r?\n/).map(norm).filter(Boolean)
    ));
  } catch (e) {
    console.error('[SWEEP] failed to read handles file:', e.message);
    return [];
  }
}

function appendHandles(missing) {
  if (missing.length === 0) return;
  const existing = fs.readFileSync(HANDLES_FILE, 'utf-8');
  const lines = existing.split(/\r?\n/);
  const last = lines.length > 0 && lines[lines.length - 1] === '' ? '\n' : '';
  const block = (last ? '' : (existing.endsWith('\n') ? '' : '\n')) + missing.join('\n') + '\n';
  fs.appendFileSync(HANDLES_FILE, block, 'utf-8');
}

async function main() {
  console.log(`[SWEEP] fetching top-${LIMIT} of the 24h leaderboard…`);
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
    if (Object.keys(ls).length > 0) {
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
    } else {
      console.warn('[SWEEP] WARNING: no localStorage injected — Privy will not authenticate.');
    }

    const cookies = loadCookies();
    if (cookies.length > 0) await page.setCookie(...cookies);

    await page.goto(FOMO_HOME, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.error('[SWEEP] home nav error:', e.message));
    console.log(`[SWEEP] waiting ${BOOTSTRAP_MS}ms for Privy auth bootstrap…`);
    await sleep(BOOTSTRAP_MS);

    const token = await waitForFreshToken(page);
    const exp = decodeExp(token);
    if (!token || !exp || exp <= Date.now() / 1000) {
      console.error('[SWEEP] no fresh Privy token — aborting (session may be expired).');
      return;
    }
    console.log(`[SWEEP] token ready (exp ${new Date(exp * 1000).toISOString()})`);
    await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});

    const r = await fetchLeaderboard(page, token, LIMIT);
    if (!r || r.error) {
      console.error(`[SWEEP] leaderboard fetch failed: ${r?.error || 'unknown error'}`);
      return;
    }
    const lb = Array.from(new Set(r.rows.map(norm).filter(Boolean))).slice(0, LIMIT);
    console.log(`[SWEEP] leaderboard returned ${lb.length} handles (top-${LIMIT}).`);

    const current = new Set(loadHandles());
    const missing = lb.filter((h) => !current.has(h));
    const already = lb.filter((h) => current.has(h));

    console.log(`\n[SWEEP] current monitored handles: ${current.size}`);
    console.log(`[SWEEP] in top-${LIMIT} already tracked: ${already.length}`);
    console.log(`[SWEEP] NEW handles (not tracked): ${missing.length}`);

    if (missing.length > 0) {
      console.log('\n[SWEEP] missing handles (will be appended):');
      missing.forEach((h, i) => console.log(`  ${String(i + 1).padStart(3)}. @${h}`));
    }

    if (APPLY) {
      appendHandles(missing);
      console.log(`\n[SWEEP] ✅ appended ${missing.length} handles to ${HANDLES_FILE}`);
      console.log('[SWEEP] remember: restart fomo-scraper to start crawling them.');
    } else {
      console.log('\n[SWEEP] dry-run (no file changes). Re-run with --apply to append.');
    }
  } finally {
    await browser.close();
    try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch (e) {}
  }
}

main().catch((e) => {
  console.error('[SWEEP] fatal:', e.message);
  process.exit(1);
});
