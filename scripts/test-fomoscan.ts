/**
 * FomoScan API v1.1 — Diagnostic Test Script
 *
 * Usage:
 *   npx ts-node scripts/test-fomoscan.ts
 *
 * Reads FOMOSCAN_API_KEY from environment. Never prints or logs the key.
 * If no key is configured, the script reports BLOCKED and exits cleanly.
 *
 * NO production code is modified. NO commits. NO deploys.
 */

import axios from 'axios';
import * as dotenv from 'dotenv';
dotenv.config();

// ─── Secret protection ──────────────────────────────────────────────────────
const API_KEY = process.env.FOMOSCAN_API_KEY || '';
const BASE_URL = 'https://api.fomoscan.sh';
const API_CONFIGURED = API_KEY.length > 0;

// ─── Test handles (public, from fomoscan.sh UI) ─────────────────────────────
const TEST_HANDLES = ['frankdegods', 'wallstreetbets', 'toly'];

// ─── Helpers ────────────────────────────────────────────────────────────────

function redactKey(key: string): string {
  if (!key) return '(empty)';
  if (key.length <= 8) return '***';
  return key.substring(0, 4) + '...' + key.substring(key.length - 4);
}

function safePrint(label: string, value: any): void {
  if (value === null || value === undefined) {
    console.log(`${label}: (null)`);
  } else {
    console.log(`${label}: ${value}`);
  }
}

function isValidSolanaAddress(addr: string): boolean {
  if (!addr) return false;
  // Solana base58: 32-44 chars, alphanumeric excluding 0, O, I, l
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr);
}

// ─── Main test runner ───────────────────────────────────────────────────────

