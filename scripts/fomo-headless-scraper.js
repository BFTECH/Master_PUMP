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

// ─── Request budget (discretion without losing effectiveness) ───────────────
// The 2026-09-10 restriction came from polling every work-set handle in lockstep
// every minute: 2 remote calls per handle (userHandle + swaps) x 80 handles
// every ~60s => ~160 calls/pass, ~45/min, ~64k/day. That is 5-10x the whole
// footprint of the real app (whose panels refetch every 10-30s) and, worse, it
// is a fixed, perfectly periodic, 24/7 pattern in a fixed order. Two layers fix
// it without touching signal latency:
//   1) handle->userId cache  : userId/wallet are stable, so 2 calls become 1.
//   2) hot/warm/cold tiers   : poll by observed activity instead of hitting
//                              the full set every pass.
// See scripts/fomo-headless-scraper.js notes; knobs are env-overridable so the
// cadence can be retuned without a deploy.
const IDENTITY_CACHE_FILE = process.env.FOMO_SCRAPER_IDENTITY_CACHE || path.join(__dirname, '..', 'fomo_scraper_identities.json');
const HANDLE_ID_TTL_MS = parseInt(process.env.FOMO_SCRAPER_HANDLE_ID_TTL_MS || String(24 * 3600 * 1000), 10); // 24h
const TIER_STATE_FILE = process.env.FOMO_SCRAPER_TIER_STATE || path.join(__dirname, '..', 'fomo_scraper_tiers.json');
const HOT_WINDOW_MS = parseInt(process.env.FOMO_SCRAPER_HOT_WINDOW_MS || String(2 * 3600 * 1000), 10);   // traded < 2h ago
const WARM_WINDOW_MS = parseInt(process.env.FOMO_SCRAPER_WARM_WINDOW_MS || String(72 * 3600 * 1000), 10); // traded < 72h ago
const HOT_EVERY_MS = parseInt(process.env.FOMO_SCRAPER_HOT_EVERY_MS || '60000', 10);      // hot  → every pass (~60-90s)
const WARM_EVERY_MS = parseInt(process.env.FOMO_SCRAPER_WARM_EVERY_MS || '240000', 10);    // warm → ~every 4 min
const COLD_MIN_MS = parseInt(process.env.FOMO_SCRAPER_COLD_MIN_MS || '1800000', 10);       // cold → rotating shard, 30-60 min
const COLD_MAX_MS = parseInt(process.env.FOMO_SCRAPER_COLD_MAX_MS || '3600000', 10);
const PASS_MAX_HANDLES = parseInt(process.env.FOMO_SCRAPER_PASS_MAX_HANDLES || '60', 10);  // hard bound per pass

// ─── Request budget 3/3: non-metronomic cadence, daily ceiling, coffee breaks ─
// Three levers on the *shape* of the traffic, not just its volume:
//   1. Weighted cadence — the wait between passes is drawn from a distribution
//      instead of a fixed 90s. A metronome with an exact period is a signature
//      in itself; the mean stays ~95s, so this costs no freshness at all.
//   2. Daily ceiling — a hard per-24h request budget. When the projected pace
//      would blow it, the wait stretches (bounded) instead of hammering through
//      a throttle — grinding during a soft block is what turns it permanent.
//   3. Coffee breaks — an occasional 3-6 min pause every 20-30 min, like a
//      person who leaves the tab open and steps away.
const BUDGET_STATE_FILE = process.env.FOMO_SCRAPER_BUDGET_STATE || path.join(__dirname, '..', 'fomo_scraper_budget.json');
// 24000/day = 1000 req/h. The current cadence (≈104s wait + ~50s pass, ~53
// req/pass) implies ~1240 req/h ≈ 30K/day, so this ceiling genuinely bites: it
// stretches the cycle from ~150s to ~190s (−20% volume) while keeping the HOT
// detection p95 well under the 349s measured before the tiers. Lower it (e.g.
// 20000 → cycle ~229s) to be more discreet, raise it (30000 → no stretch at
// all) to prioritise freshness. 0 = ceiling off.
const DAY_BUDGET = parseInt(process.env.FOMO_SCRAPER_DAY_BUDGET || '24000', 10); // FOMO API requests per rolling 24h (0 = off)
const BUDGET_MAX_STRETCH = parseFloat(process.env.FOMO_SCRAPER_BUDGET_MAX_STRETCH || '4');
const BUDGET_EXHAUSTED_SLEEP_MS = parseInt(process.env.FOMO_SCRAPER_BUDGET_EXHAUSTED_SLEEP_MS || String(15 * 60 * 1000), 10);
const BREAK_EVERY_MIN_MS = parseInt(process.env.FOMO_SCRAPER_BREAK_EVERY_MIN_MS || String(20 * 60 * 1000), 10);
const BREAK_EVERY_MAX_MS = parseInt(process.env.FOMO_SCRAPER_BREAK_EVERY_MAX_MS || String(30 * 60 * 1000), 10);
const BREAK_MIN_MS = parseInt(process.env.FOMO_SCRAPER_BREAK_MIN_MS || String(3 * 60 * 1000), 10);
const BREAK_MAX_MS = parseInt(process.env.FOMO_SCRAPER_BREAK_MAX_MS || String(6 * 60 * 1000), 10);

