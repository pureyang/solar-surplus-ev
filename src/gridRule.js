// The car never charges from the grid outside the winter night top-off (src/nightTarget.js inNightWindow).
// These are the daytime decisions that rule feeds, kept pure so they can be tested without the database.

export const MARGIN_W = 150;  // headroom so the car isn't the reason for a small import
export const DAYLIGHT_W = 100; // below this solar it's dark

// During a dip, may a running session hold at min amps instead of stopping? Only while the house isn't
// importing: solar must still cover min amps, or the house battery covers the gap on its small daily loan.
// A battery that isn't discharging (full and idle, or a backup-only profile) leaves the grid to cover it: stop.
export function mayHoldAtMin({ charging, next, planSaysNo, pv, importW, excessW, minW, loanWh, loanMax }) {
  if (!charging || next !== 0 || planSaysNo || pv < DAYLIGHT_W) return false;
  if (importW > MARGIN_W) return false;
  return excessW >= minW || loanWh < loanMax;
}

// After dark and outside the night window, any session is stopped, ours or not (a car starts charging on its own
// when plugged in). A change made in the Tesla app pauses control first, so a deliberate charge is left alone.
export const stopAfterDark = ({ charging, pv }) => charging && pv < DAYLIGHT_W;
