/**
 * fomo-headless-scraper.js — Headless swap ingestion for fomo.family
 * =====================================================================
 * Authenticates as the user's fomo.family session (Privy) inside a headless
 * Puppeteer browser, then polls each trader handle's swap feed via the internal
 * API (`prod-api.fomo.family`) and forwards swaps to the local ingestion API
 * (127.0.0.1:3005/api/fomo/trade-event), which persists FomoTradeEvent +
 * the GeckoTerminal gtSnapshot.
 *
 *   node scripts/fomo-headless-scraper.js            # crawl handles from file
 *   node scripts/fomo-headless-scraper.js --once     # single pass, then exit
 *
 * ── AUTHENTICATION (cookies + Privy localStorage) ────────────────────────────
 * Two files are required (both exported from a logged-in browser):
 *   fomo_scraper_cookies.json        — cookies (privy-token, privy-session, …)
 *   fomo_scraper_localstorage.json   — Privy localStorage (privy:refresh_token, …)
 *
 * The scraper WRITES BACK the live privy state (rotated refresh_token, access
 * token and cookies) to both files after every successful token refresh, so
 * restarts boot with the current session instead of a revoked one — the
 * session survives for its full 30-day refresh-token lifetime.
 *
 * Export localStorage with:
 *   copy(JSON.stringify(Object.fromEntries(Object.entries(localStorage)
 *     .filter(([k]) => k.startsWith('privy')))))
 *
 * ── WARNING ──────────────────────────────────────────────────────────────────
 * Scraping fomo.family's internal API headlessly carries a real risk of IP /
 * account ban (see FOMO_DEEP_TECHNICAL_AUDIT.md). Use a dedicated account and
 * a conservative crawl interval.
 */

const puppeteer = require('puppeteer');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const FOMO_HOME = process.env.FOMO_HOME || 'https://fomo.family';
const FOMO_API = process.env.FOMO_API || 'https://prod-api.fomo.family';
const LOCAL_API = process.env.FOMO_LOCAL_API || 'http://127.0.0.1:3005';
const PROFILE_DIR = process.env.FOMO_SCRAPER_PROFILE || path.join(__dirname, '..', '.fomo-scraper-profile');
const HANDLES_FILE = process.env.FOMO_SCRAPER_HANDLES_FILE || path.join(__dirname, '..', 'fomo_scraper_handles.txt');
const COOKIES_FILE = process.env.FOMO_SCRAPER_COOKIES || path.join(__dirname, '..', 'fomo_scraper_cookies.json');
const LOCALSTORAGE_FILE = process.env.FOMO_SCRAPER_LOCALSTORAGE || path.join(__dirname, '..', 'fomo_scraper_localstorage.json');
// Cadence deliberately conservative: FOMO restricts accounts that hammer the
// API (the account issuing bursts for 80 handles every 15s got restricted on
// 2026-09-10). Slower + jittered = less bot-like footprint.
const CRAWL_INTERVAL_MS = parseInt(process.env.FOMO_SCRAPER_INTERVAL_MS || '90000', 10); // 90s after a full pass
const PRIORITY_INTERVAL_MS = parseInt(process.env.FOMO_SCRAPER_PRIORITY_INTERVAL_MS || '60000', 10); // 60s after a priority pass
const HANDLE_DELAY_MS = parseInt(process.env.FOMO_SCRAPER_HANDLE_DELAY_MS || '1500', 10); // 1.5s between handles (rate limit)
const HANDLE_JITTER_MS = parseInt(process.env.FOMO_SCRAPER_HANDLE_JITTER_MS || '700', 10); // extra random delay per handle
const PASS_JITTER_MS = parseInt(process.env.FOMO_SCRAPER_PASS_JITTER_MS || '15000', 10); // extra random delay per pass
const jitter = (max) => (max > 0 ? Math.floor(Math.random() * max) : 0);
// Relaunch the browser after this many consecutive refresh failures: it means
// the renderer is dead and the same page can never recover (see relaunchBrowser).
const RELAUNCH_AFTER_REFRESH_FAILURES = parseInt(process.env.FOMO_SCRAPER_RELAUNCH_AFTER_FAILURES || '3', 10);

// ─── Priority crawl (fast pass over top traders) ───────────────────────────
// A full pass over 309 handles takes ~4-5 min, so a BUY near the end of the
// list can be delayed that long. Fast passes crawl the curated Top Traders
// first (pulled from Mongo via the local API), then the monitored handles that
// rank in FOMO's 24h leaderboard (capped at PRIORITY_SIZE), while a full pass
// still runs every FULL_PASS_EVERY passes to catch new/latent traders +
// refresh identities. If the leaderboard is unavailable, we fall back to the
// in-memory recent-activity heuristic.
const PRIORITY_SIZE = parseInt(process.env.FOMO_SCRAPER_PRIORITY_SIZE || '80', 10);
const FULL_PASS_EVERY = parseInt(process.env.FOMO_SCRAPER_FULL_PASS_EVERY || '5', 10);
const ACTIVITY_WINDOW_MS = parseInt(process.env.FOMO_SCRAPER_ACTIVITY_WINDOW_MS || '900000', 10); // 15 min
const LEADERBOARD_TTL_MS = parseInt(process.env.FOMO_SCRAPER_LEADERBOARD_TTL_MS || '300000', 10); // 5 min
const BOOTSTRAP_MS = parseInt(process.env.FOMO_SCRAPER_BOOTSTRAP_MS || '20000', 10);     // initial Privy auth bootstrap
const ONCE = process.argv.includes('--once');

