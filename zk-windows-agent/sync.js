const fs = require('fs');
const path = require('path');
const ZKLib = require('zkteco-js');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const STATE_PATH = path.join(__dirname, 'sync-state.json');
const USERS_PATH = path.join(__dirname, 'device-users.json');

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const ZK_IP = process.env.ZK_IP || config.zkIp || '192.168.1.201';
const ZK_PORT = Number(process.env.ZK_PORT || config.zkPort || 4370);
const ZK_TIMEOUT = Number(config.zkTimeoutMs || 10000);
const ZK_IN_PORT = Number(config.zkInPort || 4000);
const VPS_URL = (process.env.VPS_URL || config.vpsUrl || 'http://185.193.67.45:3008').replace(/\/+$/, '');
const DEVICE_NAME = config.deviceName || 'ZKTeco MB20 - الشركة';
const INTERVAL_MS = Math.max(10, Number(config.syncIntervalSeconds || 30)) * 1000;
const LOOKBACK_DAYS = Number(config.lookbackDays ?? 30);
const BATCH_SIZE = Math.max(20, Number(config.batchSize || 200));
const USERS_ONLY = process.argv.includes('--users-only');

let isRunning = false;

function formatLocalDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatLocalDateTime(d) {
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${formatLocalDate(d)} ${hh}:${mm}:${ss}`;
}

function loadSentKeys() {
  try {
    if (!fs.existsSync(STATE_PATH)) return new Set();
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    return new Set(Array.isArray(raw.sentKeys) ? raw.sentKeys : []);
  } catch {
    return new Set();
  }
}

function saveSentKeys(sentSet) {
  // Keep latest 30,000 punch-keys so check-in and check-out punches are tracked compactly
  const arr = Array.from(sentSet).slice(-30000);
  fs.writeFileSync(
    STATE_PATH,
    JSON.stringify({ updatedAt: new Date().toISOString(), sentKeys: arr }, null, 2),
    'utf8'
  );
}

async function postJson(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}: ${text}`);
  }
  return data;
}

