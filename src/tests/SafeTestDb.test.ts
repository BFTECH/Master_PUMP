import assert from 'assert';
import mongoose from 'mongoose';
import { testDbUri, assertTestDatabase, connectTestDb } from './testDb';

/**
 * Regression test for the production-wipe incident.
 *
 * The old pattern (`process.env.MONGO_URI || <test uri>`) resolved to the
 * PRODUCTION database because .env sets MONGO_URI, and the destructive suites
 * then called `deleteMany({})` on it. This guards the fix: a wiping suite must
 * refuse to run anywhere but a throwaway `*_test` database.
 */
async function runTests() {
  console.log('🧪 Starting SafeTestDb Guard Tests...');

  // ── testDbUri(): pure, no connection needed ───────────────────────────
  const original = process.env.TEST_MONGO_URI;
  try {
    delete process.env.TEST_MONGO_URI;
    assert.ok(
      /_test$/.test(testDbUri()),
      `Test 1: default must be a *_test database, got ${testDbUri()}`
    );
    assert.ok(
      !/master_pump$/.test(testDbUri()),
      'Test 1: the default must never be the production database'
    );
    console.log('✅ Test 1 - Default target is the throwaway DB, not MONGO_URI');

    process.env.TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/master_pump';
    assert.throws(
      () => testDbUri(),
      /not a \*_test database/,
      'Test 2: a non-_test override must be rejected (never silently used)'
    );
    console.log('✅ Test 2 - A production override is rejected, not used');

    process.env.TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/master_pump_test';
    assert.strictEqual(
      testDbUri(),
      'mongodb://127.0.0.1:27017/master_pump_test',
      'Test 3: a valid *_test override is honoured'
    );
    console.log('✅ Test 3 - A *_test override is honoured');
  } finally {
    if (original === undefined) delete process.env.TEST_MONGO_URI;
    else process.env.TEST_MONGO_URI = original;
  }

  // ── assertTestDatabase(): real connections, no writes ─────────────────
  try {
    // Connected to the PRODUCTION database: the guard must abort.
    await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
    assert.throws(
      () => assertTestDatabase('GuardTest'),
      /which is not a \*_test database/,
      'Test 4: must abort while connected to production'
    );
    console.log('✅ Test 4 - Aborts when connected to the production database');
    await mongoose.disconnect();

    // Connected to a throwaway database: the guard must let it through.
    await connectTestDb('GuardTest');
    assertTestDatabase('GuardTest');
    console.log('✅ Test 5 - connectTestDb lands on the throwaway DB and passes the guard');
    await mongoose.disconnect();
  } catch (err) {
    await mongoose.disconnect().catch(() => {});
    throw err;
  }

  console.log('\n🎉 ALL SafeTestDb GUARD TESTS PASSED!');
}

runTests().catch((err) => {
  console.error(`❌ SafeTestDb guard suite failed: ${err.message}`);
  process.exit(1);
});