// ─── Work-set mode (bot-configurable) ───────────────────────────────────────
// When the bot sets fomoWorkSetLimit (50|80|100), the scraper crawls ONLY the
// 24h leaderboard top-N plus the curated Top Traders overlay, refreshing the
// leaderboard hourly. The config is re-read from the local API every pass so a
// change from the bot applies within one crawl cycle. When the limit is null
// (off), the legacy full-file crawl (priority passes + periodic full pass) runs.
const WORK_SET_REFRESH_MS = parseInt(process.env.FOMO_WORKSET_REFRESH_MS || '3600000', 10); // 1h
let workSetLimit = null;   // 50 | 80 | 100 | null (off)
let workSetHandles = [];   // current working set (ordered: curated overlay first, then leaderboard)
let workSetFetchedAt = 0;

async function fetchWorkSetConfig() {
  try {
    const r = await axios.get(`${LOCAL_API}/api/fomo/work-set-config`, { timeout: 5000 });
    const lim = r.data && r.data.workSetLimit;
    return (lim === 50 || lim === 80 || lim === 100) ? lim : null;
  } catch (e) {
    console.error(`[SCRAPER] work-set config fetch failed: ${e.message}`);
    return workSetLimit; // keep last known on transient failure
  }
}

// Merges the curated overlay (top traders) with the leaderboard top-N, deduped
// and capped at `limit`. Overlay first so user picks are always crawled first.
function mergeWorkSet(tt, lb, limit) {
  const out = [];
  for (const h of [...(Array.isArray(tt) ? tt : []), ...(Array.isArray(lb) ? lb : [])]) {
    const n = String(h).toLowerCase().replace(/^@+/, '').trim();
    if (n && !out.includes(n)) out.push(n);
  }
  return out.slice(0, limit);
}

const REAL_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Page operation guard (Puppeteer "detached Frame" protection) ───────────
// Privy's SPA detaches iframes while we poll localStorage, and the async fetch
// inside fetchSwaps keeps an evaluate "in flight". If a navigation (page.goto)
// runs during either, Puppeteer throws "Attempted to use detached Frame" and
// kills the whole process. Serialize every page op through one lock so a goto
// never races an evaluate, and retry transient frame detaches.
let pageLock = Promise.resolve();
function withPageLock(fn) {
  const run = pageLock.then(fn);
  pageLock = run.then(() => undefined, () => undefined);
  return run;
}

function isDetachedFrame(e) {
  return /detached frame|execution context was destroyed|cannot find context/i.test(String(e && e.message));
}

// The browser/page is unusable (renderer crashed or was closed) — no amount of
// retrying on the same page will help, only a relaunch will.
function isDeadPageError(e) {
  return /target closed|protocol error|session closed|browser closed|browser has disconnected|page crashed/i.test(String(e && e.message));
}

async function safeEvaluate(page, fn, ...args) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await withPageLock(() => page.evaluate(fn, ...args));
    } catch (e) {
      if (isDetachedFrame(e) && attempt < 2) {
        console.warn(`[SCRAPER] evaluate hit detached frame — retrying (${attempt + 1}/2)…`);
        await sleep(1000);
        continue;
      }
      throw e;
    }
  }
}

async function safeGoto(page, url, opts) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await withPageLock(() => page.goto(url, opts));
    } catch (e) {
      if (isDetachedFrame(e) && attempt < 2) {
        console.warn(`[SCRAPER] goto hit detached frame — retrying (${attempt + 1}/2)…`);
        await sleep(1000);
        continue;
      }
      throw e;
    }
  }
}

// ─── Handle list ─────────────────────────────────────────────────────────────
function loadHandles() {
  const env = (process.env.FOMO_SCRAPER_HANDLES || '')
    .split(',').map((h) => h.trim().replace(/^@+/, '').toLowerCase()).filter(Boolean);
  if (env.length > 0) return env; // env overrides the file

  try {
    if (fs.existsSync(HANDLES_FILE)) {
      return Array.from(new Set(fs.readFileSync(HANDLES_FILE, 'utf-8').split(/\r?\n/)
        .map((h) => h.trim().replace(/^@+/, '').toLowerCase()).filter(Boolean)));
    }
  } catch (e) { /* ignore */ }
  return [];
}

// ─── Activity tracking (feeds the priority crawl) ───────────────────────────
const handleActivity = new Map(); // handle -> { count, lastAt }

function recordActivity(handle, n) {
  if (n <= 0) return;
  const cur = handleActivity.get(handle) || { count: 0, lastAt: 0 };
  cur.count += n;
  cur.lastAt = Date.now();
  handleActivity.set(handle, cur);
}

