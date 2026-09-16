import assert from 'assert';
import { selectWorkSetAppend, normalizeHandle } from '../../engines/fomo/WorkSetCap';

/**
 * Tests the pure planner only: no filesystem, no env.
 *
 * The behaviour that matters is what happens at the ceiling. The work set feeds a
 * hand-run scraper, so the two ways to get this wrong are (a) keep growing — the
 * bug being fixed — and (b) "enforce" the cap by truncating the existing list,
 * which would silently drop coverage the operator never asked to drop.
 */
async function runTests() {
  console.log('🧪 Starting WorkSetCap Unit Tests...');

  const existing = ['alice', 'bob', 'carol'];

  // ── Test 1 - Room available: everything fits, nothing is reported as dropped ──
  let plan = selectWorkSetAppend(existing, ['dave', 'erin'], 10);
  assert.deepStrictEqual(plan.accept, ['dave', 'erin'], 'Test 1: both candidates are accepted');
  assert.strictEqual(plan.dropped, 0, 'Test 1: nothing is dropped when there is room');
  assert.strictEqual(plan.size, 3, 'Test 1: the current size is reported');
  console.log('✅ Test 1 - With room, candidates are appended in order');

  // ── Test 2 - At the ceiling: nothing is added ─────────────────────────────
  plan = selectWorkSetAppend(existing, ['dave', 'erin'], 3);
  assert.deepStrictEqual(plan.accept, [], 'Test 2: a full list accepts nothing');
  assert.strictEqual(plan.dropped, 2, 'Test 2: both candidates are reported as dropped');
  console.log('✅ Test 2 - At the ceiling nothing is added, and it is reported');

  // ── Test 3 - Partial room: fill exactly, drop the rest ────────────────────
  plan = selectWorkSetAppend(existing, ['dave', 'erin', 'frank'], 5);
  assert.deepStrictEqual(plan.accept, ['dave', 'erin'], 'Test 3: only the two that fit are accepted');
  assert.strictEqual(plan.dropped, 1, 'Test 3: the overflow is reported');
  assert.strictEqual(plan.size + plan.accept.length, plan.max, 'Test 3: the list lands exactly on the cap');
  console.log('✅ Test 3 - Partial room fills exactly up to the cap');

  // ── Test 4 - A cap BELOW the current size must not truncate the list ─────
  // Read as "stop growing", never as "shrink by N".
  plan = selectWorkSetAppend(existing, ['dave'], 1);
  assert.deepStrictEqual(plan.accept, [], 'Test 4: no room below the current size');
  assert.strictEqual(plan.size, 3, 'Test 4: the existing size is reported unchanged');
  assert.strictEqual(plan.dropped, 1, 'Test 4: the candidate is dropped, not the existing entries');
  console.log('✅ Test 4 - A cap under the current size stops growth without pruning');

  // ── Test 5 - Already-watched handles cost no slot ────────────────────────
  // Reporting them as "dropped" would inflate the cap signal and make it useless.
  plan = selectWorkSetAppend(existing, ['alice', 'ALICE', 'bob'], 3);
  assert.deepStrictEqual(plan.accept, [], 'Test 5: known handles are not re-added');
  assert.strictEqual(plan.dropped, 0, 'Test 5: known handles are NOT counted as cap victims');
  console.log('✅ Test 5 - Handles already in the list cost no slot');

  // ── Test 6 - Duplicates inside the candidates ────────────────────────────
  plan = selectWorkSetAppend(existing, ['dave', 'dave', '@DAVE'], 4);
  assert.deepStrictEqual(plan.accept, ['dave'], 'Test 6: a candidate is added once');
  assert.strictEqual(plan.dropped, 0, 'Test 6: internal duplicates are not cap victims');
  console.log('✅ Test 6 - Duplicate candidates are collapsed, not dropped');

  // ── Test 7 - Same handle, different shape ────────────────────────────────
  // The file and the API rarely agree on casing or the leading @, so the cap must
  // compare handles, not bytes.
  assert.strictEqual(normalizeHandle('  @Alice '), 'alice', 'Test 7: normalisation is shared');
  plan = selectWorkSetAppend(['Alice'], ['@alice'], 5);
  assert.deepStrictEqual(plan.accept, [], 'Test 7: @alice is the same handle as Alice');
  console.log('✅ Test 7 - Handles are compared normalised, so the cap counts real slots');

  // ── Test 8 - Empty input is a no-op ──────────────────────────────────────
  plan = selectWorkSetAppend(existing, [], 10);
  assert.deepStrictEqual(plan.accept, [], 'Test 8: nothing to add');
  assert.strictEqual(plan.dropped, 0, 'Test 8: nothing dropped');
  console.log('✅ Test 8 - An empty candidate list is a no-op');

  // ── Test 9 - Junk entries do not consume slots ───────────────────────────
  plan = selectWorkSetAppend(existing, ['', '   ', '@', null as unknown as string, 'dave'], 10);
  assert.deepStrictEqual(plan.accept, ['dave'], 'Test 9: only real handles are accepted');
  assert.strictEqual(plan.dropped, 0, 'Test 9: junk is filtered, not reported as dropped');
  console.log('✅ Test 9 - Empty and junk candidates are filtered out');

  // ── Test 10 - A duplicated file does not shrink the available room ───────
  // loadHandles() de-dupes before handing the list over; counting raw lines would
  // make the cap fire earlier than configured.
  plan = selectWorkSetAppend(['alice', 'alice', 'bob'], ['carol'], 3);
  assert.deepStrictEqual(plan.accept, ['carol'], 'Test 10: duplicates in the file do not eat the cap');
  assert.strictEqual(plan.size, 2, 'Test 10: the size counted is distinct handles');
  console.log('✅ Test 10 - Duplicate lines in the file do not shrink the cap');

  console.log('\n🎉 ALL WorkSetCap TESTS PASSED!');
}

runTests().catch((err) => {
  console.error(`❌ WorkSetCap suite failed: ${err.message}`);
  process.exit(1);
});
