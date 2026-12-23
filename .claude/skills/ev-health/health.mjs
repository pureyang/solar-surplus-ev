#!/usr/bin/env node
// /ev-health: read-only health report for Solar Surplus EV. SKILL.md explains how to read it.
// Writes nothing and sends no commands. It talks to the Tesla bridge with single REST GETs only: opening the
// bridge's /events stream makes it replay remembered values to the running server, which logs them as new
// readings for whichever car is active.
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(import.meta.dirname, '../../..');
try { process.loadEnvFile(path.join(root, '.env')); } catch {}
const { config } = await import(path.join(root, 'src/config.js'));

const OK = '✓', WARN = '≈', BAD = '✗', INFO = '-';
const tally = { [OK]: 0, [WARN]: 0, [BAD]: 0 };
const now = Date.now() / 1000;
const DAY = 86400;

const line = (sym, label, text) => {
  if (sym in tally) tally[sym]++;
  console.log(`  ${sym} ${label.padEnd(16)} ${text}`);
};
const dur = (s) => {
  s = Math.max(0, Math.round(s));
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 129600) { const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return m ? `${h} h ${m} min` : `${h} h`; }
  const d = Math.floor(s / DAY), h = Math.round((s % DAY) / 3600);
  return h ? `${d} d ${h} h` : `${d} d`;
};
const ago = (ts) => `${dur(now - ts)} ago`;
const when = (ts) => {
  const d = new Date(ts * 1000), t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? `${t} today` : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${t}`;
};
// Newest 2 MB of the server log (it has no rotation).
function logTail() {
  const file = path.join(config.dataDir, 'server.log');
  if (!fs.existsSync(file)) return '';
  const size = fs.statSync(file).size, n = Math.min(size, 2e6), buf = Buffer.alloc(n);
  const fd = fs.openSync(file, 'r');
  fs.readSync(fd, buf, 0, n, size - n);
  fs.closeSync(fd);
  return buf.toString('utf8');
}
const pct = (n, of) => (n >= of ? '100%' : `${((n / of) * 100).toFixed(1)}%`);
const gb = (bytes) => `${(bytes / 1e9).toFixed(bytes < 1e10 ? 1 : 0)} GB`;
// Never print a VIN, a Bluetooth address or a car's BLE name.
const scrub = (s) => String(s).replace(/\b[A-HJ-NPR-Z0-9]{17}\b/g, '<VIN>').replace(/\b([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}\b/g, '<MAC>');

async function section(title, fn) {
  console.log(`\n${title}`);
  try { await fn(); } catch (e) { line(BAD, 'check failed', e.message); }
}

async function api(p) {
  const res = await fetch(`http://127.0.0.1:${config.port}${p}`, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function gatewayInfo() {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    // /info needs no token. The gateway's certificate is self-signed.
    const req = https.get({ host: config.gateway.host, path: '/info', rejectUnauthorized: false, timeout: 5000 }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - t0, software: /<software>([^<]+)</.exec(b)?.[1] }));
    });
    req.on('timeout', () => req.destroy(new Error('no answer in 5 s')));
    req.on('error', reject);
  });
}

