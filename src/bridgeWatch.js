// Watchdog for the Tesla BLE bridge: restarts it when its Bluetooth looks stuck.
//
// The failure: the bridge stays on Wi-Fi and answers REST, its "BLE Connection" switch stays ON, but no car links
// again until it's restarted (Oct 31-Nov 10, Nov 14-19, Nov 27-Dec 16 2026). Pressing its Restart button fixed it
// each time within seconds. But no link is also normal when the cars are away, or parked unplugged, so the triggers
// below look for signs that a car is actually there:
//
//   plugged  the last real reading had the car plugged in and the link has been gone BRIDGE_WATCH_PLUGGED_MIN (30).
//            Drivers unplug before leaving, so a plugged-in car that vanishes points at the bridge.
//   load     the house has averaged BRIDGE_WATCH_LOAD_W (4500) for 15 min with no link for 15 min: a car is charging
//            that the bridge can't see.
//   long     no link at all for BRIDGE_WATCH_NO_LINK_MIN (180). Also fires while the cars are away; a restart takes
//            ~10 s and harms nothing, and the backoff below keeps it rare.
//
// Limits: 30 min between restarts; after a restart that brings no link within 15 min, wait 12 h, then 24 h;
// at most BRIDGE_WATCH_MAX_PER_DAY (4) a day. Any real link resets the backoff.
// Pushes: when a restart brings a car back, and once when two restarts in a row didn't. Nothing for routine misses.
// It also notes when the bridge rebooted on its own (uptime went down without our restart): it has crashed with a
// failed assert (Dec 16). Those and every restart are kept in data/bridge-watch.json for /ev-health.
import fs from 'node:fs';
import { log } from './log.js';

const MIN = 60_000, HOUR = 60 * MIN;
const BACKOFF = [12 * HOUR, 24 * HOUR];
const KEEP = 50; // events kept in the file

export class BridgeWatch {
  constructor({ tesla, notify, houseLoadW, seed = {}, file, settings, now = () => Date.now() }) {
    Object.assign(this, { tesla, notify, houseLoadW, file, settings: settings, now });
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    this.s = {
      lastLink: saved.lastLink ?? seed.lastLink ?? null, // { at, car, plugged, rssi }
      pending: saved.pending ?? null, // the restart we're waiting on: { at, reason }
      failStreak: saved.failStreak ?? 0,
      nextAllowedAt: saved.nextAllowedAt ?? 0,
      uptime: saved.uptime ?? null, // { at, s }
      events: saved.events ?? [], // { at, type: 'restart' | 'self-reboot', ... }
    };
  }

  start() {
    if (!this.tesla.enabled() || !this.settings.enabled) return;
    setInterval(() => this.tick().catch((e) => log.warn('bridge', e.message)), MIN);
    setInterval(() => this.checkUptime().catch(() => {}), 5 * MIN);
    setTimeout(() => this.checkUptime().catch(() => {}), 20_000);
  }

  save() {
    try { fs.writeFileSync(this.file, JSON.stringify(this.s, null, 1)); } catch (e) { log.warn('bridge', `save: ${e.message}`); }
  }

  record(ev) {
    this.s.events.push(ev);
    if (this.s.events.length > KEEP) this.s.events.splice(0, this.s.events.length - KEEP);
  }

  get status() {
    const { lastLink, pending, failStreak, nextAllowedAt, events } = this.s;
    return { lastLink, pending, failStreak, nextAllowedAt, recent: events.slice(-10) };
  }

  // Why the bridge should be restarted now, or null.
  reasonToRestart(now) {
    const { pluggedMin, loadW, noLinkMin, maxPerDay } = this.settings;
    const last = this.s.lastLink;
    const since = last ? (now - last.at) / MIN : Infinity;
    if (now < this.s.nextAllowedAt) return null;
    const recent = this.s.events.filter((e) => e.type === 'restart' && now - e.at < 24 * HOUR);
    if (recent.length >= maxPerDay) return null;
    if (recent.length && now - recent[recent.length - 1].at < 30 * MIN) return null;
    const ago = since === Infinity ? 'ever' : since >= 120 ? `${(since / 60).toFixed(1)} h` : `${Math.round(since)} min`;
    if (last?.plugged && since >= pluggedMin) return `plugged: ${last.car} was plugged in at its last link, ${ago} ago`;
    if (since >= 15) {
      const w = this.houseLoadW();
      if (w != null && w >= loadW) return `load: house averaging ${(w / 1000).toFixed(1)} kW with no car link for ${ago}`;
    }
    if (since >= noLinkMin) return `long: no car link for ${ago}`;
    return null;
  }