// 'ms:weight,…' — weights only need to be proportional (normalised internally).
function parseCadence(spec, fallback) {
  const out = [];
  for (const part of String(spec || '').split(',')) {
    const [ms, w] = part.split(':');
    const m = parseInt(ms, 10);
    const weight = parseFloat(w);
    if (Number.isFinite(m) && m > 0 && Number.isFinite(weight) && weight > 0) out.push({ ms: m, w: weight });
  }
  return out.length > 0 ? out : fallback;
}
const CADENCE = parseCadence(process.env.FOMO_SCRAPER_CADENCE, [
  { ms: 60000, w: 0.30 }, { ms: 90000, w: 0.35 }, { ms: 120000, w: 0.25 }, { ms: 180000, w: 0.10 },
]); // mean ≈ 97s (before: fixed 90s)
const PRIORITY_CADENCE = parseCadence(process.env.FOMO_SCRAPER_PRIORITY_CADENCE, [
  { ms: 45000, w: 0.35 }, { ms: 60000, w: 0.40 }, { ms: 90000, w: 0.25 },
]); // mean ≈ 62s (before: fixed 60s)
const randomBetween = (a, b) => a + Math.floor(Math.random() * (Math.max(a, b) - a + 1));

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

// ─── Request budget 1/2: handle → userId cache (halves the remote calls) ────
// Each poll used to cost TWO calls: /v2/users/userHandle/{handle} (to learn the
// userId + wallet) and /v2/users/{id}/swaps. The userId/wallet pair is stable
// (846 identities resolved in Mongo, a single wallet change ever), so caching it
// cuts the footprint in half with ZERO latency cost: same endpoint for swaps,
// same freshness. Entries are re-verified once per HANDLE_ID_TTL_MS (24h) so a
// changed userId self-heals within a day, and a 404 on a cached id invalidates
// the entry immediately (see the crawl loop).
const identityCache = new Map(); // handle -> { id, address, idAt }
let identityCacheDirty = false;

function loadIdentityCache() {
  try {
    if (!fs.existsSync(IDENTITY_CACHE_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(IDENTITY_CACHE_FILE, 'utf-8'));
    for (const [h, v] of Object.entries(parsed || {})) {
      if (v && v.id) identityCache.set(h, { id: String(v.id), address: v.address || null, idAt: Number(v.idAt) || 0 });
    }
    console.log(`[SCRAPER] identity cache: ${identityCache.size} handle→userId entries loaded`);
  } catch (e) {
    console.warn(`[SCRAPER] identity cache load failed: ${e.message}`);
  }
}

function saveIdentityCache() {
  if (!identityCacheDirty) return;
  try {
    const out = {};
    for (const [h, v] of identityCache) out[h] = v;
    const tmp = IDENTITY_CACHE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, IDENTITY_CACHE_FILE);
    identityCacheDirty = false;
  } catch (e) {
    console.warn(`[SCRAPER] identity cache save failed: ${e.message}`);
  }
}