async function bridgeGet(entity) {
  const { host, user, password } = config.tesla;
  const headers = user ? { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` } : {};
  const res = await fetch(`http://${host}/${entity.split('/').map(encodeURIComponent).join('/')}`, { headers, signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

console.log(`Solar Surplus EV health, ${new Date().toLocaleString()}`);

// --- Server ---------------------------------------------------------------
let status = null, app = null;
await section('Server', async () => {
  try {
    status = await api('/api/status');
    app = await api('/api/app');
  } catch (e) {
    line(BAD, 'App server', `not answering on port ${config.port}: ${e.message}. Nothing is being collected or controlled.`);
    return;
  }
  const started = [...logTail().matchAll(/^(\S+Z) INFO \[http\] dashboard on/gm)].at(-1)?.[1];
  line(OK, 'App server', `answering on port ${config.port}${started ? `, up since ${when(Date.parse(started) / 1000)}` : ''}${status.quiet ? ' (quiet mode: slower polling)' : ''}`);
});

const dbFile = path.join(config.dataDir, 'enphase.db');
const db = new DatabaseSync(dbFile, { readOnly: true });
const one = (sql, ...args) => db.prepare(sql).get(...args);
const lastTs = (table) => one(`SELECT MAX(ts) AS t FROM ${table}`).t;

// --- Enphase --------------------------------------------------------------
await section('Enphase', async () => {
  if (!config.gateway.host) line(INFO, 'Gateway', 'GATEWAY_HOST not set');
  else {
    try {
      const g = await gatewayInfo();
      line(g.status < 500 ? OK : BAD, 'Gateway', `${config.gateway.host} answered in ${g.ms} ms${g.software ? `, firmware ${g.software}` : ''}`);
    } catch (e) { line(BAD, 'Gateway', `${config.gateway.host} not reachable from this computer: ${e.message}`); }
  }

  if (status) {
    const s = status.sources.local;
    const age = s.lastOk ? now - s.lastOk / 1000 : Infinity;
    const limit = status.quiet ? (config.quiet.livePollMs / 1000) * 2 + 3 : 5;
    const want = config.preferred === 'cloud' ? 'cloud' : 'local';
    const sym = status.active === want && (want === 'cloud' || age <= limit) ? OK : status.active ? WARN : BAD;
    line(sym, 'Live feed', `active source: ${status.active || 'none'}; gateway last answered ${s.lastOk ? ago(s.lastOk / 1000) : 'never'}${s.error ? `; error: ${s.error}` : ''}`);
  }

  let tokens = {};
  try { tokens = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'tokens.json'), 'utf8')); } catch {}
  const token = config.gateway.token || tokens.gateway?.token;
  if (token) {
    const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).exp;
    const days = (exp - now) / DAY;
    line(days > 14 ? OK : days > 0 ? WARN : BAD, 'Gateway token', `valid until ${new Date(exp * 1000).toLocaleDateString()} (${Math.round(days)} days)`);
  } else line(BAD, 'Gateway token', 'none found in .env or data/tokens.json');

  if (!config.enlighten.cloud) line(INFO, 'Enlighten cloud', 'off (ENLIGHTEN_CLOUD not set)');
  else {
    const last = lastTs('cloud_intervals');
    const age = last == null ? Infinity : now - (last + 900); // an interval is complete when it ends
    const login = tokens.session?.at ? `; login refreshed ${ago(tokens.session.at / 1000)}` : '';
    line(age < 2 * 3600 ? OK : age < 6 * 3600 ? WARN : BAD, 'Enlighten cloud', `15-min history complete through ${last == null ? 'nothing yet' : when(last + 900)}${login}`);
  }

  if (status && config.enlighten.cloud) {
    const c = status.sources.cloud;
    if (c.running) line(c.lastOk && now - c.lastOk / 1000 < 30 ? WARN : BAD, 'Cloud fallback', `running now${c.lastOk ? `, last frame ${ago(c.lastOk / 1000)}` : ', no frames yet'}`);
    else if (c.renewedAt && c.lastOk < c.renewedAt) line(WARN, 'Cloud fallback', `standby; when called on at ${when(c.renewedAt / 1000)} it connected but delivered no data`);
    else if (c.renewedAt) line(OK, 'Cloud fallback', `standby; last used ${when(c.renewedAt / 1000)} and it delivered data`);
    else line(INFO, 'Cloud fallback', 'standby; not needed since the server started, so untested');
  }
});