  async tick() {
    const now = this.now();
    const t = this.tesla;
    const linked = t.linked();
    if (linked) {
      this.s.lastLink = { at: now, car: linked.car, plugged: Boolean(linked.pluggedIn), rssi: linked.rssi };
      if (this.s.pending) await this.resolve(now, linked);
      this.s.failStreak = 0; this.s.nextAllowedAt = 0;
      return this.save();
    }
    const p = this.s.pending;
    if (p && now - p.at >= 15 * MIN) await this.resolve(now, null);
    if (this.s.pending) return;
    // Pressing Restart needs the bridge on Wi-Fi; if it isn't, there's nothing to press.
    if (t.status.state !== 'ok' || now - t.status.lastEventAt > 2 * MIN) return;
    const reason = this.reasonToRestart(now);
    if (!reason) return;
    // What the bridge looked like when stuck. Heap sensors exist from the Dec 2026 firmware on; null before.
    const read = async (e) => { try { const v = (await t.get(e)).value; return typeof v === 'number' ? Math.round(v) : null; } catch { return null; } };
    const uptimeS = await read('sensor/Uptime');
    const heapFree = await read('sensor/Heap Free');
    const heapBlock = await read('sensor/Heap Max Block');
    log.warn('bridge', `restarting the Tesla bridge (${reason}; up ${uptimeS != null ? Math.round(uptimeS / 3600) + ' h' : '?'}, heap free ${heapFree ?? '?'}, max block ${heapBlock ?? '?'})`);
    try {
      await t.restart();
    } catch (e) {
      log.warn('bridge', `restart failed: ${e.message}`);
      return;
    }
    this.s.pending = { at: now, reason };
    this.record({ at: now, type: 'restart', reason, uptimeS, heapFree, heapBlock, result: null });
    this.s.uptime = null; // the drop that follows is ours, not a crash
    this.save();
  }

  async resolve(now, linked) {
    const p = this.s.pending;
    this.s.pending = null;
    const ev = [...this.s.events].reverse().find((e) => e.type === 'restart' && e.at === p.at);
    const mins = Math.round((now - p.at) / MIN);
    if (linked) {
      if (ev) Object.assign(ev, { result: 'linked', after: mins, car: linked.car, rssi: linked.rssi });
      log.info('bridge', `restart worked: ${linked.carName} linked at ${linked.rssi} dBm after ${mins} min`);
      await this.notify({ kind: 'BRIDGE', title: `Tesla bridge restarted: ${linked.carName} is linked again`,
        body: `No car link (${p.reason.replace(/^\w+: /, '')}). The bridge was restarted and ${linked.carName} linked at ${linked.rssi} dBm.`,
        priority: 3, tags: ['wrench'], car: linked.car }).catch(() => {});
      return;
    }
    if (ev) ev.result = 'no link';
    this.s.failStreak++;
    this.s.nextAllowedAt = now + BACKOFF[Math.min(this.s.failStreak, BACKOFF.length) - 1];
    log.info('bridge', `restart brought no car link; next allowed ${new Date(this.s.nextAllowedAt).toLocaleString()}`);
    if (this.s.failStreak === 2) {
      await this.notify({ kind: 'BRIDGE', title: 'Tesla bridge: still no car link',
        body: 'Two bridge restarts in a row brought no car link. If a car is parked at the charger, the bridge may need a power cycle; if both cars are away, ignore this.',
        priority: 3, tags: ['warning'] }).catch(() => {});
    }
    this.save();
  }

  // Uptime that went down without our restart = the bridge rebooted on its own (a crash, or a power cut).
  async checkUptime() {
    const now = this.now();
    const v = (await this.tesla.get('sensor/Uptime')).value;
    if (typeof v !== 'number') return;
    const prev = this.s.uptime;
    const expected = prev ? prev.s + (now - prev.at) / 1000 : null;
    if (prev && v < expected - 120) {
      const bootAt = now - v * 1000;
      const upBefore = prev.s + Math.max(0, bootAt - prev.at) / 1000; // up at least this long before the reboot
      this.record({ at: bootAt, type: 'self-reboot', upBeforeS: Math.round(upBefore) });
      log.warn('bridge', `the Tesla bridge rebooted on its own about ${Math.round(v / 60)} min ago, after ~${(upBefore / 3600).toFixed(1)} h up`);
    }
    this.s.uptime = { at: now, s: v };
    this.save();
  }
}