// Choose which handles to crawl this pass. Full crawl on the first pass and
// every FULL_PASS_EVERY-th pass; otherwise only the monitored handles ranked
// in the 24h leaderboard (top-N, leaderboard order). Falls back to the
// recent-activity heuristic when no leaderboard data is available, and to a
// full crawl when nothing is active yet.
function pickHandles(allHandles, pass, lbHandles, topTraders) {
  if (FULL_PASS_EVERY <= 1) return allHandles;
  if (pass === 1 || pass % FULL_PASS_EVERY === 0) return allHandles;

  const monitored = new Set(allHandles);
  const tt = Array.isArray(topTraders) ? topTraders : [];

  // Priority = curated Top Traders first (single source of truth: Mongo),
  // then monitored handles ranked in the 24h leaderboard.
  if (tt.length > 0 || (Array.isArray(lbHandles) && lbHandles.length > 0)) {
    const prio = [];
    for (const h of [...tt, ...(Array.isArray(lbHandles) ? lbHandles : [])]) {
      if (monitored.has(h) && !prio.includes(h)) prio.push(h);
      if (prio.length >= PRIORITY_SIZE) break;
    }
    if (prio.length > 0) return prio;
  }

  // Fallback: recently-active handles (top-N by swap count).
  const now = Date.now();
  const active = allHandles
    .map((h) => ({ h, a: handleActivity.get(h) }))
    .filter((x) => x.a && now - x.a.lastAt < ACTIVITY_WINDOW_MS)
    .sort((x, y) => y.a.count - x.a.count)
    .slice(0, PRIORITY_SIZE)
    .map((x) => x.h);
  return active.length > 0 ? active : allHandles;
}

// ─── Cookies ─────────────────────────────────────────────────────────────────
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
    console.error('[SCRAPER] failed to parse cookies file:', e.message);
    return [];
  }
}

// ─── Privy localStorage state (REQUIRED — cookies alone are not enough) ─────
function loadLocalStorage() {
  try {
    if (!fs.existsSync(LOCALSTORAGE_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(LOCALSTORAGE_FILE, 'utf-8'));
    const out = {};
    for (const [k, v] of Object.entries(parsed || {})) out[k] = String(v);
    return out;
  } catch (e) {
    console.error('[SCRAPER] failed to parse localStorage file:', e.message);
    return {};
  }
}

// ─── Session write-back (survive restarts) ───────────────────────────────────
// Privy rotates the refresh_token (and access token) inside the browser on
// every renewal, but the on-disk session was only ever loaded — never written
// back. After the first in-browser refresh the disk refresh_token goes stale,
// so any restart boots with a revoked token and dies permanently ("token
// refresh FAILED … re-export cookies + localStorage"). Persist the browser's
// live privy state back to disk after every successful refresh (and at boot)
// so the session survives restarts for its full 30-day refresh-token lifetime.
// Must run while the page is on fomo.family: localStorage is origin-scoped, so
// reading it from about:blank returns an empty store.
function readBrowserPrivy(page) {
  return safeEvaluate(page, () => {
    const out = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.indexOf('privy') === 0) out[k] = localStorage.getItem(k);
    }
    return out;
  });
}

function isUsablePrivyValue(v) {
  // Never clobber a good disk value with a rotated-out placeholder ("deprecated")
  // or an empty/null entry — those mean the token was invalidated, not renewed.
  return typeof v === 'string' && v.length > 0 && v !== '"deprecated"' && v !== 'deprecated';
}

async function persistSession(page, reason) {
  try {
    const fresh = await readBrowserPrivy(page);
    const usableKeys = Object.keys(fresh).filter((k) => isUsablePrivyValue(fresh[k]));
    if (usableKeys.length === 0) {
      console.warn(`[SCRAPER] persist(${reason}): browser has no usable privy state — skipping write-back`);
      return false;
    }

    const disk = loadLocalStorage();
    const merged = { ...disk };
    const changed = [];
    for (const k of usableKeys) {
      if (disk[k] !== fresh[k]) {
        merged[k] = fresh[k];
        changed.push(k);
      }
    }
    if (changed.length === 0) {
      console.log(`[SCRAPER] persist(${reason}): privy state unchanged — nothing to write`);
      return false;
    }

    const tmp = LOCALSTORAGE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2));
    fs.renameSync(tmp, LOCALSTORAGE_FILE);
    const rt = changed.indexOf('privy:refresh_token') >= 0;
    console.log(`[SCRAPER] persist(${reason}): wrote ${changed.length} rotated key(s) back to ${path.basename(LOCALSTORAGE_FILE)}${rt ? ' (refresh_token rotated ✓)' : ''} — ${changed.join(', ')}`);

    // Cookies: refresh the live privy-* cookie values (access token rotates too).
    try {
      const live = await page.cookies('https://fomo.family');
      const privyCookies = live.filter((c) => c.name.indexOf('privy-') === 0);
      if (privyCookies.length > 0) {
        const byName = new Map(loadCookies().map((c) => [c.name, c]));
        for (const c of privyCookies) {
          byName.set(c.name, {
            name: c.name,
            value: String(c.value),
            domain: c.domain || '.fomo.family',
            path: c.path || '/',
            expires: c.expires || -1,
            httpOnly: !!c.httpOnly,
            secure: !!c.secure,
            sameSite: mapSameSite(c.sameSite),
          });
        }
        const tmpC = COOKIES_FILE + '.tmp';
        fs.writeFileSync(tmpC, JSON.stringify([...byName.values()], null, 2));
        fs.renameSync(tmpC, COOKIES_FILE);
        console.log(`[SCRAPER] persist(${reason}): refreshed ${privyCookies.length} privy cookie(s)`);
      }
    } catch (e) {
      console.warn(`[SCRAPER] persist(${reason}): cookie refresh skipped (${e.message})`);
    }
    return true;
  } catch (e) {
    // A write-back failure must never break the crawl.
    console.warn(`[SCRAPER] persist(${reason}): FAILED (${e.message}) — continuing without write-back`);
    return false;
  }
}

