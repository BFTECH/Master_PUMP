/**
 * ChannelVolume — baseline and health of the channel's ACTUAL output.
 * =============================================================================
 * WHY
 * The MOON_TOKEN floor gate cut issued signals roughly in half (754 -> 378 per
 * 7 days, measured 2026-09-15). The question that follows is not measurable from
 * Mongo: the reports count what we SEND, not what the channel POSTED. So sends
 * are counted per day as they happen (FomoAlertService), persisted daily, and
 * evaluated here.
 *
 * WHAT COUNTS AS A PROBLEM
 * Deliberately not a magic percentage threshold. A free channel that posts
 * nothing for three consecutive days is dead regardless of what the average says,
 * and that is the failure the volume cut could plausibly cause. Week-over-week
 * change is reported once there is enough history to compute it, but it does not
 * page anyone.
 */

export const VOLUME_WINDOW_DAYS = 7;
export const DEAD_CHANNEL_DAYS = 3;

/**
 * Should a given day be written as a measurement?
 *
 * A day is recordable only when counting was already live for it, and only once
 * the day is over. Before the marker date the counter key is absent whether or
 * not messages were posted, so writing 0 would invent a dead channel; for TODAY
 * the count is still in flight and writing it would understate it.
 */
export function shouldRecordDay(dateKey: string, countersSince: string | null, todayKey: string): boolean {
  if (!countersSince) return false;
  if (dateKey < countersSince) return false;
  if (dateKey >= todayKey) return false;
  return true;
}

export interface ChannelDayVolume {
  dateKey: string; // YYYY-MM-DD (UTC)
  free: number;
  pro: number;
}

export function dateKeyUTC(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** The last `days` date keys ending at `nowMs`, oldest first. */
export function lastDateKeys(days: number, nowMs: number = Date.now()): string[] {
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) out.push(dateKeyUTC(nowMs - i * 24 * 60 * 60 * 1000));
  return out;
}

export interface VolumeSummary {
  /** Days in the window that have a recorded row. */
  recorded: number;
  free: number;
  pro: number;
  freePerDay: number | null;
  proPerDay: number | null;
  /** Consecutive most-recent days with zero FREE sends. */
  freeZeroStreak: number;
}

export function summarizeVolume(rows: ChannelDayVolume[], nowMs: number = Date.now(), days = VOLUME_WINDOW_DAYS): VolumeSummary {
  const byKey = new Map(rows.map((r) => [r.dateKey, r]));
  const keys = lastDateKeys(days, nowMs);
  let free = 0;
  let pro = 0;
  let recorded = 0;
  for (const k of keys) {
    const row = byKey.get(k);
    if (!row) continue;
    recorded++;
    free += row.free || 0;
    pro += row.pro || 0;
  }

  // Streak is counted from the most recent day BACKWARDS, and only over recorded
  // days: an unrecorded day is missing data, not a day with zero sends.
  let freeZeroStreak = 0;
  for (let i = keys.length - 1; i >= 0; i--) {
    const row = byKey.get(keys[i]);
    if (!row) break;
    if ((row.free || 0) > 0) break;
    freeZeroStreak++;
  }

  return {
    recorded,
    free,
    pro,
    freePerDay: recorded > 0 ? free / recorded : null,
    proPerDay: recorded > 0 ? pro / recorded : null,
    freeZeroStreak,
  };
}

export interface VolumeHealth {
  status: 'healthy' | 'unhealthy';
  reason: string;
}

/**
 * The free channel going silent for DEAD_CHANNEL_DAYS consecutive recorded days
 * is the failure mode the volume cut could cause; anything else is 'healthy'.
 */
export function evaluateVolumeHealth(s: VolumeSummary): VolumeHealth {
  if (s.recorded === 0) {
    return { status: 'healthy', reason: 'no channel-volume history recorded yet (counter starts today)' };
  }
  if (s.freeZeroStreak >= DEAD_CHANNEL_DAYS) {
    return {
      status: 'unhealthy',
      reason: `the FREE channel has posted nothing for ${s.freeZeroStreak} consecutive recorded day(s) ` +
        `(${s.recorded} day(s) recorded in the last ${VOLUME_WINDOW_DAYS})`,
    };
  }
  return {
    status: 'healthy',
    reason: `${s.free} FREE / ${s.pro} PRO sends over ${s.recorded} recorded day(s) ` +
      `(${s.freePerDay === null ? '—' : s.freePerDay.toFixed(2)}/day free)`,
  };
}

/**
 * Week-over-week change (%). Compares the last 7 recorded days against the 7
 * before them. Returns null until at least 14 recorded days exist — the gate
 * exists so a "change" is never reported off a partial window.
 */
export function evaluateWeekOverWeek(rows: ChannelDayVolume[], nowMs: number = Date.now()): number | null {
  const byKey = new Map(rows.map((r) => [r.dateKey, r]));
  const recent = lastDateKeys(VOLUME_WINDOW_DAYS, nowMs);
  const previous = lastDateKeys(VOLUME_WINDOW_DAYS, nowMs - VOLUME_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  let rFree = 0;
  let rDays = 0;
  let pFree = 0;
  let pDays = 0;
  for (const k of recent) { const r = byKey.get(k); if (r) { rDays++; rFree += r.free || 0; } }
  for (const k of previous) { const r = byKey.get(k); if (r) { pDays++; pFree += r.free || 0; } }
  if (rDays < VOLUME_WINDOW_DAYS || pDays < VOLUME_WINDOW_DAYS) return null;
  if (pFree === 0) return null;
  return ((rFree - pFree) / pFree) * 100;
}