// --- Data collection ------------------------------------------------------
await section('Data collection', async () => {
  const quietNow = Boolean(status?.quiet);
  const last = lastTs('samples');
  if (last == null) return line(BAD, 'Solar samples', 'no rows at all');
  const age = now - last;
  const h = one('SELECT COUNT(*) AS n FROM samples WHERE ts >= ?', now - 3600).n;
  const d = one('SELECT COUNT(*) AS n, SUM(src = 1) AS local, SUM(src = 2) AS cloud FROM samples WHERE ts >= ?', now - DAY);
  line(age <= 5 && h >= 3564 ? OK : age <= 30 ? WARN : BAD, 'Solar samples',
    `newest ${dur(age)} old; ${pct(h, 3600)} of the last hour, ${pct(d.n, DAY)} of the last 24 h (${d.local ?? 0} local, ${d.cloud ?? 0} cloud)`);

  const gaps = db.prepare(`SELECT ts - dt AS start, dt FROM (SELECT ts, ts - LAG(ts) OVER (ORDER BY ts) AS dt FROM samples WHERE ts >= ?) WHERE dt > 60 ORDER BY ts DESC`).all(now - DAY);
  line(gaps.length ? WARN : OK, 'Gaps over 1 min', gaps.length ? `${gaps.length} in 24 h: ${gaps.slice(0, 4).map((g) => `${when(g.start)} (${dur(g.dt)})`).join(', ')}` : 'none in 24 h');

  // A frozen feed still writes rows, so check that the numbers change. In quiet mode readings are held about 15 s.
  const moving = one('SELECT COUNT(DISTINCT load) AS n FROM samples WHERE ts >= ?', now - 120).n;
  line(moving > 1 ? OK : BAD, 'Values moving', `${moving} distinct house-load readings in the last 2 min`);

  const meter = lastTs('meter_readings');
  if (meter != null) { const a = now - meter; line(a <= (quietNow ? 180 : 30) ? OK : BAD, 'Meters', `newest ${dur(a)} old`); }

  const batt = lastTs('battery_units');
  if (batt != null) {
    const a = now - batt;
    const units = db.prepare('SELECT soc FROM battery_units WHERE ts = ?').all(batt);
    line(a <= (quietNow ? 360 : 120) ? OK : BAD, 'House batteries', `newest ${dur(a)} old; ${units.length} units at ${units.map((u) => `${u.soc}%`).join(', ')}`);
  }

  const inv = lastTs('inverters');
  if (inv != null) {
    const units = one('SELECT COUNT(DISTINCT serial) AS n FROM inverters WHERE ts >= ?', now - DAY).n;
    const sunUp = (status?.sample?.pv ?? 0) > 50;
    if (sunUp) line(now - inv <= 45 * 60 ? OK : WARN, 'Microinverters', `last report ${ago(inv)}; ${units} units reported in 24 h`);
    else line(INFO, 'Microinverters', `no solar now, so no reports expected; last ${when(inv)}, ${units} units in 24 h`);
  }

  const roll = lastTs('rollup_1m');
  line(now - roll <= 180 ? OK : now - roll <= 600 ? WARN : BAD, 'Minute rollups', `newest ${dur(now - roll)} old`);

  const wx = one('SELECT MAX(fetched_at) AS t FROM weather_hourly').t;
  if (wx != null) line(now - wx <= 3 * 3600 ? OK : now - wx <= 12 * 3600 ? WARN : BAD, 'Weather forecast', `fetched ${ago(wx)}`);

  const dir = path.join(config.dataDir, 'reports');
  const newest = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\d\.json$/.test(f)).sort().at(-1)?.slice(0, 10) : null;
  const yday = new Date(Date.now() - DAY * 1000).toLocaleDateString('en-CA');
  line(newest && newest >= yday ? OK : WARN, 'Daily report', newest ? `newest is ${newest}` : 'none yet');

  let bytes = 0;
  for (const f of [dbFile, `${dbFile}-wal`]) { try { bytes += fs.statSync(f).size; } catch {} }
  const fsInfo = fs.statfsSync(config.dataDir), free = fsInfo.bavail * fsInfo.bsize;
  line(free > 10e9 ? OK : free > 2e9 ? WARN : BAD, 'Storage', `database ${gb(bytes)}, ${gb(free)} free`);

  const tags = {}; let warns = 0, errors = 0;
  for (const m of logTail().matchAll(/^(\S+Z) (WARN|ERROR) \[(\w+)\]/gm)) {
    if (Date.parse(m[1]) / 1000 < now - DAY) continue;
    if (m[2] === 'ERROR') errors++; else warns++;
    tags[m[3]] = (tags[m[3]] || 0) + 1;
  }
  const by = Object.entries(tags).sort((a, b) => b[1] - a[1]).map(([t, k]) => `${t} ${k}`).join(', ');
  line(warns + errors ? WARN : OK, 'Server log', `${warns} warnings, ${errors} errors in 24 h${by ? ` (${by})` : ''}`);
});

