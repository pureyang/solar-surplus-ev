import http from 'node:http';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import * as store from './db.js';
import { Collector } from './collector.js';
import { startCloudHistory } from './cloudHistory.js';
import { startWeather } from './weather.js';
import { Advisor } from './advisor.js';
import { TeslaSource } from './sources/tesla.js';
import { Controller } from './controller.js';
import { CarSwitcher } from './cars.js';
import { notify, ntfyUrl } from './notify.js';
import { MobileStatus } from './mobile.js';
import { periodBounds, buildPeriod } from './mobilePeriod.js';
import { chargingScreen } from './mobileCharging.js';
import { BridgeWatch } from './bridgeWatch.js';
import { ChargeWatch } from './chargeWatch.js';
import { apnsConfigured, deviceCount, pushToDevices, registerDevice } from './apns.js';
import { log } from './log.js';
import { quiet } from './quiet.js';

const collector = new Collector();
collector.start();
startCloudHistory();
startWeather();
const tesla = new TeslaSource();
tesla.on('sample', (ts, e) => store.writeEvSample(ts, e));
tesla.start();
const cars = new CarSwitcher(tesla);
cars.start();
const advisor = new Advisor(collector, tesla);
advisor.start();
const controller = new Controller(collector, tesla, advisor);
advisor.controller = controller;
controller.start();
const mobile = new MobileStatus({ collector, tesla, store, pushInfo: () => ({ configured: apnsConfigured(), devices: deviceCount() }) });
tesla.on('sample', (ts, e) => mobile.onSample(ts, e));
new ChargeWatch({
  tesla, cars: config.tesla.cars, notify, record: store.writeNotification,
  message: (now, car) => controller.startMessage(now, car),
  file: path.join(config.dataDir, 'charge-watch.json'), cooldownS: config.ev.chargePushCooldownMin * 60,
}).start();

// Tesla bridge watchdog: restarts the bridge when its Bluetooth looks stuck (src/bridgeWatch.js).
const bridgeWatch = (() => {
  const last = store.db.prepare('SELECT ts, car, plugged, rssi FROM ev_samples WHERE rssi IS NOT NULL ORDER BY ts DESC LIMIT 1').get();
  const avgLoad = store.db.prepare('SELECT AVG(load) AS w, COUNT(*) AS n FROM samples WHERE ts >= ?');
  return new BridgeWatch({
    tesla, notify, settings: config.bridgeWatch, file: path.join(config.dataDir, 'bridge-watch.json'),
    seed: { lastLink: last ? { at: last.ts * 1000, car: last.car, plugged: Boolean(last.plugged), rssi: last.rssi } : null },
    houseLoadW: () => { const r = avgLoad.get(Math.floor(Date.now() / 1000) - 900); return r.n >= 30 ? r.w : null; },
  });
})();
bridgeWatch.start();

// Per-microinverter 15-min energy: backfill from whatever raw reports exist, then keep it current.
setTimeout(() => { try { store.syncInverter15m(0); } catch (e) { log.warn('array', e.message); } }, 15_000);
setInterval(() => { try { store.syncInverter15m(Date.now() / 1000 - 3 * 3600); } catch (e) { log.warn('array', e.message); } }, 15 * 60_000);

// Nightly report (capture rate, grid leakage, sessions) into data/reports/<day>.json at 23:55,
// and on boot for yesterday if it was missed.
function runReport(day, done) {
  execFile(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(config.root, 'scripts/daily-report.js'), day],
    { env: process.env, timeout: 120_000 }, (err, out) => {
      if (err) log.warn('report', `${day}: ${err.message}`);
      else log.info('report', out.split('\n').filter((l, i) => i < 3 || l.startsWith('goal:')).join(' | '));
      if (done) done(err);
    });
}
const localDay = (d) => d.toLocaleDateString('en-CA');
const kwh = (wh) => `${(wh / 1000).toFixed(1)} kWh`;
const fmtClock = (ts) => new Date(ts * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

// Push today's goal result once solar production has ended for the day.
async function sendDailySummary(day) {
  let r;
  try { r = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'reports', `${day}.json`), 'utf8')); } catch { return; }
  const g = r.goal;
  if (!g) return;
  const ok = g.status === 'met';
  const lines = [
    `Solar ${kwh(r.wh.produced)}, EV ${kwh(r.wh.ev)} (${kwh(g.evFromSolarWh)} from solar).`,
    `House battery ${g.batteryFull ? 'full at ' + fmtClock(r.battery.fullAt) : 'not full'}, ${r.battery.socAtSunset ?? '-'}% at sunset.`,
    `Exported ${kwh(g.exportCarRoomWh)} while a car had room, ${kwh(g.exportOtherWh)} otherwise.`,
  ];
  await notify({ kind: 'DAILY_SUMMARY', title: `Solar goal: ${g.status}`, body: lines.join('\n'), priority: ok ? 3 : 4, tags: [ok ? 'white_check_mark' : 'warning'] });
}