function rememberIdentity(handle, id, address) {
  if (!id) return;
  const prev = identityCache.get(handle);
  const addr = address || (prev && prev.address) || null;
  if (prev && prev.id === String(id) && prev.address === addr) return;
  identityCache.set(handle, { id: String(id), address: addr, idAt: Date.now() });
  identityCacheDirty = true;
}

// Returns the cached entry only while it is fresh; a stale entry is re-verified
// by the next poll (which pays the userHandle lookup once per 24h).
function cachedIdentity(handle) {
  const e = identityCache.get(handle);
  if (!e || !e.id) return null;
  if (Date.now() - e.idAt > HANDLE_ID_TTL_MS) return null;
  return e;
}

// ─── Request budget 2/2: hot/warm/cold polling tiers ────────────────────────
// Activity is bursty and concentrated: of 307 handles that traded in 30 days,
// only 51 traded on >=3 days and 176 on a single day — so hitting all 80 every
// minute buys nothing for the dormant ones. Tiers keep the tight cadence exactly
// where it matters (the $45K market-cap ceiling penalises late detection) and
// spread the rest over a rotating shard:
//   HOT  (traded <2h ago)  → every pass (~60-90s)
//   WARM (traded <72h ago) → ~every 4 min
//   COLD (dormant)         → rotating shard, once every 30-60 min
// A handle that produces new swaps is promoted to HOT, so a trader waking up
// gets the fast cadence on the very next pass. Unknown handles (new leaderboard
// entries, first boot) are due immediately, so the baseline is still learned.
const tierState = new Map(); // handle -> { lastActivityAt, lastPolledAt, nextDueAt, polls, swaps, tier }
let tierStateDirty = false;

function loadTierState() {
  try {
    if (!fs.existsSync(TIER_STATE_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(TIER_STATE_FILE, 'utf-8'));
    for (const [h, v] of Object.entries(parsed || {})) {
      if (v) tierState.set(h, {
        lastActivityAt: Number(v.lastActivityAt) || 0,
        lastPolledAt: Number(v.lastPolledAt) || 0,
        nextDueAt: Number(v.nextDueAt) || 0,
        polls: Number(v.polls) || 0,
        swaps: Number(v.swaps) || 0,
        tier: v.tier || 'cold',
      });
    }
    console.log(`[SCRAPER] tier state: ${tierState.size} handles loaded (${tierCounts().hot} hot / ${tierCounts().warm} warm / ${tierCounts().cold} cold)`);
  } catch (e) {
    console.warn(`[SCRAPER] tier state load failed: ${e.message}`);
  }
}

function saveTierState() {
  if (!tierStateDirty) return;
  try {
    const out = {};
    for (const [h, v] of tierState) out[h] = v;
    const tmp = TIER_STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, TIER_STATE_FILE);
    tierStateDirty = false;
  } catch (e) {
    console.warn(`[SCRAPER] tier state save failed: ${e.message}`);
  }
}

// ─── Request budget: persisted counters ─────────────────────────────────────
// Rolling 24h window of the requests actually sent to FOMO's API (only
// prod-api.fomo.family — Privy token refreshes are a different host and are not
// counted). Persisted so a restart/crash-loop cannot reset the ceiling and spend
// 2× the budget unnoticed.
const budgetState = { spent: 0, windowStart: Date.now(), lastBreakAt: 0, nextBreakAt: 0, passes: 0, lastPassReqs: 0, lastPassMs: 0 };
let budgetDirty = false;
let passRequests = 0; // requests spent in the current pass (resets each pass)

function loadBudgetState() {
  try {
    if (DAY_BUDGET > 0 && fs.existsSync(BUDGET_STATE_FILE)) {
      const v = JSON.parse(fs.readFileSync(BUDGET_STATE_FILE, 'utf-8')) || {};
      budgetState.spent = Number(v.spent) || 0;
      budgetState.windowStart = Number(v.windowStart) || Date.now();
      budgetState.lastBreakAt = Number(v.lastBreakAt) || 0;
      budgetState.nextBreakAt = Number(v.nextBreakAt) || 0;
      budgetState.passes = Number(v.passes) || 0;
      budgetState.lastPassReqs = Number(v.lastPassReqs) || 0;
      budgetState.lastPassMs = Number(v.lastPassMs) || 0;
      console.log(`[SCRAPER] budget: ${budgetState.spent}/${DAY_BUDGET} requests in the current 24h window (${budgetState.lastPassReqs} req/last pass)`);
    }
  } catch (e) {
    console.warn(`[SCRAPER] budget state load failed: ${e.message}`);
  }
}

