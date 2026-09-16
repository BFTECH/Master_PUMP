/**
 * IdentityRotationPolicy — decide whether a handle↔wallet mismatch may be
 * resolved by ROTATING the identity's active wallet.
 *
 * WHY IT EXISTS
 * -------------
 * The identity sweep refuses to touch anything when FOMO resolves a handle to a
 * wallet different from the one on file (`skipped`), because the 2026-09-15
 * incident taught us that a blind reassignment can take wallets OUT of the
 * monitored scope: the scope is (active identities ∩ Kolscan's wallet list), so
 * deactivating the previous wallet of a handle silently stops monitoring a
 * trader that Kolscan still lists.
 *
 * But refusing forever has its own cost: the handle is rejected on every pass,
 * so the index NEVER converges — it keeps a wallet that came from an API shape
 * FOMO no longer returns (see scripts/fomo-identity-sweep.js header). Six
 * identities sat in exactly that deadlock until 2026-09-16, when they were
 * fixed by hand.
 *
 * This policy is the middle path: rotate ONLY when we can prove it is safe.
 *   · the previous entry has FOMO provenance (a real fomo.family handle, not a
 *     Kolscan display name that merely shares the string), AND
 *   · we have no positive evidence that the handle changed hands (both user ids
 *     known and different), AND
 *   · the previous wallet is NOT in Kolscan's scope, so nothing stops being
 *     monitored (if the scope cannot be read, we do not know → refuse).
 *
 * Anything else keeps the conservative refusal, and the sweep logs which of the
 * reasons it was — so a human can decide on the cases the policy can't prove.
 *
 * Pure and side-effect free on purpose: the resolver endpoint (plain JS,
 * previously untestable) consumes the compiled version of this.
 */

/** Only a genuine fomo.family handle grants the right to rotate. */
export const FOMO_PROVENANCE = 'fomoscan_extension';

export type RotationReason =
  /** Same user id (or no baseline) + not in scope → rotate. */
  | 'SAME_USER_NEW_WALLET'
  /** FOMO provenance but no user id on either side yet: allowed, logged as such. */
  | 'FOMO_PROVENANCE_NO_USER_ID'
  /** Both user ids known and different → the handle belongs to someone else now. */
  | 'HANDLE_RECYCLED_BY_ANOTHER_USER'
  /** The entry was not resolved against FOMO (Kolscan display name). */
  | 'HANDLE_NOT_FOMO_PROVENANCE'
  /** The previous wallet is in Kolscan's scope: dropping it would end its monitoring. */
  | 'PREVIOUS_WALLET_IN_MONITOR_SCOPE'
  /** Scope file missing/unreadable: we cannot prove the rotation is harmless. */
  | 'MONITOR_SCOPE_UNKNOWN';

export interface RotationDecision {
  allow: boolean;
  reason: RotationReason;
}

export interface RotationInput {
  /** verificationSource of the active identity currently holding the handle. */
  previousProvenance?: string | null;
  /** FOMO user id stored with that identity (baseline), if any. */
  previousUserId?: string | null;
  /** FOMO user id observed today for the same handle. */
  observedUserId?: string | null;
  /**
   * Is the identity's CURRENT wallet part of Kolscan's monitored scope?
   * `null` = unknown (scope file missing/unreadable) and MUST be treated as
   * "cannot prove it is safe".
   */
  previousWalletInScope: boolean | null;
}

/**
 * Order matters: the checks that carry positive evidence are evaluated before
 * the permissive fallback, so a known-different user can never be rotated even
 * if everything else looks fine.
 */
export function decideWalletRotation(input: RotationInput): RotationDecision {
  if (input.previousProvenance !== FOMO_PROVENANCE) {
    return { allow: false, reason: 'HANDLE_NOT_FOMO_PROVENANCE' };
  }
  // Positive proof of a different person: the handle changed hands. Rotating
  // here would hand the handle to a stranger and orphan the old wallet.
  if (input.previousUserId && input.observedUserId && input.previousUserId !== input.observedUserId) {
    return { allow: false, reason: 'HANDLE_RECYCLED_BY_ANOTHER_USER' };
  }
  if (input.previousWalletInScope === null) {
    return { allow: false, reason: 'MONITOR_SCOPE_UNKNOWN' };
  }
  if (input.previousWalletInScope) {
    return { allow: false, reason: 'PREVIOUS_WALLET_IN_MONITOR_SCOPE' };
  }
  return {
    allow: true,
    reason:
      input.previousUserId && input.observedUserId ? 'SAME_USER_NEW_WALLET' : 'FOMO_PROVENANCE_NO_USER_ID',
  };
}

/** Human-readable line for the logs/mealert messages. */
export const ROTATION_REASON_TEXT: Record<RotationReason, string> = {
  SAME_USER_NEW_WALLET: 'mismo usuario (userId coincide): cambió de wallet',
  FOMO_PROVENANCE_NO_USER_ID: 'procedencia FOMO, sin userId base para comparar (se guarda el observado)',
  HANDLE_RECYCLED_BY_ANOTHER_USER: 'el handle lo usa OTRA persona (userId distinto)',
  HANDLE_NOT_FOMO_PROVENANCE: 'la entrada no tiene procedencia FOMO (nombre de Kolscan)',
  PREVIOUS_WALLET_IN_MONITOR_SCOPE: 'la wallet anterior está en el scope de Kolscan: soltarla pararía su vigilancia',
  MONITOR_SCOPE_UNKNOWN: 'no se pudo leer el scope de Kolscan: no se puede probar que sea inocuo',
};
