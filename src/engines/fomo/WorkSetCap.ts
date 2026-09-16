/**
 * WorkSetCap — decides which newly resolved handles may be ADDED to the swap
 * scraper's work set (fomo_scraper_handles.txt), and how many must be dropped
 * because the list is full.
 *
 * WHY IT EXISTS
 * -------------
 * The identity sweep resolves every new leaderboard handle and appends it to the
 * work set, which is the list `fomo-headless-scraper.js` crawls. Nothing pruned
 * that file, so it only ever grew — 160 → 187 in the first day alone — and the
 * cost lands on whoever runs the scraper by hand (it is not scheduled), as a
 * crawl that takes longer and longer for coverage that is mostly historical.
 *
 * The cap is on the TOTAL number of distinct handles, not on the per-run append:
 * "add at most N per run" still grows without bound, which is the thing being
 * fixed.
 *
 * WHY THE NORMALISATION LIVES HERE
 * --------------------------------
 * `existing` and `candidates` are compared as handles, not as bytes, so the same
 * normalisation the sweep uses must apply to both sides. If this drifted from the
 * script's `norm()`, the cap would count a handle as new that the file already
 * contains and burn a slot on a duplicate.
 */

/**
 * Mirrors the sweep's `norm()` exactly — trim, lowercase, no leading @.
 *
 * Order matters: trimming AFTER stripping the @ leaves " @alice" as "@alice", a
 * different handle from "alice", so the same person would be added twice and the
 * cap would spend a slot on the duplicate.
 */
export function normalizeHandle(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '');
}

export interface WorkSetAppendPlan {
  /** Handles that fit under the cap and may be appended, in input order. */
  accept: string[];
  /** Handles that were resolved but left out because the list is full. */
  dropped: number;
  /** Distinct handles already in the file. */
  size: number;
  /** The configured ceiling. */
  max: number;
}

/**
 * Pure: no fs, no env. The caller owns reading/writing the file.
 *
 * Duplicates (against the file OR inside `candidates`) are discarded rather than
 * counted as dropped: they cost no slot, so reporting them as cap victims would
 * inflate the "the work set is full" signal and make it untrustworthy.
 */
export function selectWorkSetAppend(existing: string[], candidates: string[], max: number): WorkSetAppendPlan {
  const known = new Set(existing.map(normalizeHandle).filter(Boolean));

  const fresh: string[] = [];
  const queued = new Set<string>();
  for (const raw of candidates) {
    const handle = normalizeHandle(raw);
    if (!handle || known.has(handle) || queued.has(handle)) continue;
    queued.add(handle);
    fresh.push(handle);
  }

  // A cap below the current size means "stop growing", not "rewrite the file":
  // pruning coverage is a deliberate operator decision, never a side effect of a
  // discovery job running late at night.
  const room = Math.max(0, max - known.size);
  const accept = fresh.slice(0, room);

  return { accept, dropped: fresh.length - accept.length, size: known.size, max };
}