// ─── Stealth ────────────────────────────────────────────────────────────────
// CORS is bypassed at the browser level with --disable-web-security (see the
// launch args), and the Origin header Privy requires is re-added manually.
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

// ─── Token helpers ───────────────────────────────────────────────────────────
async function readToken(page) {
  return safeEvaluate(page, () => {
    const raw = localStorage.getItem('privy:token');
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return raw; }
  });
}

function decodeExp(token) {
  if (!token) return null;
  try {
    const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf-8'));
    return p.exp || null;
  } catch (e) { return null; }
}

// Privy refreshes the access token lazily after bootstrap; wait until it's
// fresh (exp > now + 60s) before making authenticated calls.
// Returns null if no fresh token appears within timeoutMs — callers must not
// treat a null (or stale) token as usable.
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

// Fetch the swaps for one handle directly from the fomo API (runs in page ctx
// so the browser TLS fingerprint passes Cloudflare).
async function fetchSwaps(page, token, handle) {
  return safeEvaluate(page, async ({ api, token, handle }) => {
    const H = {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      // FOMO expects numeric chain IDs joined by commas (see chains-9f2hf8KG.js
      // `Wt()` = [56,143,4663,8453,1399811149].join(',')); "solana" is not a
      // valid value and made /swaps return an empty list for every handle.
      'X-Supported-Chains': '56,143,4663,8453,1399811149',
    };
    const u = await fetch(`${api}/v2/users/userHandle/${handle}`, { headers: H });
    if (u.status !== 200) return { error: 'userHandle status ' + u.status };
    const ud = await u.json();
    const id = ud?.responseObject?.id;
    if (!id) return { error: 'no userId for ' + handle };
    // FOMO's authoritative wallet for this handle (the user's connected/identity
    // wallet). Resolved even when the handle has no recent swaps.
    const address = ud?.responseObject?.address || null;
    const s = await fetch(`${api}/v2/users/${id}/swaps`, { headers: H });
    if (s.status !== 200) return { error: 'swaps status ' + s.status };
    const sd = await s.json();
    return { id, address, data: sd };
  }, { api: FOMO_API, token, handle });
}

// ─── 24h leaderboard (priority crawl source) ───────────────────────────────
// The leaderboard does not change every 45s pass, so it is fetched once per
// LEADERBOARD_TTL_MS and cached. Runs in page ctx (same TLS fingerprint as
// fetchSwaps) so Cloudflare lets the /v2/leaderboard/24h request through.
let leaderboardHandles = []; // ordered top-N handles (lowercase, @-stripped)
let leaderboardFetchedAt = 0;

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
    const handles = rows
      .map((x) => String(x.userHandle || x.handle || x.username || '').toLowerCase().replace(/^@+/, '').trim())
      .filter(Boolean);
    return { rows: handles };
  }, { api: FOMO_API, token, limit });
}

// ─── Curated Top Traders (priority crawl) ───────────────────────────────────
// Pulls the user's curated Top Traders from the local resolver API (single
// source of truth in Mongo). Cached for a short TTL so priority passes always
// include them, regardless of their 24h leaderboard rank.
let topTradersCache = [];
let topTradersFetchedAt = 0;
const TOP_TRADERS_TTL_MS = parseInt(process.env.FOMO_SCRAPER_TOP_TRADERS_TTL_MS || '60000', 10); // 60s

async function fetchTopTraders() {
  const now = Date.now();
  if (now - topTradersFetchedAt < TOP_TRADERS_TTL_MS) return topTradersCache;
  try {
    const r = await axios.get(`${LOCAL_API}/api/fomo/top-traders`, { timeout: 5000 });
    const arr = r.data?.topTraders;
    if (Array.isArray(arr)) {
      topTradersCache = arr.map((h) => String(h).toLowerCase().replace(/^@+/, '').trim()).filter(Boolean);
    }
  } catch (e) {
    console.error(`[SCRAPER] top-traders fetch failed: ${e.message}`);
  }
  topTradersFetchedAt = now;
  return topTradersCache;
}