async function runDiagnostic() {
  console.log('════════════════════════════════════════════');
  console.log(' FomoScan API v1.1 Diagnostic');
  console.log('════════════════════════════════════════════');
  console.log('');

  // ── Configuration status ──────────────────────────────────────────────────
  console.log(`API configured: ${API_CONFIGURED ? 'YES' : 'NO'}`);
  console.log(`Base URL: ${BASE_URL}`);
  if (API_CONFIGURED) {
    console.log(`Key format: ${API_KEY.startsWith('fsk_live_') ? 'fsk_live_***' : API_KEY.startsWith('fsk_test_') ? 'fsk_test_***' : 'unknown (***)'}`);
  }
  console.log('');

  if (!API_CONFIGURED) {
    console.log('════════════════════════════════════════════');
    console.log(' BLOCKED — FOMOSCAN_API_KEY REQUIRED');
    console.log('════════════════════════════════════════════');
    console.log('');
    console.log('Set FOMOSCAN_API_KEY in your environment to run real tests.');
    console.log('Obtain a key by contacting FomoScan: https://fomoscan.com');
    console.log('API docs: https://api-production-9541.up.railway.app/docs');
    return;
  }

  const client = axios.create({
    baseURL: BASE_URL,
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
    },
    timeout: 15000,
  });

  let testNum = 0;

  // ── TEST A-C: Resolve handles via POST /v1/resolve ────────────────────────
  console.log('─── Handle Resolution (POST /v1/resolve) ───');
  console.log('');

  const resolveItems = TEST_HANDLES.map(h => ({ handle: h }));

  try {
    testNum++;
    console.log(`[TEST ${testNum}] resolve ${TEST_HANDLES.join(', ')}`);
    const resolveResp = await client.post('/v1/resolve', { items: resolveItems });
    console.log(`HTTP: ${resolveResp.status}`);
    console.log('');

    const results = resolveResp.data?.data?.results || [];
    const meta = resolveResp.data?.meta || {};

    for (const res of results) {
      console.log(`  ── ${res.kind}: ${res.input.handle || res.input.address} ──`);
      console.log(`  Status: ${res.status}`);

      if (res.status === 'observed' && res.identity) {
        const id = res.identity;
        safePrint('  Handle', id.handle);
        safePrint('  Display Name', id.displayName);
        safePrint('  Solana Wallet', id.wallets?.solana);
        safePrint('  EVM Wallet', id.wallets?.evm);
        safePrint('  Twitter', id.twitter);
        safePrint('  Followers', id.followers);
        safePrint('  Following', id.following);
        safePrint('  FOMO Created At', id.fomoCreatedAt);
        safePrint('  Bio', id.bio ? `${id.bio.substring(0, 60)}...` : null);
        console.log(`  Flags: ${JSON.stringify(id.flags || {})}`);

        // Validations
        if (id.wallets?.solana) {
          const valid = isValidSolanaAddress(id.wallets.solana);
          console.log(`  ✓ Solana address valid: ${valid ? 'YES' : 'NO (INVALID FORMAT)'}`);
        } else {
          console.log(`  ⚠ No Solana wallet returned`);
        }
      }
      console.log('');
    }

    console.log(`  meta.asOf: ${meta.asOf || '(missing)'}`);
    console.log(`  meta.requestId: ${meta.requestId || '(missing)'}`);
    console.log('');
  } catch (err: any) {
    handleError(err, `resolve ${TEST_HANDLES.join(', ')}`);
  }

  // ── TEST D: Negative test (non-existent handle) ───────────────────────────
  testNum++;
  console.log(`[TEST ${testNum}] resolve non-existent handle (NEGATIVE TEST)`);
  try {
    const negResp = await client.post('/v1/resolve', {
      items: [{ handle: 'thishandledefinitelydoesnotexist1234567' }]
    });
    console.log(`HTTP: ${negResp.status}`);
    const negResults = negResp.data?.data?.results || [];
    for (const r of negResults) {
      console.log(`  Status: ${r.status} (expected: not_observed)`);
      console.log(`  Match: ${r.status === 'not_observed' ? '✓ CORRECT' : '✗ UNEXPECTED'}`);
    }
    console.log('');
  } catch (err: any) {
    handleError(err, 'negative test');
  }

  // ── TEST E: Reverse wallet lookup (if SmartWallets exist) ─────────────────
  testNum++;
  console.log(`[TEST ${testNum}] reverse wallet lookup (GET /v1/identities/by-wallet)`);
  try {
    // Use a known public Solana address for testing
    // (This is just a diagnostic — no production wallet scraping)
    const testWallet = '11111111111111111111111111111111'; // Placeholder
    const revResp = await client.get(`/v1/identities/by-wallet/solana/${testWallet}`);
    console.log(`HTTP: ${revResp.status}`);
    const identities = revResp.data?.data?.identities || [];
    console.log(`  Identities found: ${identities.length}`);
    const revMeta = revResp.data?.meta || {};
    console.log(`  meta.asOf: ${revMeta.asOf || '(missing)'}`);
    console.log(`  meta.requestId: ${revMeta.requestId || '(missing)'}`);
    console.log('');
  } catch (err: any) {
    if (err.response?.status === 404) {
      console.log(`HTTP: 404 NOT_OBSERVED (expected for placeholder wallet)`);
      console.log('');
    } else {
      handleError(err, 'reverse wallet');
    }
  }

  // ── TEST F: Introspect API key (GET /v1/me) ──────────────────────────────
  testNum++;
  console.log(`[TEST ${testNum}] introspect API key (GET /v1/me)`);
  try {
    const meResp = await client.get('/v1/me');
    console.log(`HTTP: ${meResp.status}`);
    const meData = meResp.data;
    console.log(`  Plan: ${meData.plan || meData.data?.plan || '(unknown)'}`);
    console.log(`  Scopes: ${JSON.stringify(meData.scopes || meData.data?.scopes || [])}`);
    if (meData.usage || meData.data?.usage) {
      const usage = meData.usage || meData.data.usage;
      console.log(`  Units used: ${usage.unitsUsed ?? usage.consumed ?? '(unknown)'}`);
      console.log(`  Units remaining: ${usage.unitsRemaining ?? '(unknown)'}`);
    }
    console.log('');
  } catch (err: any) {
    handleError(err, 'introspect');
  }

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log('════════════════════════════════════════════');
  console.log(' Diagnostic complete');
  console.log('════════════════════════════════════════════');
}

function handleError(err: any, context: string) {
  if (err.response) {
    const status = err.response.status;
    const body = err.response.data;
    const code = body?.error?.code || 'UNKNOWN';
    const message = body?.error?.message || err.message;

    console.log(`HTTP: ${status}`);
    console.log(`  Error code: ${code}`);
    console.log(`  Error message: ${message}`);

    if (status === 401) {
      console.log('  → API key is invalid or missing');
    } else if (status === 403) {
      console.log('  → API key lacks required scopes or is forbidden');
    } else if (status === 429) {
      const retryAfter = body?.error?.retryAfter;
      console.log(`  → Rate limited. Retry after: ${retryAfter || 'unknown'}s`);
    }
  } else {
    console.log(`  Network/Timeout error: ${err.message}`);
  }
  console.log('');
}

// ─── Execute ────────────────────────────────────────────────────────────────
runDiagnostic().catch(err => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