// --- Tesla bridge ---------------------------------------------------------
await section('Tesla bridge', async () => {
  if (!config.tesla.host) return line(INFO, 'Bridge', 'TESLA_BLE_HOST not set');
  let up = false;
  try {
    const t0 = Date.now();
    const uptime = await bridgeGet('sensor/Uptime');
    const ms = Date.now() - t0;
    up = true;
    const version = await bridgeGet('text_sensor/Version').then((v) => /^\S+/.exec(v.state ?? '')?.[0]).catch(() => null);
    line(OK, 'Bridge', `${config.tesla.host} answered in ${ms} ms${typeof uptime.value === 'number' ? `, up ${dur(uptime.value)}` : ''}${version ? `, firmware ${version}` : ''}`);
  } catch (e) { line(BAD, 'Bridge', `${config.tesla.host} not reachable: ${e.message}`); }

  if (status) {
    const t = status.tesla, a = t.lastEventAt ? now - t.lastEventAt / 1000 : Infinity;
    line(t.state === 'ok' && a <= 120 ? OK : BAD, 'Server to bridge', `stream ${t.state}, last event ${t.lastEventAt ? ago(t.lastEventAt / 1000) : 'never'}${t.error ? `; error: ${t.error}` : ''}`);
  }
  if (app?.switcher?.enabled) line(INFO, 'Car switching', `${app.switcher.mode}: ${app.switcher.reason ?? app.switcher.car}`);

  if (up) {
    // A number only while the Bluetooth link is really up. The "BLE Connection" switch stays ON regardless.
    const sig = await bridgeGet('sensor/BLE Signal');
    const active = await bridgeGet('select/Active Car').then((v) => v.state ?? v.value).catch(() => '?');
    const name = config.tesla.cars.find((c) => c.key === active)?.name ?? active;
    if (typeof sig.value === 'number') line(OK, 'Bluetooth now', `linked to ${name} at ${sig.value} dBm`);
    else line(WARN, 'Bluetooth now', `no link to ${name} (the active car) at this moment`);
    const pair = await bridgeGet('binary_sensor/Pairing Required').then((v) => v.state).catch(() => null);
    if (pair === 'ON') line(BAD, 'Pairing', `the bridge says ${name} needs pairing (scripts/pair-tesla.js)`);
    const cmd = await bridgeGet('text_sensor/Last Command').then((v) => v.state).catch(() => null);
    if (cmd) line(INFO, 'Last command', scrub(cmd));
    // Diagnostics from the Dec 2026 firmware (esphome/tesla-ble.yaml); absent on older firmware.
    const num = (e) => bridgeGet(e).then((v) => (typeof v.value === 'number' ? v.value : null)).catch(() => null);
    const [heap, block] = [await num('sensor/Heap Free'), await num('sensor/Heap Max Block')];
    const reset = await bridgeGet('text_sensor/Reset Reason').then((v) => v.state).catch(() => null);
    if (heap != null) line(INFO, 'Bridge memory', `heap free ${Math.round(heap / 1024)} KB, largest block ${block != null ? Math.round(block / 1024) + ' KB' : '?'}${reset ? `; last reset: ${reset}` : ''}`);
  }

  // Watchdog (src/bridgeWatch.js): restarts and the bridge's own reboots, last 7 days.
  try {
    const bw = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'bridge-watch.json'), 'utf8'));
    const week = (bw.events || []).filter((e) => e.at / 1000 >= now - 7 * DAY);
    const restarts = week.filter((e) => e.type === 'restart'), crashes = week.filter((e) => e.type === 'self-reboot');
    const worked = restarts.filter((e) => e.result === 'linked').length;
    const lastR = restarts.at(-1);
    line(INFO, 'Watchdog', `${restarts.length} restarts in 7 days (${worked} brought a car back)${lastR ? `; last ${when(lastR.at / 1000)}: ${lastR.reason}, ${lastR.result ?? 'waiting'}` : ''}`);
    if (crashes.length) line(WARN, 'Bridge reboots', `${crashes.length} reboots on its own in 7 days (crash or power cut), last ${when(crashes.at(-1).at / 1000)} after ${dur(crashes.at(-1).upBeforeS)} up`);
    if (bw.pending) line(INFO, 'Watchdog', `waiting to see if the ${when(bw.pending.at / 1000)} restart brings a car back`);
  } catch { line(INFO, 'Watchdog', 'no data/bridge-watch.json yet (server not restarted since the watchdog was added?)'); }

  // Log capture (scripts/bridge-logs.py under launchd): newest line written.
  try {
    const dir = path.join(config.dataDir, 'bridge-logs');
    const newest = fs.readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\d\.log$/.test(f)).sort().at(-1);
    const st = newest && fs.statSync(path.join(dir, newest));
    const age = st ? now - st.mtimeMs / 1000 : Infinity;
    line(age <= 15 * 60 ? OK : WARN, 'Bridge log capture', st ? `data/bridge-logs/${newest}, last written ${ago(st.mtimeMs / 1000)}` : 'no log files yet');
  } catch { line(WARN, 'Bridge log capture', 'data/bridge-logs/ missing: is com.lexco.solar-surplus-ev.bridge-logs running?'); }

  const rows = one('SELECT COUNT(*) AS n, COUNT(rssi) AS linked FROM ev_samples WHERE ts >= ?', now - DAY);
  line(rows.linked ? OK : WARN, 'EV rows in 24 h', `${rows.n} rows, ${rows.linked} with a Bluetooth signal${rows.linked ? '' : ' (rows alone do not prove a connection)'}`);

  const cmds = one(`SELECT COUNT(*) AS n FROM notifications WHERE ts >= ? AND kind IN ('AUTO_START', 'AUTO_ADJUST')`, now - DAY).n;
  if (cmds && !rows.linked) line(BAD, 'Controller', `logged ${cmds} charge commands as sent in 24 h with no car linked, so no evidence any reached a car`);
  else if (cmds) line(OK, 'Controller', `${cmds} charge commands in 24 h, with a car linked for part of that time`);
  else line(INFO, 'Controller', 'no charge commands in 24 h');
});

