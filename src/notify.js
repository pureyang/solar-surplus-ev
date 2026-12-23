// Phone notifications. Once the iPhone app has registered, every message goes to it (src/apns.js), and ntfy
// (https://ntfy.sh, on with NOTIFY=1) is only the fallback when Apple doesn't take it. Without the app, ntfy only.
// Each app push carries { kind, car }, so a tap opens that car's charging screen.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { writeNotification } from './db.js';
import { log } from './log.js';
import { deviceCount, pushToDevices } from './apns.js';

const topicFile = path.join(config.dataDir, 'ntfy.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Keeps the same delivery id across retries, so a retry can't show twice on the phone. Returns the last error, or null if a phone got it.
async function sendToIphone({ title, body, collapseId, data }) {
  let error = null;
  for (let attempt = 0; attempt < 3 && deviceCount(); attempt++) {
    if (attempt) await wait(attempt * 5000);
    const r = await pushToDevices({ title, body, collapseId, data });
    if (r.sent) return null;
    error = r.error;
  }
  return error;
}

// Topic name is the only secret on public ntfy.sh, so generate an unguessable one.
export function ntfyTopic() {
  if (config.ev.ntfyTopic) return config.ev.ntfyTopic;
  try { return JSON.parse(fs.readFileSync(topicFile, 'utf8')).topic; } catch {}
  const topic = `enphase-ev-${crypto.randomBytes(9).toString('hex')}`;
  fs.writeFileSync(topicFile, JSON.stringify({ topic }, null, 2));
  return topic;
}

export function ntfyUrl() {
  return `${config.ev.ntfyServer.replace(/\/$/, '')}/${ntfyTopic()}`;
}

// car: the car key ('Car 1') the message is about, if any; the app opens that car's charging screen on a tap.
export async function notify({ kind, title, body, amps, priority = 3, tags = [], collapseId, car = null }) {
  const ts = Math.floor(Date.now() / 1000);
  let iphoneError = null;
  if (deviceCount()) {
    iphoneError = await sendToIphone({ title, body, collapseId, data: { kind, ...(car ? { car } : {}) } });
    if (!iphoneError) {
      writeNotification({ ts, kind, title, body, amps, sent: true, error: null });
      log.info('notify', `${kind}: ${title} (iPhone)`);
      return true;
    }
    log.warn('notify', `iPhone push failed: ${iphoneError}`);
  }
  // Pushes off: keep the message in the dashboard log only, and count it as delivered.
  if (!config.ev.notify) {
    writeNotification({ ts, kind, title, body, amps, sent: !iphoneError, error: iphoneError || 'push off' });
    return !iphoneError;
  }
  let sent = false, error = null;
  // Laptop Wi-Fi drops briefly after waking; retry a few times before giving up.
  for (let attempt = 0; attempt < 4 && !sent; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, attempt * 5000));
    try {
      const res = await fetch(ntfyUrl(), {
        method: 'POST',
        // ntfy headers must be ASCII; emoji go through Tags.
        headers: { Title: title.replace(/[^\x20-\x7e]/g, ''), Priority: String(priority), Tags: tags.join(',') },
        body,
      });
      sent = res.ok;
      error = res.ok ? null : `ntfy ${res.status}`;
    } catch (e) {
      error = (e.cause && e.cause.code) || e.message;
    }
  }
  writeNotification({ ts, kind, title, body, amps, sent, error });
  log.info('notify', `${kind}: ${title}${error ? ` (FAILED: ${error})` : ''}`);
  return sent;
}