{
  const y = new Date(Date.now() - 86400_000);
  if (!fs.existsSync(path.join(config.dataDir, 'reports', `${localDay(y)}.json`))) setTimeout(() => runReport(localDay(y)), 60_000);
  let lastRun = null, lastSun = null, summaryDay = null;
  setInterval(() => {
    const now = new Date();
    const today = localDay(now);
    const smp = collector.current;
    if (smp && smp.pv > 50) lastSun = Date.now();
    // Solar is over: no production for 20 min after noon (or evening after a restart). Score the day and push it once.
    const sunDone = now.getHours() >= 12 && (lastSun ? Date.now() - lastSun > 20 * 60_000 : now.getHours() >= 18);
    if (sunDone && summaryDay !== today) {
      summaryDay = today;
      const midnight = new Date(now).setHours(0, 0, 0, 0) / 1000;
      if (!store.recentNotifications(50).some((n) => n.kind === 'DAILY_SUMMARY' && n.ts >= midnight)) runReport(today, (err) => { if (!err) sendDailySummary(today); });
    }
    if (now.getHours() === 23 && now.getMinutes() >= 55 && lastRun !== today) {
      lastRun = today;
      runReport(today);
    }
  }, 60_000);
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}

const clients = new Set();
collector.on('tick', (snap) => {
  const msg = `data: ${JSON.stringify(snap)}\n\n`;
  for (const res of clients) res.write(msg);
});

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
const STATIC = {
  '/vendor/uPlot.iife.min.js': path.join(config.root, 'node_modules/uplot/dist/uPlot.iife.min.js'),
  '/vendor/uPlot.min.css': path.join(config.root, 'node_modules/uplot/dist/uPlot.min.css'),
};

function sendJson(res, obj, code = 200) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function range(q) {
  const now = Math.floor(Date.now() / 1000);
  const to = Number(q.get('to')) || now;
  const from = Number(q.get('from')) || to - 3600;
  return [Math.floor(from), Math.ceil(to)];
}