// --- Each car -------------------------------------------------------------
for (const car of config.tesla.cars) {
  await section(`${car.name} (${car.key})`, async () => {
    const link = one('SELECT ts, rssi FROM ev_samples WHERE car = ? AND rssi IS NOT NULL ORDER BY ts DESC LIMIT 1', car.key);
    const a = link ? now - link.ts : Infinity;
    line(a < 3600 ? OK : a < DAY ? WARN : BAD, 'Last real link', link ? `${when(link.ts)} (${ago(link.ts)}), ${link.rssi} dBm` : 'never');

    // Confirmed = a Bluetooth signal in the row, and the next row is the same car with the same SOC. This drops
    // replayed values (no signal) and lone garbled readings (one row, usually right before a car switch).
    const soc = one(`SELECT ts, battery, charge_limit AS lim, state, rssi FROM (
        SELECT ts, car, battery, charge_limit, state, rssi, LEAD(car) OVER w AS ncar, LEAD(battery) OVER w AS nbat
        FROM ev_samples WINDOW w AS (ORDER BY ts))
      WHERE car = ? AND rssi IS NOT NULL AND battery IS NOT NULL AND ncar = car AND nbat = battery ORDER BY ts DESC LIMIT 1`, car.key);
    if (soc) line(INFO, 'Last real SOC', `${soc.battery}%${soc.lim != null ? ` (limit ${soc.lim}%)` : ''} at ${when(soc.ts)} (${ago(soc.ts)})${soc.state ? `, ${soc.state}` : ''}`);
    else line(WARN, 'Last real SOC', 'none confirmed');

    const lone = one('SELECT ts, battery, rssi FROM ev_samples WHERE car = ? AND rssi IS NOT NULL AND battery IS NOT NULL AND ts > ? ORDER BY ts DESC LIMIT 1', car.key, soc?.ts ?? 0);
    if (lone && lone.ts > (soc?.ts ?? 0) + 60) line(WARN, 'Unconfirmed SOC', `${lone.battery}% in one row at ${when(lone.ts)}, ${lone.rssi} dBm; treat with suspicion`);

    const chg = one('SELECT ts, battery, power_w FROM ev_samples WHERE car = ? AND rssi IS NOT NULL AND power_w > 0 ORDER BY ts DESC LIMIT 1', car.key);
    if (chg) line(INFO, 'Last charging', `${when(chg.ts)} (${ago(chg.ts)}), at ${chg.battery}%`);

    if (link) {
      const replay = one('SELECT COUNT(*) AS n, MAX(ts) AS t FROM ev_samples WHERE car = ? AND ts > ? AND battery IS NOT NULL AND rssi IS NULL', car.key, link.ts);
      if (replay.n > 2) line(WARN, 'Replayed values', `${replay.n} rows since then carry a remembered SOC with no signal, newest ${when(replay.t)}`);
    }

    const shown = app?.cars?.find((c) => c.key === car.key);
    if (shown?.ts != null && (!link || shown.ts > link.ts + 60)) line(WARN, 'Tablet shows', `${shown.battery}% stamped ${when(shown.ts)}: remembered, not a real reading`);
  });
}

console.log(`\nOverall: ${tally[BAD]} ${BAD} problems, ${tally[WARN]} ${WARN} warnings, ${tally[OK]} ${OK} OK`);
