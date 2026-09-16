import assert from 'assert';
import {
  decideWalletRotation,
  ROTATION_REASON_TEXT,
  RotationReason,
} from '../../engines/fomo/IdentityRotationPolicy';

/**
 * Tests the pure policy only: no DB, no endpoint, no Kolscan file. The endpoint
 * (standalone_fomo_api.js) consumes the compiled version of exactly this
 * function, so these assertions are the contract for the risky decision.
 */
async function runTests() {
  console.log('🧪 Starting IdentityRotationPolicy Unit Tests...');

  const base = {
    previousProvenance: 'fomoscan_extension',
    previousUserId: 'user-A',
    observedUserId: 'user-A',
    previousWalletInScope: false,
  } as const;

  // ── Test 1 - The case the policy exists for: same person, new wallet ────
  // FOMO says the handle now resolves to a different wallet, the user id is the
  // SAME and the old wallet is not being monitored → rotating is safe and it is
  // the only way the index converges (otherwise the handle is skipped forever).
  let d = decideWalletRotation({ ...base });
  assert.strictEqual(d.allow, true, 'Test 1: same user + out of scope must rotate');
  assert.strictEqual(d.reason, 'SAME_USER_NEW_WALLET', 'Test 1: reason names the case');
  console.log('✅ Test 1 - Mismo userId y wallet fuera de scope → rota');

  // ── Test 2 - No baseline yet: allowed, but the log must say so ─────────
  // Ids are only stored as resolutions happen, so most identities start without
  // one. Refusing here would keep the deadlock; the observed id gets stored.
  d = decideWalletRotation({ ...base, previousUserId: null, observedUserId: 'user-A' });
  assert.strictEqual(d.allow, true, 'Test 2: provenance + no baseline rotates');
  assert.strictEqual(d.reason, 'FOMO_PROVENANCE_NO_USER_ID', 'Test 2: reason flags the missing baseline');
  d = decideWalletRotation({ ...base, previousUserId: 'user-A', observedUserId: null });
  assert.strictEqual(d.reason, 'FOMO_PROVENANCE_NO_USER_ID', 'Test 2: missing OBSERVED id is the same hole');
  console.log('✅ Test 2 - Sin userId base se rota, y el motivo lo declara');

  // ── Test 3 - THE DANGEROUS CASE: the handle changed hands ───────────────
  // Two different user ids is positive evidence that the handle now belongs to
  // someone else. Rotating would hand the handle to a stranger and orphan the
  // wallet we had, so this must refuse no matter how safe the rest looks.
  d = decideWalletRotation({ ...base, observedUserId: 'user-B' });
  assert.strictEqual(d.allow, false, 'Test 3: a recycled handle must NOT rotate');
  assert.strictEqual(d.reason, 'HANDLE_RECYCLED_BY_ANOTHER_USER', 'Test 3: reason names the recycling');
  console.log('✅ Test 3 - userId distinto (handle reciclado) → rechaza');

  // ── Test 4 - Kolscan display names never rotate ────────────────────────
  // A Kolscan name and a real FOMO handle can be the same string and different
  // people: that is exactly what pulled 30 wallets out of the scope.
  d = decideWalletRotation({ ...base, previousProvenance: null });
  assert.strictEqual(d.allow, false, 'Test 4: null provenance must refuse');
  assert.strictEqual(d.reason, 'HANDLE_NOT_FOMO_PROVENANCE', 'Test 4: reason names the provenance');
  d = decideWalletRotation({ ...base, previousProvenance: 'unknown' });
  assert.strictEqual(d.allow, false, 'Test 4: "unknown" provenance must refuse');
  d = decideWalletRotation({ ...base, previousProvenance: 'fomoscan_api' });
  assert.strictEqual(d.allow, false, 'Test 4: only fomoscan_extension grants rotation');
  console.log('✅ Test 4 - Sin procedencia FOMO comprobada → rechaza');

  // ── Test 5 - Never stop monitoring a wallet Kolscan still lists ────────
  // The scope is (active identities ∩ Kolscan list): deactivating the previous
  // wallet would silently end its monitoring. That is the incident, so refuse.
  d = decideWalletRotation({ ...base, previousWalletInScope: true });
  assert.strictEqual(d.allow, false, 'Test 5: a scoped previous wallet must refuse');
  assert.strictEqual(d.reason, 'PREVIOUS_WALLET_IN_MONITOR_SCOPE', 'Test 5: reason names the scope');
  console.log('✅ Test 5 - Wallet anterior en el scope de Kolscan → rechaza');

  // ── Test 6 - Unknown scope is NOT "out of scope" (fail safe) ───────────
  // The crawler writes the file non-atomically, so it can be mid-write or gone.
  // Not knowing must never be read as proof that it is safe to drop a wallet.
  d = decideWalletRotation({ ...base, previousWalletInScope: null });
  assert.strictEqual(d.allow, false, 'Test 6: unknown scope must refuse');
  assert.strictEqual(d.reason, 'MONITOR_SCOPE_UNKNOWN', 'Test 6: reason says we could not check');
  console.log('✅ Test 6 - Scope ilegible → rechaza (fail-safe)');

  // ── Test 7 - Positive evidence outranks every permissive path ──────────
  // Order matters: a recycled handle must be reported AS recycled even when the
  // scope is also unknown, or the operator would chase the wrong reason.
  d = decideWalletRotation({ ...base, observedUserId: 'user-B', previousWalletInScope: null });
  assert.strictEqual(d.reason, 'HANDLE_RECYCLED_BY_ANOTHER_USER', 'Test 7: recycling is reported first');
  console.log('✅ Test 7 - La evidencia positiva manda sobre el resto');

  // ── Test 8 - Every refusal allows a rotation only on proven-safe input ─
  const refusals: RotationReason[] = [
    'HANDLE_RECYCLED_BY_ANOTHER_USER',
    'HANDLE_NOT_FOMO_PROVENANCE',
    'PREVIOUS_WALLET_IN_MONITOR_SCOPE',
    'MONITOR_SCOPE_UNKNOWN',
  ];
  for (const reason of refusals) {
    assert.ok(ROTATION_REASON_TEXT[reason], `Test 8: ${reason} has operator-facing text`);
  }
  assert.strictEqual(
    Object.values(ROTATION_REASON_TEXT).length,
    6,
    'Test 8: every reason (allowing and refusing) has text'
  );
  console.log('✅ Test 8 - Cada motivo tiene texto para el operador');

  console.log('\n🎉 ALL IdentityRotationPolicy TESTS PASSED!');
}

runTests().catch((err) => {
  console.error(`❌ IdentityRotationPolicy suite failed: ${err.message}`);
  process.exit(1);
});