// Returns the cached leaderboard (refreshing it if stale). Never throws — a
// failed fetch leaves the previous cache intact and returns what we have (or
// an empty array so pickHandles falls back to the activity heuristic).
async function refreshLeaderboard(page, token, limit = PRIORITY_SIZE, force = false) {
  const now = Date.now();
  if (!force && leaderboardHandles.length > 0 && now - leaderboardFetchedAt < LEADERBOARD_TTL_MS) {
    return leaderboardHandles;
  }
  try {      const r = await fetchLeaderboard(page, token, limit);
    if (r && !r.error && Array.isArray(r.rows) && r.rows.length > 0) {
      noteApiSuccess();
      leaderboardHandles = r.rows.slice(0, limit);
      leaderboardFetchedAt = now;
      console.log(`[SCRAPER] 24h leaderboard top ${leaderboardHandles.length}: ${leaderboardHandles.slice(0, 10).join(', ')}${leaderboardHandles.length > 10 ? ' …' : ''}`);
    } else if (r && r.error) {
      // Never swallow this: a 401/403 here means the account is restricted and
      // the crawl will ingest nothing. Reported via the heartbeat.
      noteApiFailure(r.error);
      console.error(`[SCRAPER] leaderboard rejected: ${r.error}`);
    }
  } catch (e) {
    console.error(`[SCRAPER] leaderboard fetch error: ${e.message}`);
  }
  return leaderboardHandles;
}

// ─── Scraper health heartbeat (consumed by ScraperHealthCron) ───────────────
async function sendHeartbeat(info) {
  try {
    await axios.post(`${LOCAL_API}/api/fomo/scraper-heartbeat`, info, { timeout: 5000 });
  } catch (e) {
    console.error(`[SCRAPER] heartbeat failed: ${e.message}`);
  }
}

// ─── Forward swaps to the local ingestion API ───────────────────────────────
const seenSwapIds = new Set();
async function forwardSwaps(handle, data) {
  const swaps = data?.responseObject?.swaps;
  if (!Array.isArray(swaps) || swaps.length === 0) return 0;
  const toSend = [];
  for (const s of swaps) {
    if (!s.id || seenSwapIds.has(s.id)) continue;
    seenSwapIds.add(s.id);
    toSend.push(s);
    if (seenSwapIds.size > 100000) seenSwapIds.clear();
  }
  if (toSend.length === 0) return 0;

  try {
    await axios.post(`${LOCAL_API}/api/fomo/trade-event`,
      { fomoHandle: handle, data: { ...data, responseObject: { swaps: toSend } } },
      { timeout: 10000 });
    console.log(`[SCRAPER] → @${handle} ${toSend.length} swaps forwarded`);
  } catch (e) {
    console.error(`[SCRAPER] forward failed for @${handle}: ${e.message}`);
  }
  return toSend.length;
}

// ─── Resolve handle → address into FomoIdentity (authority source) ────────────
// The address comes from FOMO's own authenticated API
// (prod-api.fomo.family/v2/users/userHandle/{handle} → responseObject.address),
// the same field the browser extension reads. Sent once per address change.
const seenAddresses = new Map();
async function forwardIdentity(handle, address) {
  if (!address) return;
  if (seenAddresses.get(handle) === address) return;
  try {
    await axios.post(`${LOCAL_API}/api/fomo/identity-resolve`,
      {
        handle,
        address,
        source: 'SCRAPER_DIRECT_API',
        evidence: {
          endpoint: 'prod-api.fomo.family/v2/users/userHandle/{handle}',
          field: 'responseObject.address',
          observedAt: new Date().toISOString(),
        },
      },
      { timeout: 8000 });
    seenAddresses.set(handle, address); // mark only on success → failures retry next pass
    console.log(`[SCRAPER] ✅ resolved @${handle} → ${address.slice(0, 8)}…`);
  } catch (e) {
    console.error(`[SCRAPER] resolve failed for @${handle}: ${e.message}`);
  }
}

// ─── API authorization tracking ─────────────────────────────────────────────
// A restricted/blocked FOMO account answers 401/403 even though the JWT itself
// is valid (a bogus token gives 401 from the JWT middleware, a valid token from
// a restricted account gives 403 from the authorization layer). That used to be
// swallowed and looked like a quiet "0 swaps" pass for days, so we track it and
// report it in the heartbeat → ScraperHealthCron alerts immediately.
let apiFailStatus = 0;
let apiFailCount = 0;
let apiOkStreak = 0;

function noteApiFailure(errMsg) {
  const m = /(\d{3})/.exec(String(errMsg || ''));
  const status = m ? parseInt(m[1], 10) : 0;
  if (status >= 400) {
    apiFailStatus = status;
    apiFailCount++;
    apiOkStreak = 0;
  }
}

function noteApiSuccess() {
  apiOkStreak++;
  apiFailStatus = 0;
  apiFailCount = 0;
}