const routes = {
  '/api/stream': (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(collector.snapshot())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
  },
  '/api/series': (req, res, q) => {
    const [from, to] = range(q);
    const res_ = q.get('res') && q.get('res') !== 'auto' ? Number(q.get('res')) : store.pickResolution(to - from);
    sendJson(res, store.series(from, to, res_));
  },
  '/api/energy': (req, res, q) => {
    const [from, to] = range(q);
    sendJson(res, store.energy(from, to));
  },
  '/api/meters': (req, res, q) => {
    const [from, to] = range(q);
    sendJson(res, store.meterSeries(from, to, Math.max(1, store.pickResolution(to - from))));
  },
  '/api/battery': (req, res, q) => {
    const [from, to] = range(q);
    sendJson(res, { latest: store.latestBatteryUnits(), series: store.batterySeries(from, to) });
  },
  '/api/inverters': (req, res) => sendJson(res, store.latestInverters()),
  // Per-microinverter 15-min energy for one local day: ?day=YYYY-MM-DD
  '/api/array': (req, res, q) => {
    const [y, m, d] = String(q.get('day') || '').split('-').map(Number);
    const a = y ? new Date(y, m - 1, d) : new Date(new Date().setHours(0, 0, 0, 0));
    const b = new Date(a); b.setDate(b.getDate() + 1);
    store.syncInverter15m(Math.max(a / 1000, Date.now() / 1000 - 2 * 86400));
    sendJson(res, store.arrayDay(a / 1000, b / 1000));
  },
  '/api/ev': (req, res) => sendJson(res, {
    ...(advisor.last || {}), state: advisor.state, control: controller.status, cars: { ...cars.status, list: config.tesla.cars.map((c) => c.name) }, ntfy: config.ev.notify ? ntfyUrl() : null,
    notifications: store.recentNotifications(15), settings: config.ev && { ...config.ev, ntfyTopic: undefined },
  }),
  // Re-run the advisor now (e.g. after telling it what the car is doing).
  '/api/ev/evaluate': async (req, res) => sendJson(res, await advisor.evaluate()),
  // Body: { charging: bool, amps: number } — what the car is actually doing.
  '/api/ev/assume': async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, { error: 'POST only' }, 405);
    const b = await readBody(req);
    advisor.setAssumed(Boolean(b.charging), Number(b.amps) || 0);
    sendJson(res, await advisor.evaluate());
  },
  '/api/ev/test-notify': async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, { error: 'POST only' }, 405);
    if (!config.ev.notify) return sendJson(res, { ok: false, error: 'Push notifications are off (NOTIFY=1 in .env)' });
    const ok = await notify({ kind: 'TEST', title: 'Solar Surplus EV test', body: 'EV charging notifications are working.', tags: ['white_check_mark'] });
    sendJson(res, { ok });
  },
  // Grid leakage buckets (default hourly): ?from&to&res=60|3600|86400
  '/api/leakage': (req, res, q) => {
    const [from, to] = range(q);
    sendJson(res, store.leakageSeries(from, to, Number(q.get('res')) || 3600));
  },
  // Daily goal per nightly report: house battery full by sunset, no solar exported while the car had room.
  '/api/scorecard': (req, res) => {
    const dir = path.join(config.dataDir, 'reports');
    const days = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\d\.json$/.test(f)).sort().reverse().slice(0, 30) : [];
    sendJson(res, days.map((f) => {
      const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      return { day: r.day, wh: r.wh, battery: r.battery, goal: r.goal || null, captureRate: r.captureRate, coverage: r.coverage };
    }));
  },
  '/api/tesla': (req, res, q) => {
    const [from, to] = range(q);
    sendJson(res, { status: tesla.status, cars: cars.status, latest: tesla.current(), series: store.evSeries(from, to), events: store.evEvents(from, to) });
  },
  // Tablet / phone app: both cars' last readings, controller state, today's solar plan, swap advice.
  '/api/app': (req, res) => {
    const now = Date.now() / 1000;
    const list = config.tesla.cars.map((c) => ({ key: c.key, name: c.name, kwh: c.kwh, ...store.lastCarSample(c.key) }));
    const active = list.find((c) => c.name === cars.status.car || c.key === cars.status.car) || null;
    // Swap advice only once the plugged-in car has no room left; before that the answer is "keep charging".
    const full = active && active.battery != null && active.limit != null && active.battery >= active.limit - 1;
    const advice = full ? controller.swapAdvice(now, { car: active.key, voltage: active.voltage, carName: active.name }).trim() : '';
    const p = advisor.last?.plan;
    sendJson(res, {
      at: now, cars: list, activeCar: active?.key ?? null, switcher: cars.status, control: controller.status, advice,
      plan: p && { ok: p.ok, reason: p.reason, soc: p.soc, solarEnd: p.solarEnd, best: p.best, steps: (p.steps || []).map((st) => ({ ts: st.ts, pv: st.pv, load: st.load })) },
    });
  },
  // iPhone app (ios/): home and car state under the real-link rules (src/mobile.js).
  '/api/mobile': (req, res) => sendJson(res, mobile.snapshot()),
  // iPhone app graphs: ?span=day|week|month|year (default day) and ?day=YYYY-MM-DD inside the period (default today).
  // iPhone app charging screen (a notification tap): ?car=Car 1 (default the first car).
  '/api/mobile/charging': (req, res, q) => sendJson(res, chargingScreen({ db: store.db, mobile, carKey: q.get('car'), cars: config.tesla.cars })),
  '/api/mobile/day': (req, res, q) => {
    const p = periodBounds(q.get('span'), q.get('day'));
    sendJson(res, buildPeriod({ ...p, series: store.series(p.from, p.to, p.res), energy: store.energy(p.from, p.to), evRows: store.evEnergy(p.from, p.to, p.res) }));
  },
  // Body: { token, env, name }, from the app once iOS gives it a push token.
  '/api/mobile/device': async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, { error: 'POST only' }, 405);
    const ok = registerDevice(await readBody(req));
    sendJson(res, { ok }, ok ? 200 : 400);
  },
  '/api/mobile/test-push': async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, { error: 'POST only' }, 405);
    const r = await pushToDevices({ title: 'Solar Surplus EV test', body: 'Charging notifications are working.' });
    sendJson(res, { ok: r.sent > 0, sent: r.sent, error: r.error });
  },
  // Daily produced / consumed / exported / EV Wh for the efficiency view: ?days=N (default 400)
  '/api/efficiency': (req, res, q) => sendJson(res, store.dailyEfficiency(Math.min(800, Math.max(1, Number(q.get('days')) || 400)))),
  '/api/cloud-intervals': (req, res, q) => {
    const [from, to] = range(q);
    sendJson(res, store.cloudIntervals(from, to));
  },
  '/api/status': (req, res) => sendJson(res, {
    ...collector.snapshot(), tesla: tesla.status, bridgeWatch: bridgeWatch.status, db: store.stats(), log: log.recent(), quiet: quiet.active(),
    config: { siteId: config.enlighten.siteId, gatewayHost: config.gateway.host, preferred: config.preferred,
      recordHistory: config.recordHistory, historyHours: config.historyHours, notify: config.ev.notify },
  }),
  '/api/export.csv': (req, res, q) => {
    const [from, to] = range(q);
    res.writeHead(200, {
      'Content-Type': 'text/csv',
      'Content-Disposition': `attachment; filename="enphase_${from}_${to}.csv"`,
    });
    res.write('iso_time,ts,source,pv_w,battery_w,grid_w,load_w,generator_w,soc_pct,backup_soc_pct,grid_relay,batt_mode\n');
    for (const r of store.rawRows(from, to)) {
      res.write([
        new Date(r.ts * 1000).toISOString(), r.ts, r.src === 1 ? 'local' : 'cloud',
        r.pv, r.batt, r.grid, r.load, r.gen, r.soc, r.backup_soc,
        store.RELAY[r.relay] || r.relay, store.MODE[r.mode] || r.mode,
      ].join(',') + '\n');
    }
    res.end();
  },
};

