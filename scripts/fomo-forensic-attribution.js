/**
 * fomo-forensic-attribution.js — PROVES (or disproves) that FOMO's user `address`
 * is the real on-chain wallet behind a handle's swaps.
 *
 *   @handle
 *      └─ GET /v2/users/userHandle/{handle}  → responseObject.address
 *      └─ GET /v2/users/{id}/swaps           → swaps[] (raw)
 *             └─ swap contains a tx signature?  (or inTradeId/outTradeId)
 *                     └─ Solana getParsedTransaction → signers + token-balance owners
 *                             └─ does `address` sign, or receive the traded token?
 *
 *   node scripts/fomo-forensic-attribution.js                  # top leaderboard handles
 *   node scripts/fomo-forensic-attribution.js --handles a,b,c  # explicit handles
 *   node scripts/fomo-forensic-attribution.js --dump-raw       # also dump full raw JSON
 *
 * Reuses the scraper's Privy auth bootstrap (cookies + localStorage + headless).
 * Requires the files fomo_scraper_cookies.json + fomo_scraper_localstorage.json.
 */
require('dotenv').config({ path: '/var/www/master_pump/.env' });
const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

const FOMO_HOME = process.env.FOMO_HOME || 'https://fomo.family';
const FOMO_API = process.env.FOMO_API || 'https://prod-api.fomo.family';
const PROFILE_DIR = path.join(__dirname, '..', '.fomo-scraper-profile');
const COOKIES_FILE = process.env.FOMO_SCRAPER_COOKIES || path.join(__dirname, '..', 'fomo_scraper_cookies.json');
const LOCALSTORAGE_FILE = process.env.FOMO_SCRAPER_LOCALSTORAGE || path.join(__dirname, '..', 'fomo_scraper_localstorage.json');
const BOOTSTRAP_MS = parseInt(process.env.FOMO_SCRAPER_BOOTSTRAP_MS || '20000', 10);
const DUMP_RAW = process.argv.includes('--dump-raw');

const REAL_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── RPC (parsing tier: ValidationCloud + QuickNode only) ────────────────────
let RpcProvider = null;
try {
  RpcProvider = require('../dist/providers/RpcProvider').RpcProvider;
} catch (e) {
  console.error('[FORENSIC] dist/providers/RpcProvider not found — RPC checks disabled.', e.message);
}

async function fetchParsedTx(signature) {
  if (!RpcProvider) return null;
  try {
    return await RpcProvider.execute(
      (conn) => conn.getParsedTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' }),
      'parsing'
    );
  } catch (e) {
    return { error: e.message };
  }
}

// Liveness / reality check on the API `address`: is it a used, on-chain
// Solana wallet (has tokens or tx history), not a placeholder? Light tier.
async function checkWalletLiveness(address) {
  if (!RpcProvider) return { error: 'no RpcProvider' };
  try {
    return await RpcProvider.execute(async (conn) => {
      const { PublicKey } = require('@solana/web3.js');
      const pk = new PublicKey(address);
      const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
      const [balance, tokenAccounts, sigs] = await Promise.all([
        conn.getBalance(pk).catch(() => null),
        conn.getTokenAccountsByOwner(pk, { programId: new PublicKey(TOKEN_PROGRAM) }).catch(() => null),
        conn.getSignaturesForAddress(pk, { limit: 5 }).catch(() => null),
      ]);
      const tokCount = tokenAccounts?.value?.length ?? 0;
      const sigCount = sigs?.length ?? 0;
      const tokenMints = (tokenAccounts?.value || []).map((t) => t.pubkey?.toBase58?.() || t.pubkey).slice(0, 3);
      return {
        lamports: balance !== null ? Number(balance) : null,
        tokenAccountCount: tokCount,
        signatureCount: sigCount,
        tokenAccounts: tokenMints,
        // "used on-chain" = has tokens OR has tx history
        exists: tokCount > 0 || sigCount > 0,
      };
    }, 'monitoring');
  } catch (e) {
    return { error: e.message };
  }
}

