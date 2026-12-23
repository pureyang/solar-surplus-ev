// Night top-off stop point, % (null = unknown: charge to whatever the car allows).
// A per-car NIGHT_CHARGE_CARn_MAX applies whenever the top-off runs (winter, or all year with NIGHT_CHARGE_ALL_YEAR). Otherwise, in PG&E winter (Oct-May) NIGHT_CHARGE_WINTER_MAX caps it.
// The car's own charge limit always wins when it is lower.
// Returns { target, why } where why is 'its limit', 'car max' or 'winter cap'.
export function nightTarget({ month, limit, carMax = 0, winterMax = 0 }) {
  const winter = isWinter(month);
  const cap = carMax > 0 ? carMax : winter && winterMax > 0 ? winterMax : 0;
  if (!cap) return { target: limit ?? null, why: 'its limit' };
  if (limit != null && limit <= cap) return { target: limit, why: 'its limit' };
  return { target: cap, why: carMax > 0 ? 'car max' : 'winter cap' };
}

// PG&E winter: October through May (month 1-12).
export const isWinter = (month) => month >= 10 || month <= 5;

// Is local time `date` inside the night top-off window? from/until are 'HH:MM' and may wrap past midnight.
// Outside winter the window is closed unless allYear: the car charges from the grid only on winter nights.
export function inNightWindow(date, { from, until, allYear = false }) {
  if (!allYear && !isWinter(date.getMonth() + 1)) return false;
  const mins = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + (m || 0); };
  const t = date.getHours() * 60 + date.getMinutes(), a = mins(from), b = mins(until);
  return a <= b ? t >= a && t < b : t >= a || t < b;
}
