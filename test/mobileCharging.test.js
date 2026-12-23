import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitMinute, totals, lastSession } from '../src/mobileCharging.js';

test('solar serves the house first, then the car', () => {
  // 7 kW solar, 1 kW house, 6 kW car: all solar.
  assert.deepEqual(splitMinute({ carW: 6000, pvW: 7000, loadW: 7000, battW: 0 }), { solar: 6000, battery: 0, grid: 0 });
  // 3 kW solar, 1 kW house: 2 kW of the car is solar, the rest grid.
  assert.deepEqual(splitMinute({ carW: 6000, pvW: 3000, loadW: 7000, battW: 0 }), { solar: 2000, battery: 0, grid: 4000 });
});

test('the house battery covers the house before the car', () => {
  // Evening: no solar, 1 kW house, 6 kW car, battery giving 7 kW: 6 kW of it is the car's.
  assert.deepEqual(splitMinute({ carW: 6000, pvW: 0, loadW: 7000, battW: 7000 }), { solar: 0, battery: 6000, grid: 0 });
  // Battery giving only 1 kW: all of it goes to the house, the car is on the grid.
  assert.deepEqual(splitMinute({ carW: 6000, pvW: 0, loadW: 7000, battW: 1000 }), { solar: 0, battery: 0, grid: 6000 });
  // A charging battery (negative) gives the car nothing.
  assert.deepEqual(splitMinute({ carW: 2000, pvW: 0, loadW: 3000, battW: -500 }), { solar: 0, battery: 0, grid: 2000 });
});

test('a minute with no house data counts as grid', () => {
  const t = totals([{ m: 0, wsec: 6000 * 60, pv: null, load: null, batt: null }]);
  assert.equal(t.wh, 100);
  assert.equal(t.gridWh, 100);
  assert.equal(t.solarWh, 0);
});

test('lastSession stops at a gap of more than 15 minutes', () => {
  const rows = [
    { ts: 10_000, battery: 80, energy_added: 21.1 },
    { ts: 9_400, battery: 75, energy_added: 18 },
    { ts: 8_800, battery: 71, energy_added: 14.6 }, // 10 min before: same session
    { ts: 3_000, battery: 60, energy_added: 5 }, // 96 min before: an earlier session
  ];
  assert.deepEqual(lastSession(rows), { start: 8_800, end: 10_000, startSoc: 71, endSoc: 80, addedKwh: 21.1 });
  assert.equal(lastSession([]), null);
});