// ─── Cookies / localStorage loaders (same as scraper) ────────────────────────
function mapSameSite(s) {
  const m = { no_restriction: 'None', none: 'None', lax: 'Lax', strict: 'Strict' };
  return m[String(s || '').toLowerCase()] || undefined;
}
function loadCookies() {
  try {
    if (!fs.existsSync(COOKIES_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(COOKIES_FILE, 'utf-8'));
    const arr = Array.isArray(parsed) ? parsed : (parsed.cookies || []);
    return arr.filter((c) => c && c.name && c.value !== undefined && (c.domain || c.url))
      .map((c) => ({ name: c.name, value: String(c.value), domain: c.domain, url: c.url, path: c.path || '/', expires: c.expires || c.expirationDate || -1, httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: mapSameSite(c.sameSite) }));
  } catch (e) { return []; }
}
function loadLocalStorage() {
  try {
    if (!fs.existsSync(LOCALSTORAGE_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(LOCALSTORAGE_FILE, 'utf-8'));
    const out = {};
    for (const [k, v] of Object.entries(parsed || {})) out[k] = String(v);
    return out;
  } catch (e) { return {}; }
}

// ─── Browser helpers ──────────────────────────────────────────────────────────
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
  return page.evaluate(() => {
    const raw = localStorage.getItem('privy:token');
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return raw; }
  });
}
function decodeExp(t) {
  if (!t) return null;
  try { return JSON.parse(Buffer.from(t.split('.')[1], 'base64').toString('utf-8')).exp || null; } catch { return null; }
}
async function waitForFreshToken(page, timeoutMs = 90000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    const t = await readToken(page);
    last = t;
    const exp = decodeExp(t);
    if (exp && exp > Date.now() / 1000 + 60) return t;
    await sleep(5000);
  }
  return last;
}

// ─── API helpers (run in page ctx for the TLS fingerprint) ───────────────────
async function apiFetch(page, token, endpoint) {
  return page.evaluate(async ({ api, token, endpoint }) => {
    const H = {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      'X-Supported-Chains': '56,143,4663,8453,1399811149',
    };
    const r = await fetch(api + endpoint, { headers: H });
    let json = null;
    try { json = await r.json(); } catch (e) {}
    return { status: r.status, json };
  }, { api: FOMO_API, token, endpoint });
}

async function getUser(page, token, handle) {
  const r = await apiFetch(page, token, `/v2/users/userHandle/${handle}`);
  const ro = r.json?.responseObject;
  return {
    status: r.status,
    id: ro?.id || null,
    address: ro?.address || null,
    userHandle: ro?.userHandle || null,
    raw: ro,
  };
}
async function getSwaps(page, token, id) {
  const r = await apiFetch(page, token, `/v2/users/${id}/swaps`);
  return {
    status: r.status,
    swaps: r.json?.responseObject?.swaps || [],
    hasNextPage: r.json?.responseObject?.hasNextPage || false,
    raw: r.json,
  };
}

// ─── Signature extraction (defensive: try every plausible field) ─────────────
const SIG_KEYS = ['signature', 'txSignature', 'txHash', 'tx_hash', 'hash', 'transactionHash', 'transactionSignature', 'tradeHash', 'swapHash'];
function extractSignatures(swap) {
  const out = [];
  for (const k of SIG_KEYS) {
    const v = swap?.[k];
    if (typeof v === 'string' && v.length >= 87 && v.length <= 88 && !v.startsWith('0x')) out.push({ field: k, value: v });
  }
  return out;
}