function saveBudgetState() {
  if (!budgetDirty) return;
  try {
    const tmp = BUDGET_STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(budgetState));
    fs.renameSync(tmp, BUDGET_STATE_FILE);
    budgetDirty = false;
  } catch (e) {
    console.warn(`[SCRAPER] budget state save failed: ${e.message}`);
  }
}

function rollBudgetWindow(now) {
  if (DAY_BUDGET <= 0) return;
  if (now - budgetState.windowStart >= 24 * 3600 * 1000) {
    console.log(`[SCRAPER] budget window rolled — ${budgetState.spent} requests in the previous 24h (ceiling ${DAY_BUDGET}, ${budgetState.passes} passes)`);
    budgetState.spent = 0;
    budgetState.windowStart = now;
    budgetState.passes = 0;
    budgetDirty = true;
  }
}

// Single accounting point for every FOMO API request we make.
function noteRequests(n) {
  const count = Number(n) || 0;
  if (count <= 0) return;
  passRequests += count;
  if (DAY_BUDGET > 0) {
    budgetState.spent += count;
    budgetDirty = true;
  }
}

// Weighted draw: same mean as the old fixed interval, non-metronomic shape.
function drawCadence(isFullPass) {
  const table = isFullPass ? CADENCE : PRIORITY_CADENCE;
  const total = table.reduce((a, o) => a + o.w, 0);
  let r = Math.random() * total;
  for (const o of table) { r -= o.w; if (r <= 0) return o.ms; }
  return table[table.length - 1].ms;
}

// Stretches the wait when the projected pace would exhaust the ceiling before
// the window ends. Uses the LAST pass's real request count (not a guess), so a
// pass that only polled 12 handles does not reserve budget for 60.
function budgetAdjustedWait(baseMs, now) {
  if (DAY_BUDGET <= 0) return baseMs;
  const remaining = DAY_BUDGET - budgetState.spent;
  if (remaining <= 0) return BUDGET_EXHAUSTED_SLEEP_MS;
  const hoursLeft = Math.max(0.05, (budgetState.windowStart + 24 * 3600 * 1000 - now) / 3600000);
  const allowedPerHour = remaining / hoursLeft;
  const nextCost = Math.max(1, budgetState.lastPassReqs || 1);
  // The budget caps the whole CYCLE (wait + pass), not just the wait: using the
  // wait alone would land ~20% under the ceiling because the pass itself also
  // spends. lastPassMs is the measured duration of the previous pass.
  const cycleNeeded = (nextCost / allowedPerHour) * 3600000;
  const waitNeeded = cycleNeeded - (budgetState.lastPassMs || 0);
  return Math.min(Math.max(baseMs, waitNeeded), baseMs * BUDGET_MAX_STRETCH);
}

// Returns the break length in ms when one is due (0 otherwise).
function dueBreakMs(now) {
  if (BREAK_MAX_MS <= 0 || BREAK_MAX_MS < BREAK_MIN_MS) return 0;
  if (!budgetState.nextBreakAt) budgetState.nextBreakAt = now + randomBetween(BREAK_EVERY_MIN_MS, BREAK_EVERY_MAX_MS);
  return now >= budgetState.nextBreakAt ? randomBetween(BREAK_MIN_MS, BREAK_MAX_MS) : 0;
}

