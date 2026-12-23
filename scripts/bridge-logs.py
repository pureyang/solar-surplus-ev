"""Keep the Tesla BLE bridge's own log on disk: data/bridge-logs/YYYY-MM-DD.log, 14 days kept.

Why: the bridge's Bluetooth gets stuck, or it crashes with a failed assert, days after a boot, and a reboot wipes
whatever it said. This stays connected to the bridge's native API (port 6053, key from esphome/secrets.yaml) and
writes every log line with the Mac's time, so the lines from just before the next failure are on disk.

Logs only: it never subscribes to entity states, so it can't make the bridge replay remembered car values into the
server (that only happens on the web_server /events stream). VINs are masked as <VIN1>/<VIN2>.

Run by launchd (com.lexco.solar-surplus-ev.bridge-logs) through uv:
  uv run --no-project --python 3.12 --with aioesphomeapi==46.35.1 python -I scripts/bridge-logs.py
"""
import asyncio
import datetime as dt
import os
import re
import sys

from aioesphomeapi import APIClient, LogLevel

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, 'data', 'bridge-logs')
KEEP_DAYS = 14
ANSI = re.compile(r'\x1b\[[0-9;]*m')
# The bridge said nothing for this long: treat the connection as dead and reconnect.
SILENT_S = 300


def env_file(path):
    out = {}
    try:
        for line in open(path, encoding='utf-8'):
            m = re.match(r'\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$', line)
            if m:
                out[m.group(1)] = m.group(2).strip().strip('"\'')
    except OSError:
        pass
    return out


def secret(text, name):
    m = re.search(r'^%s:\s*"?([^"\n#]*)"?' % re.escape(name), text, re.M)
    return m.group(1).strip() if m else ''


class Writer:
    def __init__(self, masks):
        self.masks = [(v, label) for v, label in masks if len(v) == 17]
        self.day = None
        self.f = None
        os.makedirs(OUT_DIR, exist_ok=True)

    def line(self, text):
        now = dt.datetime.now()
        day = now.strftime('%Y-%m-%d')
        if day != self.day:
            if self.f:
                self.f.close()
            self.day = day
            self.f = open(os.path.join(OUT_DIR, day + '.log'), 'a', encoding='utf-8')
            self.prune(now)
        text = ANSI.sub('', text).rstrip()
        for v, label in self.masks:
            text = text.replace(v, label)
        self.f.write('%s %s\n' % (now.strftime('%H:%M:%S.%f')[:-3], text))
        self.f.flush()

    def prune(self, now):
        cutoff = (now - dt.timedelta(days=KEEP_DAYS)).strftime('%Y-%m-%d')
        for name in os.listdir(OUT_DIR):
            if re.fullmatch(r'\d{4}-\d\d-\d\d\.log', name) and name[:10] < cutoff:
                os.remove(os.path.join(OUT_DIR, name))


async def session(host, key, w):
    cli = APIClient(host, 6053, None, noise_psk=key, client_info='solar-surplus-ev bridge-logs')
    lost = asyncio.Event()

    async def on_stop(expected):
        lost.set()

    await asyncio.wait_for(cli.connect(on_stop=on_stop, login=True), 30)
    info = await cli.device_info()
    w.line('--- connected: %s, ESPHome %s, compiled %s' % (info.name, info.esphome_version, info.compilation_time))
    last = [asyncio.get_running_loop().time()]

    def on_log(msg):
        last[0] = asyncio.get_running_loop().time()
        w.line(msg.message.decode('utf-8', errors='replace'))

    cli.subscribe_logs(on_log, log_level=LogLevel.LOG_LEVEL_VERY_VERBOSE)
    # A dropped connection ends this at once (on_stop), so a reboot's first lines aren't missed. A link that dies
    # without the library noticing goes quiet instead, so after SILENT_S of quiet, ask the bridge something.
    try:
        while not lost.is_set():
            try:
                await asyncio.wait_for(lost.wait(), 30)
            except asyncio.TimeoutError:
                pass
            if lost.is_set():
                raise ConnectionError('connection closed (bridge rebooting?)')
            if asyncio.get_running_loop().time() - last[0] > SILENT_S:
                # Quiet isn't proof of a dead link (a healthy bridge can be silent), so ask it something.
                await asyncio.wait_for(cli.device_info(), 20)
                last[0] = asyncio.get_running_loop().time()
    finally:
        try:
            await cli.disconnect()
        except Exception:
            pass


async def main():
    env = env_file(os.path.join(ROOT, '.env'))
    host = env.get('TESLA_BLE_HOST', '')
    secrets = open(os.path.join(ROOT, 'esphome', 'secrets.yaml'), encoding='utf-8').read()
    key = secret(secrets, 'api_encryption_key')
    if not host or not key:
        sys.exit('TESLA_BLE_HOST (.env) or api_encryption_key (esphome/secrets.yaml) missing')
    w = Writer([(secret(secrets, 'tesla_vin'), '<VIN1>'), (secret(secrets, 'tesla_vin_2'), '<VIN2>')])
    delay = 3
    while True:
        started = asyncio.get_running_loop().time()
        try:
            await session(host, key, w)
        except Exception as e:  # unreachable, rebooting, timed out: note it and try again
            w.line('--- disconnected: %s: %s' % (type(e).__name__, str(e)[:200]))
        # Back off while the bridge stays away (up to 1 min); reconnect fast after a session that lasted, so a
        # rebooting bridge (~10 s) is back in the log within seconds.
        delay = 3 if asyncio.get_running_loop().time() - started > 120 else min(delay * 2, 60)
        await asyncio.sleep(delay)


if __name__ == '__main__':
    asyncio.run(main())
