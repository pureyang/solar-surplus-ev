import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mayHoldAtMin, stopAfterDark } from '../src/gridRule.js';
import { inNightWindow, isWinter } from '../src/nightTarget.js';

const dip = { charging: true, next: 0, planSaysNo: false, pv: 1800, importW: 0, excessW: 400, minW: 1200, loanWh: 0, loanMax: 200 };

test('a dip holds at min amps on the battery loan while the house is not importing', () => {
  assert.equal(mayHoldAtMin(dip), true);
});

test('no hold while the house imports, even with the loan untouched (Dec 23: battery full and idle, 1 kW from the grid)', () => {
  assert.equal(mayHoldAtMin({ ...dip, importW: 1018 }), false);
  assert.equal(mayHoldAtMin({ ...dip, importW: 1018, excessW: 1300 }), false);
  assert.equal(mayHoldAtMin({ ...dip, importW: 140 }), true); // inside the margin
});

test('no hold once the loan is used up, or when the plan says stop, or after dark', () => {
  assert.equal(mayHoldAtMin({ ...dip, loanWh: 200 }), false);
  assert.equal(mayHoldAtMin({ ...dip, loanWh: 200, excessW: 1300 }), true); // solar alone covers min amps
  assert.equal(mayHoldAtMin({ ...dip, planSaysNo: true }), false);
  assert.equal(mayHoldAtMin({ ...dip, pv: 50 }), false);
  assert.equal(mayHoldAtMin({ ...dip, next: 5 }), false);
});

test('after dark any session is stopped, ours or the car\'s own', () => {
  assert.equal(stopAfterDark({ charging: true, pv: 0 }), true);
  assert.equal(stopAfterDark({ charging: false, pv: 0 }), false);
  assert.equal(stopAfterDark({ charging: true, pv: 500 }), false);
});

test('night window: winter only unless all year', () => {
  const at = (s) => new Date(s);
  const w = { from: '00:00', until: '07:00' };
  assert.equal(inNightWindow(at('2026-12-23T01:00:00'), w), true);
  assert.equal(inNightWindow(at('2026-12-23T07:00:00'), w), false);
  assert.equal(inNightWindow(at('2026-12-23T23:30:00'), w), false);
  assert.equal(inNightWindow(at('2026-07-10T01:00:00'), w), false);
  assert.equal(inNightWindow(at('2026-07-10T01:00:00'), { ...w, allYear: true }), true);
  assert.equal(inNightWindow(at('2026-12-23T23:30:00'), { from: '23:00', until: '06:00' }), true);
  assert.deepEqual([5, 6, 9, 10].map(isWinter), [true, false, false, true]);
});