async function syncOnce() {
  if (isRunning) return;
  isRunning = true;

  const zk = new ZKLib(ZK_IP, ZK_PORT, ZK_TIMEOUT, ZK_IN_PORT);
  const nowStr = new Date().toLocaleTimeString('ar-EG');

  try {
    console.log(`[${nowStr}] Connecting to ZKTeco MB20 at ${ZK_IP}:${ZK_PORT}...`);
    await zk.createSocket();

    // Read-only clock check: detect drift vs Windows Server local time (never calls zk.setTime)
    let clockOffsetMs = Number(config.clockOffsetHours || 0) * 3600 * 1000;
    try {
      const devTime = await zk.getTime();
      const serverNow = new Date();
      if (devTime && !isNaN(new Date(devTime).getTime())) {
        const deviceNow = new Date(devTime);
        const driftMinutes = Math.round((deviceNow.getTime() - serverNow.getTime()) / 60000);
        console.log(`[${nowStr}] Windows Time: ${formatLocalDateTime(serverNow)} | MB20 Clock: ${formatLocalDateTime(deviceNow)}`);
        if (!config.clockOffsetHours && Math.abs(driftMinutes) >= 5 && Math.abs(driftMinutes) <= 365 * 24 * 60) {
          clockOffsetMs = driftMinutes * 60000;
          const sign = driftMinutes > 0 ? '+' : '';
          console.log(`[${nowStr}] Detected MB20 clock drift (${sign}${driftMinutes} min) -> auto-correcting timestamps in sync only (device untouched).`);
        }
      } else {
        console.warn(`[${nowStr}] Warning: MB20 getTime() returned empty/invalid value (${devTime}).`);
      }
    } catch (timeErr) {
      console.warn(`[${nowStr}] Warning: Could not read MB20 clock via getTime(): ${timeErr.message}`);
    }
    if (clockOffsetMs !== 0) {
      console.log(`[${nowStr}] Active timestamp adjustment: ${-Math.round(clockOffsetMs / 60000)} min.`);
    }

    // Export users list so admin can see exact PINs on the device
    try {
      const usersRes = await zk.getUsers();
      const users = (usersRes && Array.isArray(usersRes.data) ? usersRes.data : []).map((u) => ({
        uid: u.uid,
        zk_user_id: String(u.userId || u.uid || '').trim(),
        name: u.name || '',
        role: u.role
      }));
      if (users.length > 0) {
        fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2), 'utf8');
        if (USERS_ONLY) {
          console.log(`Found ${users.length} users on MB20 (saved to device-users.json):`);
          console.table(users);
          return;
        }
        try {
          await postJson(`${VPS_URL}/api/attendance/device-users`, { users });
        } catch {}
      }
    } catch (userErr) {
      console.warn(`[${nowStr}] Warning: Could not fetch device user list: ${userErr.message}`);
      if (USERS_ONLY) return;
    }

    const attRes = await zk.getAttendances();
    const rawLogs = attRes && Array.isArray(attRes.data) ? attRes.data : [];
    console.log(`[${nowStr}] Read ${rawLogs.length} total log(s) from MB20.`);

    // Map fields across zkteco-js (user_id, record_time) and node-zklib (deviceUserId, recordTime)
    const normalizedLogs = rawLogs
      .map((item) => {
        const zkId = String(item.user_id || item.deviceUserId || item.userId || item.uid || '').trim();
        const rawTime = item.record_time || item.recordTime || item.attTime;
        const rawT = rawTime ? new Date(rawTime) : null;
        const t = (rawT && !isNaN(rawT.getTime())) ? new Date(rawT.getTime() - clockOffsetMs) : null;
        return { zkId, rawT, t };
      })
      .filter((x) => x.zkId && x.rawT && x.t && !isNaN(x.t.getTime()));

    if (rawLogs.length > 0 && normalizedLogs.length === 0) {
      console.warn(`[${nowStr}] Warning: Could not parse log format. Sample:`, JSON.stringify(rawLogs[0]));
    }

    // Anchor lookback window to the latest timestamp on the device (safe even if server/device clocks differ)
    let maxPunchMs = 0;
    for (const x of normalizedLogs) {
      if (x.t.getTime() > maxPunchMs) maxPunchMs = x.t.getTime();
    }
    const cutoffMs = (LOOKBACK_DAYS > 0 && maxPunchMs > 0)
      ? maxPunchMs - LOOKBACK_DAYS * 24 * 60 * 60 * 1000
      : 0;

    // Sort chronologically so earliest arrival punch per day is preserved
    const parsedLogs = normalizedLogs
      .filter((x) => x.t.getTime() >= cutoffMs)
      .sort((a, b) => a.t.getTime() - b.t.getTime());

    const sentKeys = loadSentKeys();
    const pendingRecords = [];
    const seenInRun = new Set();

    for (const log of parsedLogs) {
      // Key per raw device timestamp so clock-drift correction never re-sends identical punches
      const punchKey = `${log.zkId}|${log.rawT.toISOString()}`;
      if (sentKeys.has(punchKey) || seenInRun.has(punchKey)) continue;
      seenInRun.add(punchKey);
      pendingRecords.push({
        punchKey,
        record: {
          zk_user_id: log.zkId,
          check_in: log.t.toISOString(),
          device_name: DEVICE_NAME
        }
      });
    }

    if (pendingRecords.length === 0) {
      console.log(`[${nowStr}] No new attendance punches to upload.`);
      // Keep device status fresh on VPS
      try {
        await postJson(`${VPS_URL}/api/attendance/sync-device/1`, { ip_address: ZK_IP });
      } catch {}
      return;
    }

    console.log(`[${nowStr}] Uploading ${pendingRecords.length} new punch(es) to ${VPS_URL}...`);
    let totalInserted = 0;

    for (let i = 0; i < pendingRecords.length; i += BATCH_SIZE) {
      const chunk = pendingRecords.slice(i, i + BATCH_SIZE);
      const res = await postJson(`${VPS_URL}/api/attendance/import-zk`, {
        records: chunk.map((c) => c.record)
      });
      totalInserted += Number(res.insertedCount || 0);
      for (const c of chunk) sentKeys.add(c.punchKey);
      saveSentKeys(sentKeys);
    }

    try {
      await postJson(`${VPS_URL}/api/attendance/sync-device/1`, { ip_address: ZK_IP });
    } catch {}

    console.log(`[${nowStr}] Sync complete! Inserted ${totalInserted} new record(s) on VPS.`);
  } catch (err) {
    console.error(`[${nowStr}] Sync error:`, err.message || err);
  } finally {
    try {
      await zk.disconnect();
    } catch {}
    isRunning = false;
  }
}

(async () => {
  console.log('====================================================');
  console.log('  Cash Safe - ZKTeco MB20 Windows Server Sync Agent');
  console.log(`  Device: ${ZK_IP}:${ZK_PORT}`);
  console.log(`  VPS:    ${VPS_URL}`);
  console.log(`  Every:  ${INTERVAL_MS / 1000}s`);
  console.log('====================================================');

  await syncOnce();
  if (!USERS_ONLY) {
    setInterval(syncOnce, INTERVAL_MS);
  }
})();
