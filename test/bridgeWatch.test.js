import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { BridgeWatch } from '../src/bridgeWatch.js';

const MIN = 60_000, HOUR = 60 * MIN;
const settings = { enabled: true, pluggedMin: 30, loadW: 4500, noLinkMin: 180, maxPerDay: 4 };

function setup({ lastLink = null, load = 800 } = {}) {
  let t = Date.parse('2026-12-17T08:00:00');
  const tesla = {
    restarts: 0, link: null, uptime: 50_000,
    status: { state: 'ok', lastEventAt: t },
    enabled: () => true,
    linked() { return this.link; },
    async restart() { this.restarts++; },
    async get() { return { value: this.uptime }; },
  };
  const pushes = [];
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bw-')), 'bw.json');
  const w = new BridgeWatch({ tesla, notify: async (n) => pushes.push(n), houseLoadW: () => load, seed: { lastLink }, file, settings, now: () => t });
  const advance = (ms) => { t += ms; tesla.status.lastEventAt = t; };
  return { w, tesla, pushes, advance, now: () => t, setLoad: (v) => { load = v; } };
}

test('a plugged-in car that vanishes gets a restart after 30 min, and a push once it links again', async () => {
  const s = setup();
  s.tesla.link = { car: 'Car 1', carName: 'Model 3', pluggedIn: true, rssi: -60 };
  await s.w.tick();
  s.tesla.link = null;
  s.advance(29 * MIN); await s.w.tick();
  assert.equal(s.tesla.restarts, 0);
  s.advance(1 * MIN); await s.w.tick();
  assert.equal(s.tesla.restarts, 1);
  assert.match(s.w.status.pending.reason, /^plugged/);
  s.advance(MIN); s.tesla.link = { car: 'Car 1', carName: 'Model 3', pluggedIn: true, rssi: -62 };
  await s.w.tick();
  assert.equal(s.w.status.pending, null);
  assert.equal(s.pushes.length, 1);
  assert.equal(s.pushes[0].car, 'Car 1');
  assert.equal(s.w.status.recent.at(-1).result, 'linked');
});

test('an unplugged car that leaves is left alone until the long timeout', async () => {
  const s = setup();
  s.tesla.link = { car: 'Car 2', carName: 'Model Y', pluggedIn: false, rssi: -90 };
  await s.w.tick();
  s.tesla.link = null;
  s.advance(179 * MIN); await s.w.tick();
  assert.equal(s.tesla.restarts, 0);
  s.advance(MIN); await s.w.tick();
  assert.equal(s.tesla.restarts, 1);
  assert.match(s.w.status.pending.reason, /^long/);
});

test('a car-sized house load with no link restarts after 15 min', async () => {
  const s = setup({ lastLink: { at: Date.parse('2026-12-17T07:59:00'), car: 'Car 1', plugged: false } });
  s.setLoad(6800);
  s.advance(10 * MIN); await s.w.tick();
  assert.equal(s.tesla.restarts, 0);
  s.advance(6 * MIN); await s.w.tick();
  assert.equal(s.tesla.restarts, 1);
  assert.match(s.w.status.pending.reason, /^load/);
});

test('restarts that bring no link back off 12 h, then 24 h, and push once on the second miss', async () => {
  const s = setup({ lastLink: { at: Date.parse('2026-12-17T04:00:00'), car: 'Car 1', plugged: false } });
  await s.w.tick();
  assert.equal(s.tesla.restarts, 1);
  s.advance(15 * MIN); await s.w.tick(); // no link: first miss
  assert.equal(s.w.status.failStreak, 1);
  assert.equal(s.pushes.length, 0);
  s.advance(11 * HOUR); await s.w.tick();
  assert.equal(s.tesla.restarts, 1, 'still inside the 12 h backoff');
  s.advance(HOUR); await s.w.tick();
  assert.equal(s.tesla.restarts, 2);
  s.advance(15 * MIN); await s.w.tick(); // second miss
  assert.equal(s.w.status.failStreak, 2);
  assert.equal(s.pushes.length, 1);
  assert.match(s.pushes[0].title, /still no car link/);
  s.advance(23 * HOUR); await s.w.tick();
  assert.equal(s.tesla.restarts, 2, 'inside the 24 h backoff');
});

test('no restart while the bridge itself is unreachable', async () => {
  const s = setup({ lastLink: { at: Date.parse('2026-12-17T01:00:00'), car: 'Car 1', plugged: true } });
  s.tesla.status.state = 'error';
  await s.w.tick();
  assert.equal(s.tesla.restarts, 0);
});

test('an uptime drop without our restart is recorded as a self-reboot', async () => {
  const s = setup();
  s.tesla.uptime = 50_000;
  await s.w.checkUptime();
  s.advance(5 * MIN); s.tesla.uptime = 100; // rebooted 100 s ago
  await s.w.checkUptime();
  const ev = s.w.status.recent.at(-1);
  assert.equal(ev.type, 'self-reboot');
  assert.equal(ev.at, s.now() - 100_000);
  assert.ok(ev.upBeforeS >= 50_000 && ev.upBeforeS <= 50_300, String(ev.upBeforeS));
});

test('our own restart is not counted as a self-reboot', async () => {
  const s = setup({ lastLink: { at: Date.parse('2026-12-17T04:00:00'), car: 'Car 1', plugged: false } });
  await s.w.checkUptime();
  await s.w.tick(); // restarts
  s.advance(5 * MIN); s.tesla.uptime = 290;
  await s.w.checkUptime();
  assert.ok(!s.w.status.recent.some((e) => e.type === 'self-reboot'));
});