// ─── Browser lifecycle (self-healing) ───────────────────────────────────────
// The headless renderer eventually dies (detached frame / crashed target) while
// the Node process keeps running healthy. reBootstrap() then fails forever
// because it keeps navigating the SAME dead page, so the access token can never
// be refreshed — on 2026-09-10 that produced a 3-day silent outage. Fix:
// relaunch the browser (fresh page + re-injected session) instead of retrying a
// page that is gone for good.
let pageRef = null;
let lastRelaunchAt = 0;
const RELAUNCH_COOLDOWN_MS = 60000; // never relaunch in a tight loop

const LAUNCH_ARGS = [
  '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
  '--disable-blink-features=AutomationControlled',
  '--disable-web-security',
];

// Chromium leaves Singleton* lock files behind when it crashes; a stale lock
// makes the relaunch fail, so clear them before launching.
function clearProfileLocks() {
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { fs.unlinkSync(path.join(PROFILE_DIR, f)); } catch (e) { /* absent */ }
  }
}

async function launchBrowser() {
  clearProfileLocks();
  const browser = await puppeteer.launch({
    headless: 'new',
    userDataDir: PROFILE_DIR,
    args: LAUNCH_ARGS,
    defaultViewport: { width: 1920, height: 1080 },
  });
  const page = await browser.newPage();
  await setupPage(page);
  return { browser, page };
}

// Injects the persisted Privy session (localStorage + cookies) into a page.
async function prepareSession(page) {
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
    console.log(`[SCRAPER] injecting ${Object.keys(ls).length} localStorage keys (privy session)`);
  } else {
    console.warn('[SCRAPER] WARNING: no localStorage injected — Privy will not authenticate.');
  }

  const cookies = loadCookies();
  if (cookies.length > 0) {
    try { await page.setCookie(...cookies); } catch (e) { console.error(`[SCRAPER] setCookie warning: ${e.message}`); }
    console.log(`[SCRAPER] loaded ${cookies.length} session cookies`);
  } else {
    console.warn('[SCRAPER] WARNING: no cookies loaded.');
  }
}

