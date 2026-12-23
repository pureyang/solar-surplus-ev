---
name: ev-health
description: Health check for the Solar Surplus EV system. Covers the Enphase gateway and Enlighten connection, ongoing data collection, the Tesla BLE bridge, when each car last really connected, and each car's last real SOC. Use for /ev-health, or when asked whether the system is healthy, whether data is still collecting, whether a car is connected, or what a car's last SOC was.
allowed-tools: Bash(node --disable-warning=ExperimentalWarning .claude/skills/ev-health/health.mjs)
---

# /ev-health

Run this from the project root. It takes a few seconds, writes nothing, and sends no commands:

```bash
node --disable-warning=ExperimentalWarning .claude/skills/ev-health/health.mjs
```

Marks: `✓` OK, `≈` warning, `✗` problem, `-` information only.

## How to report it

1. Start with one sentence: is it healthy, and what is the most important problem?
2. Give a short table with Enphase, data collection and the Tesla bridge, then one row per car with its last real link and last real SOC. Always give the date and how long ago.
3. Keep each car's SOC tied to its reading time. An old SOC is not the car's current charge.
4. Explain any `✗` in plain words, say what it stops working, and give the next step. Leave out `✓` detail unless asked.

Use the marks ✓ ≈ ✗ with words. Do not use red or green to show good or bad.

## What is and isn't evidence

Each of these looks like proof of a car connection and isn't:

- **Rows in `ev_samples`.** `TeslaSource.live()` checks `bleConnected`, which is the bridge's "BLE Connection" switch. That switch stays ON with no car in range, so empty rows keep arriving every 10 s (every 60 s in quiet mode).
- **`battery` in `ev_samples`, `/api/app` and the tablet.** The bridge remembers the last values it read from any car. When a new client subscribes to its `/events` stream, including a server restart, it replays them to the server, which records them under whichever car is active. One car's SOC can appear under the other car.
- **"Auto: started EV at N A" in the log or in `notifications`.** `command()` only checks that the bridge accepted the HTTP request.
- **"Solar goal: met".** With `carRoomMinutes: 0` the goal was only checked against the house battery, because no car data was available.

The real evidence is a non-null `rssi` (the "BLE Signal" sensor), which is only a number while the link is up. The script's "Last real SOC" also needs the next row to be the same car with the same SOC. That filters out lone bad readings, such as Car 2's one-row 18% on Oct 28, 98 minutes after a real 76%.

"Values moving" counts distinct readings because a frozen feed still writes rows. In quiet mode (20:00 to 06:00 by default) `samples` still gets a row every second, but each value is held for about 15 s.

## Reading the car results

Old links are not automatically a fault:

- Signal history shows about -50 to -70 dBm for a car plugged in at the charger, but about -85 to -102 dBm for an unplugged car, and unplugged cars rarely connected at all. So no link can simply mean no car is parked near the bridge.
- Ask where the cars are before calling it a fault.
- If a car is near the bridge and still has no link, a stuck Bluetooth stack on the bridge is the next suspect. "Bridge" shows its uptime, so compare that with the last real link.

## The watchdog and the bridge's own log

- **Watchdog** lines come from `data/bridge-watch.json` (`src/bridgeWatch.js`). The server restarts the bridge on its own when a car that was plugged in at its last link has been gone 30 min, when the house draws 4.5 kW+ with no link, or after 3 h with no link. "brought a car back" counts restarts after which a car linked within 15 min. Restarts that bring nothing back while the cars are away are expected.
- **Bridge reboots** are reboots the server didn't ask for: a crash or a power cut. The firmware's own backup watchdog also reboots after 8 h with no link, and those count here too; the bridge log says which.
- **Bridge memory** (free heap, largest block, last reset reason) needs the Dec 2026 firmware. Heap that falls from day to day points to a leak.
- **Bridge log capture** is `data/bridge-logs/YYYY-MM-DD.log`, written by `scripts/bridge-logs.py` under launchd (`com.lexco.solar-surplus-ev.bridge-logs`). Read it for the minutes before a failure: `health:` lines every 10 min, `BLE connected` / `BLE disconnected`, and any `CRASH DETECTED ON PREVIOUS BOOT` block. Decode crash addresses with `llvm-addr2line -pfiaC -e esphome/.esphome/build/tesla-ble/build/firmware.elf <addresses>`; that only works if the elf is from the build on the bridge. Mask Bluetooth addresses when quoting it.

## Rules

- **Never open the bridge's `/events` stream to diagnose it, not even to read it.** That triggers the replay above and writes false readings into `ev_samples`. Use single REST GETs like `/sensor/BLE%20Signal`, as the script does.
- Don't restart the bridge or server, send a car command, or edit the database unless the user asks. (The watchdog restarting the bridge on its own is fine; don't add restarts of your own.)
- Don't run `npm run probe` as part of this check. It forces a new Enlighten login and opens the cloud live stream. Offer it if Enlighten looks broken.
- Don't print VINs, Bluetooth addresses, the gateway serial, tokens or anything from `.env`.

## If the app server isn't answering

The script still reports from the database and the devices. On this Mac the server runs under launchd:

```bash
launchctl print gui/$(id -u)/com.lexco.solar-surplus-ev | grep -E 'state|pid|runs|last exit'
tail -30 data/server.log
```