// Last trade time of a handle, straight from the swaps payload (swap.createdAt
// is FOMO's own trade timestamp). Using the payload instead of "we just saw it"
// keeps the tiers honest across restarts, when the in-memory seen-swap set is
// empty and every recent swap looks new.
function lastTradeAt(data) {
  const swaps = data && data.responseObject && Array.isArray(data.responseObject.swaps)
    ? data.responseObject.swaps : null;
  if (!swaps || swaps.length === 0) return 0;
  const now = Date.now();
  let mx = 0;
  for (const s of swaps) {
    const t = Date.parse(s && s.createdAt);
    // Ignore unparseable/clock-skewed values so one bad row can't fake activity.
    if (!isNaN(t) && t <= now + 5 * 60 * 1000 && t > mx) mx = t;
  }
  return mx;
}

function tierOf(handle, now) {
  const s = tierState.get(handle);
  if (!s || !s.lastActivityAt) return 'cold';
  if (now - s.lastActivityAt <= HOT_WINDOW_MS) return 'hot';
  if (now - s.lastActivityAt <= WARM_WINDOW_MS) return 'warm';
  return 'cold';
}

function tierCounts() {
  const c = { hot: 0, warm: 0, cold: 0 };
  for (const h of tierState.keys()) c[tierOf(h, Date.now())]++;
  return c;
}

