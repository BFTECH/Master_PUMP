// ─── DRY-RUN SHARED STATE ────────────────────────────────────────────────────
// This module holds the global dry-run flag used by both the bot and the worker.
// Because both processes share the same Node.js process (via PM2 "fork" mode),
// this in-memory singleton is accessible everywhere.

let _dryRunActive = false;

export function isDryRunActive(): boolean {
  return _dryRunActive;
}

export function enableDryRun(): void {
  _dryRunActive = true;
}

export function disableDryRun(): void {
  _dryRunActive = false;
}

export function toggleDryRun(): boolean {
  _dryRunActive = !_dryRunActive;
  return _dryRunActive;
}
