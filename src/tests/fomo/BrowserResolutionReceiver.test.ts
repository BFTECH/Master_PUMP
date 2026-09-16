import assert from 'assert';
import mongoose from 'mongoose';
import { BrowserResolutionReceiver, BrowserResolutionPayload } from '../../engines/fomo/BrowserResolutionReceiver';
import FomoWatchlist from '../../models/FomoWatchlist';
import FomoIdentity from '../../models/FomoIdentity';
import SmartWallet from '../../models/SmartWallet';
import { connectTestDb, assertTestDatabase } from '../testDb';
import dotenv from 'dotenv';
dotenv.config();

const validPayload: BrowserResolutionPayload = {
  handle: 'testuser',
  wallet: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', // Valid base58
  source: 'FOMO_BROWSER',
  evidence: {
    endpoint: 'https://prod-api.fomo.family/v2/users/userHandle/testuser',
    field: 'payload.user.user.wallets.solana',
    observedAt: new Date().toISOString()
  }
};

async function setup() {
  // Last line of defence: these deleteMany calls must never reach production.
  assertTestDatabase('BrowserResolutionReceiver.setup');
  await FomoWatchlist.deleteMany({});
  await FomoIdentity.deleteMany({});
  await SmartWallet.deleteMany({});
  
  await FomoWatchlist.create({
    handle: 'testuser',
    identityStatus: 'unresolved',
    addedBy: 'test_script',
    type: 'handle'
  });
}

async function runTests() {
  console.log('🧪 Starting BrowserResolutionReceiver Unit Tests...');

  // NEVER `process.env.MONGO_URI` here: .env points it at PRODUCTION.
  // See src/tests/testDb.ts for the incident this prevents.
  await connectTestDb('BrowserResolutionReceiver');

  // Test 1: Valid payload
  await setup();
  console.log('Test: should resolve a valid payload successfully');
  let result = await BrowserResolutionReceiver.process(validPayload);
  assert.strictEqual(result.success, true);
  let wl = await FomoWatchlist.findOne({ handle: 'testuser' });
  assert.strictEqual(wl?.identityStatus, 'resolved');
  assert.strictEqual(wl?.wallet, validPayload.wallet);
  let identity = await FomoIdentity.findOne({ handle: 'testuser', isActive: true });
  assert.strictEqual(identity?.wallet, validPayload.wallet);
  assert.strictEqual(identity?.verificationSource, 'fomoscan_extension');
  let smartWallet = await SmartWallet.findOne({ address: validPayload.wallet });
  assert.strictEqual(smartWallet?.reputation, 'OBSERVED');
  assert.strictEqual(smartWallet?.address, validPayload.wallet);
  assert.strictEqual(smartWallet?.fomoHandle, 'testuser');

  // Test 2: Invalid handle
  await setup();
  console.log('Test: should reject if handle format is invalid');
  result = await BrowserResolutionReceiver.process({ ...validPayload, handle: '' });
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.reason, 'INVALID_HANDLE_FORMAT');

  // Test 3: Invalid wallet
  await setup();
  console.log('Test: should reject if wallet format is invalid');
  result = await BrowserResolutionReceiver.process({ ...validPayload, wallet: 'invalid_wallet!' });
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.reason, 'INVALID_WALLET_FORMAT');

  // Test 4: Invalid source
  await setup();
  console.log('Test: should reject if source is not FOMO_BROWSER');
  result = await BrowserResolutionReceiver.process({ ...validPayload, source: 'API' });
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.reason, 'INVALID_SOURCE');

  // Test 5: Unauthorized endpoint
  await setup();
  console.log('Test: should reject if endpoint is unauthorized');
  result = await BrowserResolutionReceiver.process({
    ...validPayload,
    evidence: { ...validPayload.evidence, endpoint: 'https://evil.com/api' }
  });
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.reason, 'UNAUTHORIZED_ENDPOINT');

  // Test 6: Handle not in watchlist
  await setup();
  console.log('Test: should reject if handle is not in watchlist');
  result = await BrowserResolutionReceiver.process({ ...validPayload, handle: 'unknown' });
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.reason, 'HANDLE_NOT_IN_WATCHLIST');

  // Test 7: Handle already resolved
  await setup();
  console.log('Test: should reject if handle is already resolved');
  await FomoWatchlist.updateOne({ handle: 'testuser' }, { identityStatus: 'resolved' });
  result = await BrowserResolutionReceiver.process(validPayload);
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.reason, 'HANDLE_ALREADY_RESOLVED');

  // Test 8: Wallet conflict
  await setup();
  console.log('Test: should reject on wallet conflict (active on another handle)');
  await FomoIdentity.create({
    handle: 'otheruser',
    wallet: validPayload.wallet,
    isActive: true,
    verified: true
  });
  result = await BrowserResolutionReceiver.process(validPayload);
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.reason, 'WALLET_CONFLICT_WITH_HANDLE_otheruser');

  console.log('✅ All BrowserResolutionReceiver tests passed!');
  await mongoose.connection.close();
}

runTests().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
