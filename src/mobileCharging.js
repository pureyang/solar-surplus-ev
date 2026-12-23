// Charging screen for the iPhone app (GET /api/mobile/charging?car=Car 1), opened by tapping a notification.
//
// Only ev_samples rows with a numeric rssi count (a real Bluetooth link, see src/mobile.js). Energy is what the
// bridge saw: a minute with no link adds nothing, so a session the bridge lost sight of reads low.
//
// Where the car's power came from, per minute, in this order: solar first serves the house, then the car; the house
// battery covers what's left of the house, then the car; the grid supplies the rest.

const SESSION_GAP_S = 15 * 60; // charging rows further apart than this are separate sessions
const DAYS = 7;

// One minute's car power split by source. carW, pvW, loadW (includes the car), battW (+ = discharging), all watts.
export function splitMinute({ carW, pvW, loadW, battW }) {
  const car = Math.max(0, carW || 0);
  const pv = Math.max(0, pvW || 0);
  const house = Math.max(0, (loadW || 0) - car);
  const solar = Math.min(car, Math.max(0, pv - house));
  const houseShort = Math.max(0, house - pv);
  const battOut = Math.max(0, battW || 0);
  const battery = Math.min(car - solar, Math.max(0, battOut - houseShort));
  return { solar, battery, grid: car - solar - battery };
}

const localDay = (ts) => new Date(ts * 1000).toLocaleDateString('en-CA');
const kwh = (wh) => Math.round(wh / 100) / 10;

// minutes: [{ m (minute start), wsec (car watt-seconds in it), pv, load, batt }] -> Wh totals by source.
export function totals(minutes) {
  const t = { wh: 0, solarWh: 0, batteryWh: 0, gridWh: 0 };
  for (const x of minutes) {
    const carW = x.wsec / 60;
    const s = x.pv == null ? { solar: 0, battery: 0, grid: carW } : splitMinute({ carW, pvW: x.pv, loadW: x.load, battW: x.batt });
    t.wh += carW / 60; t.solarWh += s.solar / 60; t.batteryWh += s.battery / 60; t.gridWh += s.grid / 60;
  }
  return t;
}

// rows: this car's real-link rows with state 'Charging', newest first: [{ ts, battery, energy_added }]. Returns the
// newest session's { start, end, startSoc, endSoc, addedKwh } or null.
export function lastSession(rows) {
  if (!rows.length) return null;
  let i = 0;
  while (i + 1 < rows.length && rows[i].ts - rows[i + 1].ts <= SESSION_GAP_S) i++;
  const first = rows[i], last = rows[0];
  return { start: first.ts, end: last.ts, startSoc: first.battery ?? null, endSoc: last.battery ?? null,
    addedKwh: typeof last.energy_added === 'number' ? last.energy_added : null };
}

// carKey: 'Car 1' etc.; missing or unknown = the car the bridge is on.
export function chargingScreen({ db, mobile, carKey, cars, now = Math.floor(Date.now() / 1000) }) {
  const snap = mobile.snapshot();
  const conf = cars.find((c) => c.key === carKey) || cars.find((c) => c.key === snap.bridge?.activeCar) || cars[0];
  if (!conf) return { at: now, car: null };
  const car = snap.cars.find((c) => c.key === conf.key) || null;
  const from = now - DAYS * 86400;

  const minutes = db.prepare(`WITH r AS (
      SELECT ts,
        CASE WHEN charging THEN CASE WHEN current IS NOT NULL AND voltage > 180 THEN current * voltage ELSE COALESCE(power_w, 0) END ELSE 0 END AS w,
        MIN(COALESCE(LEAD(ts) OVER (ORDER BY ts), ts + 10) - ts, 70) AS dt
      FROM ev_samples WHERE car = ? AND ts >= ? AND rssi IS NOT NULL),
    m AS (SELECT (ts / 60) * 60 AS m, SUM(w * dt) AS wsec FROM r GROUP BY 1 HAVING wsec > 0)
    SELECT m.m, m.wsec, u.pv, u.load, u.batt FROM m LEFT JOIN rollup_1m u ON u.ts = m.m ORDER BY m.m`).all(conf.key, from);

  const rows = db.prepare(`SELECT ts, battery, energy_added FROM ev_samples
    WHERE car = ? AND ts >= ? AND rssi IS NOT NULL AND state = 'Charging' ORDER BY ts DESC LIMIT 20000`).all(conf.key, from);
  const s = lastSession(rows);
  let session = null;
  if (s) {
    const t = totals(minutes.filter((x) => x.m >= s.start - 60 && x.m <= s.end));
    session = {
      ...s, active: Boolean(car?.charging) && now - s.end < 120, minutes: Math.round((s.end - s.start) / 60),
      kwh: kwh(t.wh), solarKwh: kwh(t.solarWh), batteryKwh: kwh(t.batteryWh), gridKwh: kwh(t.gridWh),
    };
  }

  // Minutes to the car's limit at the current power, while it's charging.
  let toLimitMin = null;
  if (car?.charging && car.powerW > 0 && car.soc != null && car.limit != null && car.limit > car.soc) {
    toLimitMin = Math.round(((car.limit - car.soc) / 100) * conf.kwh * 1000 / car.powerW * 60);
  }

  const byDay = new Map();
  for (let i = DAYS - 1; i >= 0; i--) byDay.set(localDay(now - i * 86400), []);
  for (const x of minutes) byDay.get(localDay(x.m))?.push(x);
  const days = [...byDay].map(([day, ms]) => {
    const t = totals(ms);
    return { day, kwh: kwh(t.wh), solarKwh: kwh(t.solarWh), batteryKwh: kwh(t.batteryWh), gridKwh: kwh(t.gridWh) };
  });

  return { at: now, car: { ...car, kwh: conf.kwh }, session, toLimitMin, days };
}
