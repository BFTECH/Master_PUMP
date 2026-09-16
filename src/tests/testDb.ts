import mongoose from 'mongoose';

/**
 * Safety net for test suites that DELETE data.
 *
 * WHY THIS EXISTS (production incident):
 *   The destructive suites used
 *     `process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump_test'`
 *   which is INVERTED. `.env` defines MONGO_URI as the PRODUCTION database
 *   (`mongodb://127.0.0.1:27017/master_pump`), so the test-database fallback
 *   never applied, and the bare `deleteMany({})` that follows wiped real
 *   collections:
 *     fomoidentities 1083 -> 1, fomowatchlists -> 1, smartwallets -> 1,
 *     tokens -> 0, walletprofiles -> 0
 *   With the FOMO identity index gone, `FomoWalletIndex.getActiveFomoWallets()`
 *   returned a single document, the monitor's scope collapsed to 0 wallets, and
 *   the alert channel went silent — the symptom was indistinguishable from a
 *   dead crawler.
 *
 * The rule: a suite that destroys data must never be able to reach a database
 * whose name does not end in `_test`, no matter what `.env` says.
 */

const TEST_DB_URI = 'mongodb://127.0.0.1:27017/master_pump_test';

/**
 * URI to use for destructive suites.
 *
 * `TEST_MONGO_URI` is honoured only when it already points at a `_test`
 * database, so an operator cannot accidentally redirect a wiping suite at
 * production by exporting the wrong variable.
 */
export function testDbUri(): string {
  const fromEnv = process.env.TEST_MONGO_URI;
  if (fromEnv && /_test(\?|$)/.test(fromEnv)) return fromEnv;
  if (fromEnv) {
    throw new Error(
      `[TEST SAFETY] TEST_MONGO_URI="${fromEnv}" is not a *_test database. ` +
      `Refusing to fall back to production.`
    );
  }
  return TEST_DB_URI;
}

/** Throws unless the live connection is a throwaway `*_test` database. */
export function assertTestDatabase(context: string): void {
  const name = mongoose.connection?.name ?? '';
  if (!/_test$/.test(name)) {
    throw new Error(
      `[TEST SAFETY] ${context} aborted: connected to database ` +
      `"${name || '(not connected)'}", which is not a *_test database. ` +
      `Destructive tests must target a throwaway DB (see src/tests/testDb.ts).`
    );
  }
}

/**
 * Connects to the throwaway database and asserts the guard holds.
 *
 * Use this INSTEAD of `mongoose.connect(process.env.MONGO_URI)` in any suite
 * that deletes documents.
 */
export async function connectTestDb(context: string): Promise<void> {
  await mongoose.connect(testDbUri());
  assertTestDatabase(context);
}