// Relaunches the browser, re-injects the session and waits for a fresh token.
// Returns the token on success, or null when even a brand-new browser cannot
// get one (Privy session revoked / account restricted → needs a new export).
async function relaunchBrowser(reason) {
  if (Date.now() - lastRelaunchAt < RELAUNCH_COOLDOWN_MS) return null;
  lastRelaunchAt = Date.now();
  console.error(`[SCRAPER] ♻️  relaunching browser — reason: ${reason}`);

  const deadPage = pageRef;
  pageRef = null;
  try {
    const deadBrowser = deadPage ? deadPage.browser() : null;
    if (deadBrowser) await deadBrowser.close().catch(() => {});
  } catch (e) { /* browser already dead */ }

  try {
    const { page } = await launchBrowser();
    pageRef = page;
    await prepareSession(page);
    await safeGoto(page, FOMO_HOME, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.error('[SCRAPER] home nav error:', e.message));
    await sleep(BOOTSTRAP_MS);
    const t = await waitForFreshToken(page);
    const exp = decodeExp(t);
    if (t && exp && exp > Date.now() / 1000) {
      console.log(`[SCRAPER] ♻️  browser relaunched OK — token ready (exp ${new Date(exp * 1000).toISOString()})`);
      await persistSession(page, 'relaunch');
      await safeGoto(page, 'about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      return t;
    }
    console.error('[SCRAPER] relaunch: no fresh token after restart (session revoked / account restricted)');
    return null;
  } catch (e) {
    console.error(`[SCRAPER] relaunch failed: ${e.message}`);
    return null;
  }
}

// ─── Crawl mode (direct API) ────────────────────────────────────────────────
async function crawlMode(browser) {
  const handles = loadHandles();
  console.log(`[SCRAPER] crawl handles (${handles.length}): ${handles.slice(0, 10).join(', ')}${handles.length > 10 ? ' …' : ''}`);

  const page = await browser.newPage();
  await setupPage(page);
  pageRef = page; // self-healing: relaunchBrowser() swaps this reference

  await prepareSession(page);

  // Load fomo.family once so Privy boots and refreshes the access token.
  await safeGoto(page, FOMO_HOME, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.error('[SCRAPER] home nav error:', e.message));
  console.log(`[SCRAPER] waiting ${BOOTSTRAP_MS}ms for Privy auth bootstrap…`);
  await sleep(BOOTSTRAP_MS);

  // Wait for a fresh token (the Privy SDK refreshes it after bootstrap).
  const token0 = await waitForFreshToken(page);
  const exp0 = decodeExp(token0);
  if (token0 && exp0 && exp0 > Date.now() / 1000) {
    console.log(`[SCRAPER] token ready (exp ${new Date(exp0 * 1000).toISOString()})`);
  } else {
    console.warn(`[SCRAPER] no fresh token at startup (exp ${exp0 ? new Date(exp0 * 1000).toISOString() : 'unknown'}) — will re-bootstrap on first pass.`);
  }

  // Persist whatever Privy already rotated during bootstrap (safety net — the
  // real write-backs happen on each reBootstrap below).
  if (token0) await persistSession(page, 'boot');

  // Drop the heavy SPA — it crashes after ~45s in headless. We only need the
  // token + --disable-web-security + the Origin header for the API calls.
  await safeGoto(page, 'about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});

  // Re-bootstrap on fomo.family to get a fresh token (needed only when the
  // token is about to expire; it lasts ~2h). Returns null when Privy fails to
  // produce a fresh token (e.g. refresh_token expired) — the caller must skip
  // the pass rather than crawl with a dead token.
  async function reBootstrap() {
    try {
      await safeGoto(pageRef, FOMO_HOME, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.error('[SCRAPER] home nav error:', e.message));
      await sleep(BOOTSTRAP_MS);
      const t = await waitForFreshToken(pageRef);
      if (t) {
        // Persist the rotated privy state (refresh_token + access token + cookies)
        // while the page is still on fomo.family — so the next restart boots
        // with the CURRENT refresh token instead of the revoked one.
        await persistSession(pageRef, 'refresh');
      }
      await safeGoto(pageRef, 'about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      return t; // null → no fresh token (session likely expired)
    } catch (e) {
      // A detached-frame / crashed-target failure means the page is gone for
      // good: retrying it forever is what caused the 3-day outage, so relaunch
      // the whole browser instead (no-op when it is just a transient nav error).
      console.error(`[SCRAPER] reBootstrap failed (${e.message}) — skipping pass`);
      if (isDetachedFrame(e) || isDeadPageError(e)) {
        const tok = await relaunchBrowser(`reBootstrap: ${String(e.message).slice(0, 60)}`);
        if (tok) return tok;
      }
      await sleep(2000);
      try {
        await safeGoto(pageRef, 'about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      } catch (_) { /* page may be broken; the next failure triggers a relaunch */ }
      return null;
    }
  }

  let token = token0;
  let pass = 0;
  let totalForwarded = 0;
  let consecutiveRefreshFailures = 0; // ≥ RELAUNCH_AFTER_REFRESH_FAILURES → relaunch

  // Work-set mode: read the bot-configured limit (50|80|100) once at boot.
  workSetLimit = await fetchWorkSetConfig();
  if (workSetLimit) {
    console.log(`[SCRAPER] work-set mode ACTIVE — crawling top-${workSetLimit} (24h leaderboard) + curated overlay, refreshed hourly.`);
  } else {
    console.log(`[SCRAPER] work-set mode OFF — crawling ${handles.length} static handles (legacy priority + full passes).`);
  }

  // Initial heartbeat so ScraperHealthCron knows we're alive during the slow first pass.
  await sendHeartbeat({
    lastPassAt: Date.now(),
    tokenExp: decodeExp(token0),
    handlesCount: workSetLimit ? workSetLimit : handles.length,
    found: 0,
    totalForwarded: 0,
    pass: 0,
    refreshFailing: false, // clear any stale failure flag from a previous run
    apiFailStatus: 0,
    apiFailCount: 0,
  });

  while (true) {
    pass++;
    const exp = decodeExp(token);
    if (!exp || exp <= Date.now() / 1000 + 300) {
      console.log('[SCRAPER] token stale — re-bootstrapping…');
      const fresh = await reBootstrap();
      const e2 = decodeExp(fresh);
      if (!fresh || !e2 || e2 <= Date.now() / 1000) {
        consecutiveRefreshFailures++;
        console.error(`[SCRAPER] token refresh FAILED (exp ${e2 ? new Date(e2 * 1000).toISOString() : 'unknown'}) — skipping pass #${pass} (fallo ${consecutiveRefreshFailures}/${RELAUNCH_AFTER_REFRESH_FAILURES}); Privy session expired or browser dead.`);
        // Keep the heartbeat alive but report the stale/absent token so
        // ScraperHealthCron flags the expired session.
        await sendHeartbeat({
          lastPassAt: Date.now(),
          tokenExp: decodeExp(token) ?? 1,
          refreshFailing: true,
          refreshFailedAt: Date.now(),
          handlesCount: handles.length,
          found: 0,
          totalForwarded,
          pass,
          apiFailStatus,
          apiFailCount,
        });
        // A dead renderer can never refresh: relaunch the browser instead of
        // looping on an unusable page until someone notices.
        if (consecutiveRefreshFailures >= RELAUNCH_AFTER_REFRESH_FAILURES) {
          const tok = await relaunchBrowser(`${consecutiveRefreshFailures} refrescos fallidos seguidos`);
          consecutiveRefreshFailures = 0;
          if (tok) {
            token = tok;
            continue; // fresh page+token → crawl immediately
          }
        }
        if (ONCE) break;
        await sleep(CRAWL_INTERVAL_MS);
        continue;
      }
      consecutiveRefreshFailures = 0;
      token = fresh;
      console.log(`[SCRAPER] token refreshed (exp ${new Date(e2 * 1000).toISOString()})`);
    }

    let found = 0;

    // ── Work-set refresh: re-read the bot config every pass (cheap localhost
    // call) so a change from the bot applies within one crawl cycle. Rebuild the
    // set when the limit changed, when empty, or when the hourly refresh is due.
    const prevLimit = workSetLimit;
    workSetLimit = await fetchWorkSetConfig();
    const workSetActive = !!workSetLimit;
    if (workSetActive && (workSetLimit !== prevLimit || workSetHandles.length === 0 || Date.now() - workSetFetchedAt >= WORK_SET_REFRESH_MS)) {
      const lb = await refreshLeaderboard(pageRef, token, workSetLimit, true);
      const tt = await fetchTopTraders();
      workSetHandles = mergeWorkSet(tt, lb, workSetLimit);
      workSetFetchedAt = Date.now();
      console.log(`[SCRAPER] work-set top-${workSetLimit}: ${workSetHandles.length} handles (${lb.length} leaderboard + ${tt.length} curated)`);
    }
    if (workSetLimit !== prevLimit) {
      console.log(`[SCRAPER] work-set limit changed: ${prevLimit || 'off'} → ${workSetLimit || 'off'}`);
    }

    let crawlList;
    let isFullPass;
    if (workSetActive) {
      // Work-set mode: crawl the leaderboard top-N + curated overlay every pass
      // (fast cadence). Fall back to the static file if the leaderboard is empty.
      crawlList = workSetHandles.length > 0 ? workSetHandles : handles;
      isFullPass = false;
    } else {
      // Legacy mode: priority passes + periodic full pass over the static file.
      isFullPass = FULL_PASS_EVERY <= 1 || pass === 1 || pass % FULL_PASS_EVERY === 0;
      const lbHandles = isFullPass ? leaderboardHandles : await refreshLeaderboard(pageRef, token, PRIORITY_SIZE);
      const topTraders = isFullPass ? [] : await fetchTopTraders();
      crawlList = pickHandles(handles, pass, lbHandles, topTraders);
    }
    if (crawlList.length !== handles.length) {
      console.log(`[SCRAPER] pass #${pass} ${workSetActive ? 'work-set' : 'priority'} crawl (${crawlList.length}/${handles.length} handles)`);
    }
    let deadPage = false; // set when the renderer dies mid-pass → relaunch below
    for (const handle of crawlList) {
      let res;
      try {
        res = await fetchSwaps(pageRef, token, handle);
      } catch (e) {
        console.error(`[SCRAPER] @${handle} fetch error: ${e.message}`);
        res = null;
        // The browser/renderer is gone: stop burning the pass and relaunch now
        // instead of waiting for the token to go stale (up to ~1h of nothing).
        if (isDetachedFrame(e) || isDeadPageError(e)) { deadPage = true; break; }
      }
      if (res) {
        if (res.error) {
          // A restricted/blocked account answers 401/403 here while the JWT is
          // still valid. Log it (capped) and report it in the heartbeat so this
          // cannot masquerade as a quiet "0 swaps" pass for days.
          noteApiFailure(res.error);
          if ((apiFailStatus === 401 || apiFailStatus === 403) && apiFailCount <= 3) {
            console.error(`[SCRAPER] ❌ API ${apiFailStatus} on @${handle} (${res.error}) — cuenta restringida / sin autorización`);
          }
        }
        if (res.address) await forwardIdentity(handle, res.address);
        if (res.data) {
          noteApiSuccess();
          const n = await forwardSwaps(handle, res.data);
          found += n;
          totalForwarded += n;
          recordActivity(handle, n);
        }
      }
      await sleep(HANDLE_DELAY_MS + jitter(HANDLE_JITTER_MS));
    }

    console.log(`[SCRAPER] pass #${pass} done — ${found} new swaps (total ${totalForwarded})`);

    // Heartbeat after every pass → ScraperHealthCron can detect crash/stale session.
    await sendHeartbeat({
      lastPassAt: Date.now(),
      tokenExp: decodeExp(token),
      handlesCount: workSetActive ? crawlList.length : handles.length,
      found,
      totalForwarded,
      pass,
      refreshFailing: false, // explicit: a completed pass means the refresh is working
      apiFailStatus,
      apiFailCount,
    });

    // Self-healing: the renderer died while crawling → relaunch and keep going.
    if (deadPage) {
      const tok = await relaunchBrowser('pasada con la página/renderer muerto');
      if (tok) { token = tok; continue; }
    }

    if (ONCE) break;
    await sleep((isFullPass ? CRAWL_INTERVAL_MS : PRIORITY_INTERVAL_MS) + jitter(PASS_JITTER_MS));
  }

  console.log('[SCRAPER] pass complete.');
}

// ─── Main ────────────────────────────────────────────────────────────────────
async function main() {
  const browser = await puppeteer.launch({
    headless: 'new',
    userDataDir: PROFILE_DIR,
    args: [
      '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--disable-web-security',
    ],
    defaultViewport: { width: 1920, height: 1080 },
  });

  await crawlMode(browser);
  await browser.close();
}

main().catch((e) => {
  console.error('[SCRAPER] fatal:', e.message);
  process.exit(1);
});
