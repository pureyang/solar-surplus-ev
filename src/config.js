import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;

export const config = {
  root,
  dataDir: path.join(root, 'data'),
  protoDir: path.join(root, 'proto'),
  publicDir: path.join(root, 'public'),
  port: Number(env.PORT || 8787),
  // 127.0.0.1 = this PC only. Set HOST=0.0.0.0 to view from phones on your LAN.
  host: env.HOST || '127.0.0.1',
  // Other devices (phone, tablet app) must send this key once: http://<pc-ip>:8787/app/?key=...
  // This PC (127.0.0.1) never needs it. Empty = other devices are refused.
  appKey: env.APP_KEY || '',
  preferred: (env.PREFERRED_SOURCE || 'local').toLowerCase(),
  fallbackAfterS: Number(env.FALLBACK_AFTER_S || 10),
  // Keep every per-second row forever (~20 GB/yr). Off: per-second rows are kept for the last
  // HISTORY_HOURS (live charts, car control, nightly report); minute averages are always kept.
  recordHistory: ['1', 'true', 'on'].includes(String(env.RECORD_HISTORY ?? '').toLowerCase()),
  historyHours: Math.max(26, Number(env.HISTORY_HOURS || 26)),
  enlighten: {
    base: 'https://enlighten.enphaseenergy.com',
    email: env.ENLIGHTEN_EMAIL || '',
    password: env.ENLIGHTEN_PASSWORD || '',
    siteId: env.ENLIGHTEN_SITE_ID || '',
    // Optional Enlighten cloud features (15-min history, live-stream fallback, serial lookup).
    // These use Enlighten's web endpoints, which Enphase's Terms of Service may not allow. Off by default.
    cloud: ['1', 'true', 'on'].includes(String(env.ENLIGHTEN_CLOUD ?? '').toLowerCase()),
    // How far back to pull Enlighten's 15-min history: days, or "all" for everything the account has.
    backfillDays: String(env.ENLIGHTEN_BACKFILL_DAYS || '365').toLowerCase() === 'all' ? 'all' : Math.max(31, Number(env.ENLIGHTEN_BACKFILL_DAYS) || 365),
  },
  ev: {
    location: env.LOCATION || '',
    lat: Number(env.LAT) || null,
    lon: Number(env.LON) || null,
    minAmps: Number(env.EV_MIN_AMPS || 5),
    maxAmps: Number(env.EV_MAX_AMPS || 32),
    // Fraction of forecast solar the plan relies on; lower = more conservative for the house battery.
    safety: Number(env.EV_SAFETY || 0.85),
    targetSoc: Number(env.EV_TARGET_SOC || 99),
    minIntervalMin: Number(env.NOTIFY_MIN_INTERVAL_MIN || 60),
    // Phone pushes via ntfy are opt-in: NOTIFY=1 (or setting NTFY_TOPIC) turns them on.
    notify: env.NOTIFY != null && env.NOTIFY !== '' ? ['1', 'true', 'on'].includes(String(env.NOTIFY ?? '').toLowerCase()) : Boolean(env.NTFY_TOPIC),
    ntfyTopic: env.NTFY_TOPIC || '',
    ntfyServer: env.NTFY_SERVER || 'https://ntfy.sh',
    // A car must have been off charge this long before another "charging started" push (unplugging resets it).
    chargePushCooldownMin: Number(env.CHARGE_PUSH_COOLDOWN_MIN ?? 60),
  },
  // iPhone app pushes through Apple (src/apns.js). Off until all of these are set.
  apns: {
    keyFile: env.APNS_KEY_FILE || '',   // .p8 from developer.apple.com; a relative path starts at the project folder
    keyId: env.APNS_KEY_ID || '',
    teamId: env.APNS_TEAM_ID || '',
    topic: env.APNS_TOPIC || '',        // the app's bundle id
    host: env.APNS_HOST || '',          // tests only: replaces Apple's server
  },
  // ESPHome Tesla BLE bridge (esphome/tesla-ble.yaml)
  tesla: {
    host: env.TESLA_BLE_HOST || '',
    user: env.TESLA_BLE_USER || '',
    password: env.TESLA_BLE_PASSWORD || '',
    // One bridge, up to two cars ("Active Car" on the bridge). Car 2 is on when TESLA_CAR2_NAME is set.
    cars: [
      // nightMax: NIGHT_CHARGE_CARn_MAX, this car's night top-off stop point all year (0 = use the winter rule).
      { key: 'Car 1', name: env.TESLA_CAR1_NAME || 'Car 1', kwh: Number(env.EV_CAR_KWH || 75), nightMax: Number(env.NIGHT_CHARGE_CAR1_MAX || 0) },
      ...(env.TESLA_CAR2_NAME ? [{ key: 'Car 2', name: env.TESLA_CAR2_NAME, kwh: Number(env.EV_CAR2_KWH || env.EV_CAR_KWH || 75), nightMax: Number(env.NIGHT_CHARGE_CAR2_MAX || 0) }] : []),
    ],
  },
  // Restarts the bridge when its Bluetooth looks stuck (src/bridgeWatch.js). On by default when the bridge is configured.
  bridgeWatch: {
    enabled: !['0', 'false', 'off'].includes(String(env.BRIDGE_WATCH ?? '1').toLowerCase()),
    pluggedMin: Number(env.BRIDGE_WATCH_PLUGGED_MIN || 30),  // a car plugged in at its last link, gone this long
    loadW: Number(env.BRIDGE_WATCH_LOAD_W || 4500),          // house load that means a car is charging unseen
    noLinkMin: Number(env.BRIDGE_WATCH_NO_LINK_MIN || 180),  // no link at all for this long
    maxPerDay: Number(env.BRIDGE_WATCH_MAX_PER_DAY || 4),
  },
  // Automatic EV control over BLE (src/controller.js). On by default when the bridge is configured.
  control: {
    enabled: !['0', 'false', 'off'].includes(String(env.EV_AUTO_CONTROL ?? '1').toLowerCase()),
    intervalS: Math.max(30, Number(env.EV_CONTROL_INTERVAL_S || 60)),
    from: env.EV_AUTO_FROM || '',        // YYYY-MM-DD: first day to take control
    overrideMin: Number(env.EV_OVERRIDE_MIN || 120), // pause after a manual change in the Tesla app
    // Raise the car's charge limit to this when the house battery is full and the car hit its limit (0 = off).
    limitRaiseTo: Number(env.EV_LIMIT_RAISE_TO ?? 90),
    carKwh: Number(env.EV_CAR_KWH || 75),
    // Max Wh a day the car may borrow from the house battery to ride through a dip at min amps (0 = never).
    loanWh: Number(env.EV_LOAN_WH ?? 200), // usable pack size, for the expected-SOC estimate
    // Night top-off on the off-peak rate (PG&E EV2-A / E-ELEC: off-peak midnight-3 PM every day).
    // Charges at EV_MAX_AMPS from NIGHT_CHARGE_FROM to NIGHT_CHARGE_UNTIL; the car stops at its own limit.
    // Winter only (Oct-May) unless NIGHT_CHARGE_ALL_YEAR=1: it's the only time the car may charge from the grid.
    night: {
      enabled: ['1', 'true', 'on'].includes(String(env.NIGHT_CHARGE ?? '').toLowerCase()),
      allYear: ['1', 'true', 'on'].includes(String(env.NIGHT_CHARGE_ALL_YEAR ?? '').toLowerCase()),
      from: env.NIGHT_CHARGE_FROM || '00:00',
      until: env.NIGHT_CHARGE_UNTIL || '07:00',
      // Winter (PG&E: Oct-May) cap on the night top-off, % (0 = off). The car's own limit still applies if lower.
      winterMax: Number(env.NIGHT_CHARGE_WINTER_MAX ?? 70),
    },
  },
  gateway: {
    host: env.GATEWAY_HOST || '',
    serial: env.GATEWAY_SERIAL || '',
    token: env.GATEWAY_TOKEN || '',
    // Fast polls of the gateway. Some firmware/hardware combos stall when polled hard; raise these if so.
    livePollMs: Math.max(1000, Number(env.LOCAL_POLL_MS || 1000)),
    meterPollMs: Math.max(1000, Number(env.METER_POLL_MS || 5000)),
  },
  // Quiet mode (src/quiet.js): slower polling in the evening and overnight while no car is charging.
  quiet: {
    enabled: !['0', 'false', 'off'].includes(String(env.QUIET_POLLING ?? '1').toLowerCase()),
    from: env.QUIET_FROM || '20:00',
    until: env.QUIET_UNTIL || '06:00',
    daylightW: Number(env.QUIET_DAYLIGHT_W || 100),  // at or above this solar W it is not quiet
    livePollMs: Math.max(1000, Number(env.QUIET_LIVE_POLL_MS || 15_000)),
    meterPollMs: Math.max(1000, Number(env.QUIET_METER_POLL_MS || 60_000)),
    batteryPollMs: Math.max(1000, Number(env.QUIET_BATTERY_POLL_MS || 120_000)),
    inverterPollMs: Math.max(1000, Number(env.QUIET_INVERTER_POLL_MS || 900_000)),
    carDwellS: Math.max(60, Number(env.QUIET_CAR_DWELL_S || 600)),  // per car, while neither is plugged in
    evSampleS: Math.max(10, Number(env.QUIET_EV_SAMPLE_S || 60)),   // ev_samples row spacing
  },
};