// Records the poll outcome and schedules the next visit for this handle.
// ±25% spread on the periodic tiers so no two cycles are identical.
function scheduleNext(handle, now, lastTradeMs, newSwaps) {
  const s = tierState.get(handle) || { lastActivityAt: 0, lastPolledAt: 0, nextDueAt: 0, polls: 0, swaps: 0, tier: 'cold' };
  s.lastPolledAt = now;
  s.polls += 1;
  if (newSwaps > 0) s.swaps += newSwaps;
  if (lastTradeMs > s.lastActivityAt) s.lastActivityAt = lastTradeMs;
  // Store BEFORE computing the tier: tierOf() reads the map, so on the very
  // first poll of a handle the entry must already exist or an active trader
  // would be misclassified as COLD (30-60 min) on its first visit.
  tierState.set(handle, s);
  const spread = (base) => Math.round(base * (0.75 + Math.random() * 0.5));
  const tier = tierOf(handle, now);
  s.tier = tier;
  s.nextDueAt = now + (tier === 'hot' ? spread(HOT_EVERY_MS)
    : tier === 'warm' ? spread(WARM_EVERY_MS)
    : COLD_MIN_MS + jitter(COLD_MAX_MS - COLD_MIN_MS));
  tierStateDirty = true;
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Picks the handles due right now: hot first (latency), then warm/cold most
// overdue (fair rotation). The order inside each tier is shuffled because a
// repetition of the exact same sequence every cycle is itself a fingerprint.
function selectDueHandles(pool, now, limit = PASS_MAX_HANDLES) {
  const due = [];
  let deferred = 0;
  for (const h of pool) {
    const s = tierState.get(h);
    const next = s && s.nextDueAt ? s.nextDueAt : 0; // unknown → due immediately
    if (next > now) { deferred++; continue; }
    due.push({ h, next, tier: tierOf(h, now) });
  }
  const rank = { hot: 0, warm: 1, cold: 2 };
  due.sort((a, b) => (rank[a.tier] - rank[b.tier]) || (a.next - b.next));
  const taken = due.slice(0, limit);
  const byTier = { hot: [], warm: [], cold: [] };
  for (const d of taken) byTier[d.tier].push(d.h);
  return {
    handles: [...shuffle(byTier.hot), ...shuffle(byTier.warm), ...shuffle(byTier.cold)],
    hot: byTier.hot.length,
    warm: byTier.warm.length,
    cold: byTier.cold.length,
    due: due.length,
    deferred,
    pool: pool.length,
    // Pool position (1 = best) attached to every poll as latency-probe context.
    rank: new Map(pool.map((h, i) => [h, i + 1])),
  };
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
// `cachedId` (from the identity cache) skips the userHandle lookup, halving the
// per-poll cost: the userId is stable, so only the swaps call is needed. When a
// cached id is used we also return the cached wallet so identity stays in sync.
async function fetchSwaps(page, token, handle, cachedId = null) {
  return safeEvaluate(page, async ({ api, token, handle, cachedId }) => {
    const H = {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      // FOMO expects numeric chain IDs joined by commas (see chains-9f2hf8KG.js
      // `Wt()` = [56,143,4663,8453,1399811149].join(',')); "solana" is not a
      // valid value and made /swaps return an empty list for every handle.
      'X-Supported-Chains': '56,143,4663,8453,1399811149',
    };
    let id = cachedId || null;
    let address = null;
    // reqs = real HTTP calls this poll costs, reported to the Node side for the
    // daily budget. With a cached userId it is 1 (/swaps only).
    const reqs = cachedId ? 1 : 2;
    if (!id) {
      const u = await fetch(`${api}/v2/users/userHandle/${handle}`, { headers: H });
      if (u.status !== 200) return { error: 'userHandle status ' + u.status, reqs: 1 };
      const ud = await u.json();
      id = ud?.responseObject?.id;
      if (!id) return { error: 'no userId for ' + handle, reqs: 1 };
      // FOMO's authoritative wallet for this handle (the user's connected/identity
      // wallet). Resolved even when the handle has no recent swaps.
      address = ud?.responseObject?.address || null;
    }
    const s = await fetch(`${api}/v2/users/${id}/swaps`, { headers: H });
    if (s.status !== 200) return { error: 'swaps status ' + s.status, id, reqs };
    const sd = await s.json();
    return { id, address, data: sd, reqs };
  }, { api: FOMO_API, token, handle, cachedId });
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
    noteRequests(1); // the leaderboard endpoint was actually hit (not the TTL cache)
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
async function forwardSwaps(handle, data, probe = null) {
  const swaps = data?.responseObject?.swaps;
  if (!Array.isArray(swaps) || swaps.length === 0) return 0;
  const toSend = [];
  for (const s of swaps) {
    if (!s.id || seenSwapIds.has(s.id)) continue;
    seenSwapIds.add(s.id);
    toSend.push(s);
    if (seenSwapIds.size > 100000) {
      const toDelete = seenSwapIds.size - 80000;
      let count = 0;
      for (const id of seenSwapIds) {
        seenSwapIds.delete(id);
        if (++count >= toDelete) break;
      }
    }
  }
  if (toSend.length === 0) return 0;

  try {
    await axios.post(`${LOCAL_API}/api/fomo/trade-event`,
      {
        fomoHandle: handle,
        // Latency probe (measurement only — nothing in the pipeline reads it to
        // make decisions): the moment this poll FIRST saw the swaps, which tier
        // scheduled the poll and where the handle sat in the work-set.
        detectedAt: new Date().toISOString(),
        tier: probe ? probe.tier : null,
        rank: probe ? probe.rank : null,
        pass: probe ? probe.pass : null,
        data: { ...data, responseObject: { swaps: toSend } },
      },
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

  // Request-budget state (survives restarts: the known userIds, the polling
  // tiers, the next-due schedule of every handle and the 24h request budget).
  loadIdentityCache();
  loadTierState();
  loadBudgetState();
  rollBudgetWindow(Date.now());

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
      // When the page is dead (detached frame / crashed target), don't try to
      // relaunch here — doing so consumed the 60s cooldown and prevented the
      // main loop's relaunch from firing. Let the consecutiveRefreshFailures
      // counter in the main loop handle escalation to relaunch → process.exit.
      console.error(`[SCRAPER] reBootstrap failed (${e.message}) — skipping pass`);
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
          // Terminal escalation: after 3× the relaunch threshold (default 9
          // consecutive failures), exit so PM2 restarts with a clean state.
          if (consecutiveRefreshFailures >= RELAUNCH_AFTER_REFRESH_FAILURES * 3) {
            console.error(`[SCRAPER] ☠️  ${consecutiveRefreshFailures} consecutive refresh failures — exiting for PM2 restart`);
            process.exit(1);
          }
          const tok = await relaunchBrowser(`${consecutiveRefreshFailures} refrescos fallidos seguidos`);
          if (tok) {
            consecutiveRefreshFailures = 0;
            token = tok;
            continue; // fresh page+token → crawl immediately
          }
          // Do NOT reset consecutiveRefreshFailures here — the relaunch failed,
          // so the counter must keep climbing toward the terminal exit threshold.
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
    passRequests = 0; // per-pass request accounting for the daily budget
    const passStartMs = Date.now();
    rollBudgetWindow(passStartMs);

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
    let tierInfo = null;
    if (workSetActive) {
      // Work-set mode: the pool is the leaderboard top-N + curated overlay, but
      // only the handles DUE right now are crawled (hot every pass, warm ~4min,
      // cold in a rotating 30-60min shard) instead of the whole set every
      // minute. Falls back to the static file if the leaderboard is empty.
      const pool = workSetHandles.length > 0 ? workSetHandles : handles;
      tierInfo = selectDueHandles(pool, Date.now());
      crawlList = tierInfo.handles;
      isFullPass = false;
    } else {
      // Legacy mode: priority passes + periodic full pass over the static file.
      isFullPass = FULL_PASS_EVERY <= 1 || pass === 1 || pass % FULL_PASS_EVERY === 0;
      const lbHandles = isFullPass ? leaderboardHandles : await refreshLeaderboard(pageRef, token, PRIORITY_SIZE);
      const topTraders = isFullPass ? [] : await fetchTopTraders();
      crawlList = pickHandles(handles, pass, lbHandles, topTraders);
    }
    if (workSetActive) {
      console.log(`[SCRAPER] pass #${pass} work-set crawl: ${crawlList.length}/${tierInfo.pool} due (hot ${tierInfo.hot}, warm ${tierInfo.warm}, cold ${tierInfo.cold}; ${tierInfo.deferred} deferred by tier)`);
      if (crawlList.length === 0) {
        // Nothing due this cycle (all tiers already served) — idle instead of
        // re-polling. This is the discretionary behaviour we want: quiet passes.
        console.log(`[SCRAPER] pass #${pass} idle — nothing due, sleeping before next cycle`);
      }
    } else if (crawlList.length !== handles.length) {
      console.log(`[SCRAPER] pass #${pass} priority crawl (${crawlList.length}/${handles.length} handles)`);
    }
    let deadPage = false; // set when the renderer dies mid-pass → relaunch below
    for (const handle of crawlList) {
      // Identity cache: skip the userHandle lookup when the userId is known.
      const cached = cachedIdentity(handle);
      let droppedCache = false;
      let res;
      try {
        res = await fetchSwaps(pageRef, token, handle, cached ? cached.id : null);
      } catch (e) {
        console.error(`[SCRAPER] @${handle} fetch error: ${e.message}`);
        res = null;
        // A failed poll still cost a request: count it (1, the conservative side).
        noteRequests(1);
        // The browser/renderer is gone: stop burning the pass and relaunch now
        // instead of waiting for the token to go stale (up to ~1h of nothing).
        if (isDetachedFrame(e) || isDeadPageError(e)) { deadPage = true; break; }
      }
      if (res) {
        // Budget accounting: 1 request per poll with a cached userId (2 only on
        // the once-a-day re-resolve). Counted even when the poll errored.
        noteRequests(res.reqs || 1);
        if (res.error) {
          // A restricted/blocked account answers 401/403 here while the JWT is
          // still valid. Log it (capped) and report it in the heartbeat so this
          // cannot masquerade as a quiet "0 swaps" pass for days.
          noteApiFailure(res.error);
          if ((apiFailStatus === 401 || apiFailStatus === 403) && apiFailCount <= 3) {
            console.error(`[SCRAPER] ❌ API ${apiFailStatus} on @${handle} (${res.error}) — cuenta restringida / sin autorización`);
          }
          // A cached userId that no longer resolves is dropped so the next poll
          // re-learns it instead of failing until the TTL expires. The id must
          // NOT be re-remembered below, or the bad entry would live another TTL.
          if (cached && /status 404/.test(res.error)) {
            identityCache.delete(handle);
            identityCacheDirty = true;
            droppedCache = true;
            console.warn(`[SCRAPER] cached userId for @${handle} rejected (404) — will re-resolve next pass`);
          }
        }
        // Learn/refresh the stable handle→userId mapping from the authoritative
        // response (no extra request when the cache already had it).
        if (!droppedCache) rememberIdentity(handle, res.id, res.address);
        const addr = res.address || (cached && cached.address) || null;
        if (addr) await forwardIdentity(handle, addr);
        let newSwaps = 0;
        if (res.data) {
          noteApiSuccess();
          // The tier that scheduled THIS poll (read before scheduleNext(), so it
          // is the frequency the swap was actually waited on — the number the
          // latency report attributes the detection delay to).
          // 'baseline' = first poll of a handle we had no state for (it was due
          // immediately, so no polling tier caused its latency). Labelling it
          // 'cold' would flatter the cold tier with first-sight timings.
          newSwaps = await forwardSwaps(handle, res.data, {
            tier: tierState.has(handle) ? tierOf(handle, Date.now()) : 'baseline',
            rank: tierInfo && tierInfo.rank ? (tierInfo.rank.get(handle) || null) : null,
            pass,
          });
          found += newSwaps;
          totalForwarded += newSwaps;
          recordActivity(handle, newSwaps);
        }
        // Tier bookkeeping from the swap timestamps themselves (not from "we
        // just looked"), so tiers stay honest across restarts.
        scheduleNext(handle, Date.now(), lastTradeAt(res.data), newSwaps);
      }
      await sleep(HANDLE_DELAY_MS + jitter(HANDLE_JITTER_MS));
    }

    console.log(`[SCRAPER] pass #${pass} done — ${found} new swaps (total ${totalForwarded}); ${passRequests} FOMO API requests this pass`);
    // Persist the request-budget state once per pass (atomic; cheap).
    budgetState.lastPassReqs = passRequests;
    budgetState.lastPassMs = Date.now() - passStartMs;
    budgetState.passes += 1;
    saveIdentityCache();
    saveTierState();
    saveBudgetState();

    // Heartbeat after every pass → ScraperHealthCron can detect crash/stale session.
    await sendHeartbeat({
      lastPassAt: Date.now(),
      tokenExp: decodeExp(token),
      // Report the monitored set, not the due subset: an idle (discretionary)
      // pass crawls 0 handles but the bot status must not read "0 handles".
      handlesCount: workSetActive ? (workSetHandles.length || handles.length) : handles.length,
      found,
      totalForwarded,
      pass,
      refreshFailing: false, // explicit: a completed pass means the refresh is working
      apiFailStatus,
      apiFailCount,
      // Request budget: what the scraper actually spent in the rolling 24h and
      // what the last pass cost, so ScraperHealthCron can flag a runaway pace.
      requests24h: budgetState.spent,
      dayBudget: DAY_BUDGET,
      lastPassReqs: budgetState.lastPassReqs,
    });

    // Self-healing: the renderer died while crawling → relaunch and keep going.
    if (deadPage) {
      const tok = await relaunchBrowser('pasada con la página/renderer muerto');
      if (tok) { token = tok; continue; }
    }

    if (ONCE) break;

    // Final wait = weighted (non-metronomic) base + jitter, stretched by the
    // daily ceiling, plus an occasional coffee break.
    const baseWait = drawCadence(isFullPass) + jitter(PASS_JITTER_MS);
    const nowWait = Date.now();
    rollBudgetWindow(nowWait);
    const waitMs = budgetAdjustedWait(baseWait, nowWait);
    const breakMs = dueBreakMs(nowWait);
    if (breakMs > 0) {
      console.log(`[SCRAPER] pausa de ${(breakMs / 60000).toFixed(1)} min (presupuesto 24h ${budgetState.spent}/${DAY_BUDGET} req)`);
      // Schedule the NEXT break before sleeping: if the process dies during the
      // pause, the restart must not treat the same break as still due.
      budgetState.lastBreakAt = Date.now();
      budgetState.nextBreakAt = budgetState.lastBreakAt + randomBetween(BREAK_EVERY_MIN_MS, BREAK_EVERY_MAX_MS);
      budgetDirty = true;
      saveBudgetState();
      await sleep(breakMs);
    }
    if (DAY_BUDGET > 0 && waitMs > baseWait * 1.15) {
      console.log(`[SCRAPER] cadencia estirada a ${Math.round(waitMs / 1000)}s (presupuesto 24h ${budgetState.spent}/${DAY_BUDGET} req)`);
    }
    saveBudgetState();
    await sleep(waitMs);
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