// ─── Analyze a parsed transaction for signers + token-balance owners ─────────
function analyzeTx(tx) {
  if (!tx || tx.error) return { error: tx?.error || 'no tx' };
  if (!tx.meta || tx.meta.err) return { error: 'tx meta.err: ' + JSON.stringify(tx.meta?.err) };
  const accountKeys = tx.transaction?.message?.accountKeys || [];
  const signers = accountKeys.filter((a) => a.signer).map((a) => a.pubkey?.toString ? a.pubkey.toString() : a.pubkey);
  const ownersWithDelta = new Set();
  for (const bal of tx.meta.preTokenBalances || []) {
    const key = accountKeys[bal.accountIndex]?.pubkey;
    const addr = key?.toString ? key.toString() : key;
    if (addr) ownersWithDelta.add(addr);
  }
  for (const bal of tx.meta.postTokenBalances || []) {
    const key = accountKeys[bal.accountIndex]?.pubkey;
    const addr = key?.toString ? key.toString() : key;
    if (addr) ownersWithDelta.add(addr);
  }
  return { signers, tokenOwners: Array.from(ownersWithDelta) };
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  const explicit = (process.env.FORENSIC_HANDLES || '')
    .split(',').map((h) => h.trim().replace(/^@+/, '').toLowerCase()).filter(Boolean);
  const hasExplicit = explicit.length > 0;

  const browser = await puppeteer.launch({
    headless: 'new',
    userDataDir: PROFILE_DIR,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled', '--disable-web-security'],
    defaultViewport: { width: 1920, height: 1080 },
  });

  const page = await browser.newPage();
  await setupPage(page);

  const ls = loadLocalStorage();
  if (Object.keys(ls).length) {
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
  }
  const cookies = loadCookies();
  if (cookies.length) await page.setCookie(...cookies);

  await page.goto(FOMO_HOME, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await sleep(BOOTSTRAP_MS);
  const token = await waitForFreshToken(page);
  const exp = decodeExp(token);
  console.log(`[FORENSIC] token ready (exp ${exp ? new Date(exp * 1000).toISOString() : 'unknown'})`);
  if (!token) { console.error('[FORENSIC] no token — aborting'); await browser.close(); return; }
  await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});

  const results = [];
  const rawDump = [];

  // Resolve handles: explicit list, else top of the 24h leaderboard.
  let handles = explicit;
  if (!hasExplicit) {
    const lb = await apiFetch(page, token, '/v2/leaderboard/24h?limit=20');
    const rows = lb.json?.responseObject?.leaderboard || [];
    if (DUMP_RAW) rawDump.push({ leaderboard: lb.json });
    handles = rows.slice(0, 10).map((r) => r.userHandle || r.handle || r.username).filter(Boolean).map((h) => String(h).toLowerCase());
    console.log(`[FORENSIC] leaderboard status=${lb.status} rows=${rows.length} top handles: ${handles.join(', ')}`);
  }

  for (const handle of handles) {
    const row = { handle, address: null, swaps: 0, sigField: null, checks: [] };
    try {
      const user = await getUser(page, token, handle);
      row.address = user.address;
      row.userId = user.id;
      if (!user.address || !user.id) {
        row.checks.push({ kind: 'USER', ok: false, note: `no address/id (status ${user.status})` });
        results.push(row); continue;
      }
      rawDump.push({ handle, user: user.raw });

      // Liveness: is `address` a used Solana account (tokens or tx history)?
      const live = await checkWalletLiveness(user.address);
      row.liveness = live;
      row.checks.push({
        kind: 'LIVENESS',
        ok: !!(live && live.exists),
        note: live && live.error ? live.error : (live && live.exists
          ? `used (lamports=${live.lamports}, tokenAccts=${live.tokenAccountCount}, sigs=${live.signatureCount})`
          : `UNUSED on-chain (lamports=${live.lamports ?? 'n/a'}, tokenAccts=${live.tokenAccountCount ?? 'n/a'}, sigs=${live.signatureCount ?? 'n/a'})`),
      });

      const swaps = await getSwaps(page, token, user.id);
      row.swaps = swaps.swaps.length;
      rawDump.push({ handle, swapsRaw: swaps.swaps.slice(0, 20), hasNextPage: swaps.hasNextPage });

      if (swaps.swaps.length === 0) {
        row.checks.push({ kind: 'SWAPS', ok: false, note: 'empty swap feed (quiet window or retention)' });
        results.push(row);
        console.log(formatRow(row));
        continue;
      }

      // Find the first swap with a signature-like field.
      let sig = null;
      let sigSwap = null;
      for (const s of swaps.swaps) {
        const sigs = extractSignatures(s);
        if (sigs.length) { sig = sigs[0]; sigSwap = s; break; }
      }

      if (!sig) {
        row.checks.push({ kind: 'SIGNATURE', ok: false, note: 'no tx signature in swap payload (fields present: ' + Object.keys(swaps.swaps[0]).join(',') + ')' });
        results.push(row);
        console.log(formatRow(row));
        continue;
      }

      row.sigField = sig.field;
      row.signature = sig.value;

      const tx = await fetchParsedTx(sig.value);
      if (tx && !tx.error) {
        const a = analyzeTx(tx);
        const address = user.address;
        const isSigner = a.signers?.includes(address);
        const isOwner = a.tokenOwners?.includes(address);
        row.checks.push({
          kind: 'ONCHAIN',
          ok: isSigner || isOwner,
          addressIsSigner: isSigner,
          addressIsTokenOwner: isOwner,
          signerCount: a.signers?.length,
          signers: (a.signers || []).slice(0, 6),
        });
      } else {
        row.checks.push({ kind: 'ONCHAIN', ok: false, note: tx?.error || tx?.meta?.err ? JSON.stringify(tx.error || tx.meta.err) : 'tx not found' });
      }
    } catch (e) {
      row.checks.push({ kind: 'ERROR', ok: false, note: e.message });
    }
    results.push(row);
    // Print as we go
    console.log(formatRow(row));
  }

  if (DUMP_RAW) {
    const out = path.join(__dirname, '..', 'fomo_forensic_raw.json');
    fs.writeFileSync(out, JSON.stringify(rawDump, null, 2));
    console.log(`\n[FORENSIC] raw dump → ${out}`);
  }

  // Summary
  const withSig = results.filter((r) => r.signature);
  const onchainOk = results.filter((r) => r.checks.some((c) => c.kind === 'ONCHAIN' && c.ok));
  const signerMatch = results.filter((r) => r.checks.some((c) => c.kind === 'ONCHAIN' && c.addressIsSigner));
  const livenessOk = results.filter((r) => r.checks.some((c) => c.kind === 'LIVENESS' && c.ok));
  console.log('\n══════════════ FORENSIC SUMMARY ══════════════');
  console.log(`handles checked        : ${results.length}`);
  console.log(`with address           : ${results.filter((r) => r.address).length}`);
  console.log(`address used on-chain  : ${livenessOk.length}`);
  console.log(`with swaps             : ${results.filter((r) => r.swaps > 0).length}`);
  console.log(`with tx signature      : ${withSig.length}`);
  console.log(`on-chain tx fetched    : ${results.filter((r) => r.checks.some((c) => c.kind === 'ONCHAIN')).length}`);
  console.log(`address == SIGNER      : ${signerMatch.length}`);
  console.log(`address == token owner : ${onchainOk.length}`);
  console.log('═══════════════════════════════════════════════');

  await browser.close();
  process.exit(0); // RpcPoolManager keeps a 60s interval alive otherwise
}

function formatRow(r) {
  const addr = r.address ? r.address : '—';
  let line = `@${r.handle.padEnd(20)} addr=${addr.slice(0, 16)}… swaps=${r.swaps}`;
  if (r.signature) line += ` sig[${r.sigField}]=${r.signature.slice(0, 16)}…`;
  for (const c of r.checks) {
    if (c.kind === 'ONCHAIN') {
      line += ` → signer=${c.addressIsSigner ? 'YES' : 'no'} owner=${c.addressIsTokenOwner ? 'YES' : 'no'} (signers:${c.signerCount})`;
    } else if (c.kind === 'LIVENESS') {
      line += ` → live=${c.ok ? 'YES' : 'no'} ${c.note ? '(' + c.note + ')' : ''}`;
    } else {
      line += ` → ${c.kind}: ${c.note || ''}`;
    }
  }
  return line;
}

main().catch((e) => { console.error('[FORENSIC] fatal:', e.message); process.exit(1); });