// This PC is always allowed. Other devices need APP_KEY once (?key=...), then carry it in a cookie.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const sameKey = (k) => {
  const a = Buffer.from(String(k)), b = Buffer.from(config.appKey);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
function allowed(req, res, url) {
  // A local proxy (tailscale serve) also arrives from loopback; it adds X-Forwarded-For, so those need the key too.
  if (LOOPBACK.has(req.socket.remoteAddress) && !req.headers['x-forwarded-for']) return true;
  if (!config.appKey) return false;
  const q = url.searchParams.get('key');
  const c = /(?:^|;\s*)sse_key=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  const k = q || (c && decodeURIComponent(c)) || req.headers['x-app-key'];
  if (!k || !sameKey(k)) return false;
  if (q) res.setHeader('Set-Cookie', `sse_key=${encodeURIComponent(q)}; Path=/; Max-Age=315360000; HttpOnly; SameSite=Lax`);
  return true;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (!allowed(req, res, url)) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      return res.end(config.appKey ? 'Open /app/?key=<APP_KEY from .env> once on this device.' : 'Set APP_KEY in .env to allow other devices.');
    }
    if (url.pathname === '/app') {
      res.writeHead(301, { Location: '/app/' + url.search });
      return res.end();
    }
    const route = routes[url.pathname];
    if (route) {
      return Promise.resolve(route(req, res, url.searchParams)).catch((e) => {
        log.error('http', e.stack);
        if (!res.headersSent) sendJson(res, { error: e.message }, 500);
      });
    }

    const file = STATIC[url.pathname]
      || path.join(config.publicDir, path.normalize(url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname));
    if (!file.startsWith(config.publicDir) && !Object.values(STATIC).includes(file)) {
      res.writeHead(403); return res.end();
    }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  } catch (e) {
    log.error('http', e.stack);
    sendJson(res, { error: e.message }, 500);
  }
});

server.listen(config.port, config.host, () => {
  log.info('http', `dashboard on http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
});
