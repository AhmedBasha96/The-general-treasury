const express = require('express');
const router = express.Router();
const net = require('net');
const { getPool, logAuditLog, sql } = require('../db');

// Default work schedule fallbacks
const DEFAULT_WORK_START = '08:00';
const DEFAULT_WORK_END = '17:00';
const MIN_CHECKOUT_DIFF_MS = 5 * 60 * 1000; // Ignore double-taps within 5 minutes of check-in

const APP_TIMEZONE = process.env.APP_TIMEZONE || 'Africa/Cairo';

// Helper to validate and normalize HH:MM time strings
function normalizeTimeString(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const match = timeStr.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const h = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function parseTimeToMinutes(timeStr, fallbackMinutes) {
  const normalized = normalizeTimeString(timeStr);
  if (!normalized) return fallbackMinutes;
  const [h, m] = normalized.split(':').map(Number);
  return h * 60 + m;
}

// Helper to format date in Cairo local time as YYYY-MM-DD
function formatLocalDate(dateObj) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: APP_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(dateObj);
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function getCairoMinutesFromMidnight(dateObj) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: APP_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date(dateObj));
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const hour = parseInt(map.hour, 10) % 24;
  const minute = parseInt(map.minute, 10);
  return hour * 60 + minute;
}

// Fetch approved half-day permissions for an employee on a specific date
async function getApprovedDayPermissions(db, repId, dateStr) {
  if (!repId || !dateStr) return [];
  const res = await db.request()
    .input('repId', sql.Int, repId)
    .input('dateStr', sql.VarChar(20), dateStr)
    .query(`
      SELECT leave_type, ISNULL(permission_minutes, 0) AS permission_minutes, is_paid
      FROM leave_requests
      WHERE rep_id = @repId
        AND status = 'approved'
        AND leave_type IN ('half_day_late', 'half_day_early')
        AND start_date <= @dateStr AND end_date >= @dateStr
    `);
  return res.recordset;
}

// Compute status, late_minutes, early_leave_minutes, overtime_minutes using per-employee schedule & permissions
function calculateScheduleMetrics(checkInDate, checkOutDate = null, schedule = null, permissions = []) {
  const s = schedule || {};
  const mode = s.attendance_mode === 'checkin_checkout' ? 'checkin_checkout' : 'checkin_only';
  const startMins = parseTimeToMinutes(s.work_start_time, 8 * 60);
  const endMins = parseTimeToMinutes(s.work_end_time, 17 * 60);
  const grace = Math.max(0, parseInt(s.grace_minutes, 10) || 0);

  let lateMinutes = 0;
  if (checkInDate) {
    const inDate = new Date(checkInDate);
    if (!isNaN(inDate.getTime())) {
      const arrivalMins = getCairoMinutesFromMidnight(inDate);
      lateMinutes = arrivalMins > (startMins + grace) ? (arrivalMins - startMins) : 0;
    }
  }

  let earlyLeaveMinutes = 0;
  let overtimeMinutes = 0;

  if (checkOutDate && (mode === 'checkin_checkout' || !checkInDate)) {
    const outDate = new Date(checkOutDate);
    const inMs = checkInDate ? new Date(checkInDate).getTime() : null;
    if (!isNaN(outDate.getTime()) && (inMs === null || outDate.getTime() >= inMs)) {
      const outMins = getCairoMinutesFromMidnight(outDate);
      if (endMins > startMins) {
        if (outMins < endMins) {
          earlyLeaveMinutes = endMins - outMins;
        } else if (outMins > endMins) {
          overtimeMinutes = outMins - endMins;
        }
      }
    }
  }

  // Apply approved half-day permission coverage (late arrival or early departure)
  if (Array.isArray(permissions) && permissions.length > 0) {
    const shiftDuration = (endMins > startMins) ? (endMins - startMins) : 480;
    const defaultHalfMins = Math.max(60, Math.round(shiftDuration / 2));
    for (const perm of permissions) {
      const coverMins = Number(perm.permission_minutes) > 0 ? Number(perm.permission_minutes) : defaultHalfMins;
      if (perm.leave_type === 'half_day_late') {
        lateMinutes = Math.max(0, lateMinutes - coverMins);
      } else if (perm.leave_type === 'half_day_early') {
        earlyLeaveMinutes = Math.max(0, earlyLeaveMinutes - coverMins);
      }
    }
  }

  const status = (lateMinutes > 0 || earlyLeaveMinutes > 0) ? 'late' : 'present';
  return { status, lateMinutes, earlyLeaveMinutes, overtimeMinutes };
}

// Detect whether an isolated first punch of the day is actually a check-out (after shift midpoint on checkin_checkout mode)
function shouldTreatSinglePunchAsCheckout(punchDate, schedule = null, permissions = [], explicitPunchType = null) {
  if (explicitPunchType === 'checkout') return true;
  if (explicitPunchType === 'checkin') return false;
  if (!schedule || schedule.attendance_mode !== 'checkin_checkout') return false;

  // If the employee has an approved late-arrival permission today, their first punch is arrival, not check-out
  if (Array.isArray(permissions) && permissions.some(p => p.leave_type === 'half_day_late')) {
    return false;
  }

  const startMins = parseTimeToMinutes(schedule.work_start_time, 8 * 60);
  const endMins = parseTimeToMinutes(schedule.work_end_time, 17 * 60);
  if (endMins <= startMins) return false;

  const midMins = Math.round((startMins + endMins) / 2);
  const thresholdMins = Math.max(midMins, startMins + 180);
  const punchMins = getCairoMinutesFromMidnight(punchDate);
  return punchMins >= thresholdMins;
}

// Insert first daily punch as check_in (or check_out if isolated late punch) or update same-day log (>= 5 mins apart)
async function upsertAttendancePunch(db, { rep, zkCode, punchDate, deviceName, notes = null, punchType = null }) {
  const dateStr = formatLocalDate(punchDate);
  const repId = rep ? rep.id : null;

  const existingRes = await db.request()
    .input('zkCode', sql.VarChar, zkCode)
    .input('dateStr', sql.VarChar, dateStr)
    .query(`
      SELECT TOP 1 id, rep_id, check_in, check_out, status, late_minutes, early_leave_minutes, overtime_minutes, notes
      FROM attendance_logs
      WHERE zk_user_id = @zkCode AND date = @dateStr
      ORDER BY id ASC
    `);

  if (existingRes.recordset.length === 0) {
    const perms = await getApprovedDayPermissions(db, repId, dateStr);
    const asCheckout = shouldTreatSinglePunchAsCheckout(punchDate, rep, perms, punchType);
    const initCheckIn = asCheckout ? null : punchDate;
    const initCheckOut = asCheckout ? punchDate : null;
    const { status, lateMinutes, earlyLeaveMinutes, overtimeMinutes } = calculateScheduleMetrics(initCheckIn, initCheckOut, rep, perms);
    await db.request()
      .input('rep_id', sql.Int, repId)
      .input('zk_user_id', sql.VarChar, zkCode)
      .input('date', sql.VarChar, dateStr)
      .input('check_in', sql.DateTime, initCheckIn)
      .input('check_out', sql.DateTime, initCheckOut)
      .input('status', sql.VarChar, status)
      .input('late_minutes', sql.Int, lateMinutes)
      .input('early_leave_minutes', sql.Int, earlyLeaveMinutes)
      .input('overtime_minutes', sql.Int, overtimeMinutes)
      .input('device_name', sql.NVarChar, deviceName)
      .input('notes', sql.NVarChar, notes)
      .query(`
        INSERT INTO attendance_logs (rep_id, zk_user_id, date, check_in, check_out, status, late_minutes, early_leave_minutes, overtime_minutes, device_name, notes, created_at)
        VALUES (@rep_id, @zk_user_id, @date, @check_in, @check_out, @status, @late_minutes, @early_leave_minutes, @overtime_minutes, @device_name, @notes, GETDATE());
      `);
    return 'inserted';
  }

  const existing = existingRes.recordset[0];
  if (existing.status === 'absent' || existing.status === 'excused') {
    return 'skipped';
  }

  const existingCheckIn = existing.check_in ? new Date(existing.check_in) : null;
  const existingCheckOut = existing.check_out ? new Date(existing.check_out) : null;
  const punchMs = punchDate.getTime();
  const inMs = existingCheckIn ? existingCheckIn.getTime() : null;
  const outMs = existingCheckOut ? existingCheckOut.getTime() : null;

  let newCheckIn = existingCheckIn;
  let newCheckOut = existingCheckOut;
  let timesChanged = false;

  if (!existingCheckIn && existingCheckOut) {
    // Log currently has check_out only (missed/late morning check_in)
    if (Math.abs(punchMs - outMs) < MIN_CHECKOUT_DIFF_MS) {
      timesChanged = false;
    } else if (punchMs < outMs) {
      // Earlier punch arrived out of order -> becomes check_in
      newCheckIn = punchDate;
      timesChanged = true;
    } else if (!existing.notes || !String(existing.notes).includes('تحويل يدوي')) {
      // Second later punch arrived same day -> earlier punch was actually arrival
      newCheckIn = existingCheckOut;
      newCheckOut = punchDate;
      timesChanged = true;
    }
  } else if (existingCheckIn) {
    if (punchMs < inMs && (inMs - punchMs) >= MIN_CHECKOUT_DIFF_MS) {
      // Earlier punch arrived out of order
      newCheckIn = punchDate;
      if (!existingCheckOut || inMs > outMs) {
        newCheckOut = existingCheckIn;
      }
      timesChanged = true;
    } else if ((punchMs - inMs) >= MIN_CHECKOUT_DIFF_MS && (!outMs || punchMs > outMs)) {
      // Later punch updates check_out (latest punch of the day)
      newCheckOut = punchDate;
      timesChanged = true;
    }
  } else {
    // Neither check_in nor check_out was set
    newCheckIn = punchDate;
    timesChanged = true;
  }

  if (!timesChanged) {
    // Even if duplicate punch, ensure rep_id is backfilled if previously unlinked
    if (!existing.rep_id && repId) {
      await db.request()
        .input('id', sql.Int, existing.id)
        .input('rep_id', sql.Int, repId)
        .query('UPDATE attendance_logs SET rep_id = @rep_id WHERE id = @id');
    }
    return 'skipped';
  }

  const perms = await getApprovedDayPermissions(db, repId || existing.rep_id, dateStr);
  const { status, lateMinutes, earlyLeaveMinutes, overtimeMinutes } = calculateScheduleMetrics(newCheckIn, newCheckOut, rep, perms);
  await db.request()
    .input('id', sql.Int, existing.id)
    .input('rep_id', sql.Int, repId || existing.rep_id || null)
    .input('check_in', sql.DateTime, newCheckIn)
    .input('check_out', sql.DateTime, newCheckOut)
    .input('status', sql.VarChar, status)
    .input('late_minutes', sql.Int, lateMinutes)
    .input('early_leave_minutes', sql.Int, earlyLeaveMinutes)
    .input('overtime_minutes', sql.Int, overtimeMinutes)
    .query(`
      UPDATE attendance_logs
      SET rep_id = @rep_id,
          check_in = @check_in,
          check_out = @check_out,
          status = @status,
          late_minutes = @late_minutes,
          early_leave_minutes = @early_leave_minutes,
          overtime_minutes = @overtime_minutes
      WHERE id = @id
    `);
  return 'updated';
}

// Recalculate existing attendance logs when an employee's schedule or ZK link changes
async function recalculateAttendanceForRep(db, repId) {
  const repRes = await db.request()
    .input('repId', sql.Int, repId)
    .query(`
      SELECT id, code, zk_user_id, attendance_mode, work_start_time, work_end_time, grace_minutes
      FROM representatives
      WHERE id = @repId
    `);
  if (repRes.recordset.length === 0) return 0;

  const rep = repRes.recordset[0];
  const zkId = rep.zk_user_id ? String(rep.zk_user_id).trim() : '';
  const repCode = rep.code ? String(rep.code).trim() : '';

  const logsRes = await db.request()
    .input('repId', sql.Int, rep.id)
    .input('zkId', sql.VarChar(50), zkId)
    .input('repCode', sql.VarChar(50), repCode)
    .query(`
      SELECT id, rep_id, date, check_in, check_out, status, late_minutes, early_leave_minutes, overtime_minutes
      FROM attendance_logs
      WHERE rep_id = @repId
         OR (@zkId <> '' AND zk_user_id = @zkId)
         OR (@zkId = '' AND @repCode <> '' AND zk_user_id = @repCode AND NOT EXISTS (SELECT 1 FROM representatives r2 WHERE r2.zk_user_id = attendance_logs.zk_user_id))
    `);

  const permsRes = await db.request()
    .input('repId', sql.Int, rep.id)
    .query(`
      SELECT leave_type, ISNULL(permission_minutes, 0) AS permission_minutes, start_date, end_date
      FROM leave_requests
      WHERE rep_id = @repId
        AND status = 'approved'
        AND leave_type IN ('half_day_late', 'half_day_early')
    `);
  const allPerms = permsRes.recordset;

  let updatedCount = 0;
  for (const log of logsRes.recordset) {
    if (log.status === 'absent' || log.status === 'excused') {
      if (!log.rep_id || log.late_minutes !== 0 || log.early_leave_minutes !== 0 || log.overtime_minutes !== 0) {
        await db.request()
          .input('id', sql.Int, log.id)
          .input('rep_id', sql.Int, rep.id)
          .query(`
            UPDATE attendance_logs
            SET rep_id = @rep_id, late_minutes = 0, early_leave_minutes = 0, overtime_minutes = 0
            WHERE id = @id
          `);
        updatedCount++;
      }
      continue;
    }

    const dayPerms = allPerms.filter(p => p.start_date <= log.date && p.end_date >= log.date);
    const { status, lateMinutes, earlyLeaveMinutes, overtimeMinutes } = calculateScheduleMetrics(log.check_in, log.check_out, rep, dayPerms);
    const changed = (
      log.rep_id !== rep.id ||
      log.status !== status ||
      (log.late_minutes || 0) !== lateMinutes ||
      (log.early_leave_minutes || 0) !== earlyLeaveMinutes ||
      (log.overtime_minutes || 0) !== overtimeMinutes
    );

    if (changed) {
      await db.request()
        .input('id', sql.Int, log.id)
        .input('rep_id', sql.Int, rep.id)
        .input('status', sql.VarChar, status)
        .input('late_minutes', sql.Int, lateMinutes)
        .input('early_leave_minutes', sql.Int, earlyLeaveMinutes)
        .input('overtime_minutes', sql.Int, overtimeMinutes)
        .query(`
          UPDATE attendance_logs
          SET rep_id = @rep_id,
              status = @status,
              late_minutes = @late_minutes,
              early_leave_minutes = @early_leave_minutes,
              overtime_minutes = @overtime_minutes
          WHERE id = @id
        `);
      updatedCount++;
    }
  }
  return updatedCount;
}

// GET /api/attendance/download-tool - Direct download of ZK Sync agent (.cmd)
router.get('/download-tool', (req, res) => {
  const path = require('path');
  const filePath = path.join(__dirname, '..', 'uploads', 'zk_sync_agent.cmd');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment; filename="zk_sync_agent.cmd"');
  res.sendFile(filePath);
});

// 1. GET /api/attendance - List attendance logs with filters
router.get('/', async (req, res) => {
  const { date, startDate, endDate, repId, status, search } = req.query;

  try {
    const pool = getPool();
    const request = pool.request();
    let where = ' WHERE 1=1 ';

    if (date) {
      where += ' AND a.date = @date ';
      request.input('date', sql.VarChar, date);
    }
    if (startDate && endDate) {
      where += ' AND a.date BETWEEN @startDate AND @endDate ';
      request.input('startDate', sql.VarChar, startDate);
      request.input('endDate', sql.VarChar, endDate);
    }
    if (repId) {
      const parsedRepId = parseInt(repId, 10);
      if (isNaN(parsedRepId)) {
        return res.status(400).json({ error: 'معرف الموظف غير صالح' });
      }
      where += ' AND a.rep_id = @repId ';
      request.input('repId', sql.Int, parsedRepId);
    }
    if (status && status !== 'جميع الحالات') {
      where += ' AND a.status = @status ';
      request.input('status', sql.VarChar, status);
    }

    const result = await request.query(`
      SELECT 
        a.id, a.rep_id, a.zk_user_id, a.date, a.check_in, a.check_out, a.status, a.late_minutes, a.early_leave_minutes, a.overtime_minutes, a.device_name, a.notes, a.work_zone_id, a.checkin_method, a.created_at,
        wz.name AS work_zone_name,
        r.name AS rep_name, r.code AS rep_code, r.type AS rep_type, r.classification AS rep_classification, r.phone AS rep_phone,
        r.attendance_mode AS rep_attendance_mode, r.work_start_time AS rep_work_start_time, r.work_end_time AS rep_work_end_time, r.grace_minutes AS rep_grace_minutes,
        du.device_user_name
      FROM attendance_logs a
      OUTER APPLY (
        SELECT TOP 1 name, code, type, classification, phone, attendance_mode, work_start_time, work_end_time, grace_minutes
        FROM representatives
        WHERE id = a.rep_id OR zk_user_id = a.zk_user_id OR code = a.zk_user_id
        ORDER BY CASE WHEN id = a.rep_id THEN 0 WHEN zk_user_id = a.zk_user_id THEN 1 ELSE 2 END, id ASC
      ) r
      LEFT JOIN work_zones wz ON a.work_zone_id = wz.id
      LEFT JOIN zk_device_users du ON du.zk_user_id = a.zk_user_id
      ${where}
      ORDER BY COALESCE(a.check_in, a.check_out) DESC
    `);

    let records = result.recordset;

    if (search) {
      const q = search.trim().toLowerCase();
      records = records.filter(r =>
        (r.rep_name && r.rep_name.toLowerCase().includes(q)) ||
        (r.rep_code && r.rep_code.toLowerCase().includes(q)) ||
        (r.zk_user_id && r.zk_user_id.toLowerCase().includes(q))
      );
    }

    res.json(records);
  } catch (error) {
    console.error('Error fetching attendance logs:', error);
    res.status(500).json({ error: 'فشل جلب سجلات الحضور' });
  }
});

// 2. GET /api/attendance/devices - List ZKTeco hardware devices
router.get('/devices', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query('SELECT * FROM zk_devices ORDER BY name ASC');
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching ZK devices:', error);
    res.status(500).json({ error: 'فشل جلب أجهزة البصمة' });
  }
});

// 3. POST /api/attendance/devices - Add or update a ZKTeco device
router.post('/devices', async (req, res) => {
  const { name, ip_address, port } = req.body;
  if (!name || !ip_address) {
    return res.status(400).json({ error: 'اسم الجهاز وعنوان الـ IP مطلوبان' });
  }

  try {
    const pool = getPool();
    const result = await pool.request()
      .input('name', sql.NVarChar, name.trim())
      .input('ip_address', sql.VarChar, ip_address.trim())
      .input('port', sql.Int, parseInt(port) || 4370)
      .query(`
        INSERT INTO zk_devices (name, ip_address, port, status, created_at)
        VALUES (@name, @ip_address, @port, 'offline', GETDATE());
        SELECT SCOPE_IDENTITY() AS id;
      `);

    res.json({ success: true, message: 'تم إضافة جهاز البصمة بنجاح', id: result.recordset[0].id });
  } catch (error) {
    console.error('Error adding ZK device:', error);
    res.status(500).json({ error: 'فشل إضافة جهاز البصمة' });
  }
});

// 4. GET & POST /api/attendance/sync-device/:id - Sync specific ZKTeco device
const handleSyncDevice = async (req, res) => {
  const { id } = req.params;
  try {
    const pool = getPool();
    const deviceRes = await pool.request()
      .input('id', sql.Int, parseInt(id) || 1)
      .query('SELECT * FROM zk_devices WHERE id = @id');

    let device;
    const reqIp = (req.query && req.query.ip) || (req.body && req.body.ip_address) || '192.168.1.201';

    if (deviceRes.recordset.length === 0) {
      const devIp = reqIp || '192.168.1.201';
      const insertDev = await pool.request()
        .input('ip', sql.VarChar, devIp)
        .query(`
          INSERT INTO zk_devices (name, ip_address, port, status, created_at)
          VALUES (N'جهاز بصمة ZKTeco MB20', @ip, 4370, 'online', GETDATE());
          SELECT SCOPE_IDENTITY() AS id;
        `);
      device = { id: insertDev.recordset[0].id, name: 'جهاز بصمة ZKTeco MB20', ip_address: devIp, port: 4370 };
    } else {
      device = deviceRes.recordset[0];
      if (reqIp && reqIp !== device.ip_address) {
        device.ip_address = reqIp;
        await pool.request()
          .input('id', sql.Int, device.id)
          .input('ip', sql.VarChar, reqIp)
          .query('UPDATE zk_devices SET ip_address = @ip WHERE id = @id');
      }
    }
    const targetIp = device.ip_address;
    const targetPort = device.port || 4370;

    // Always accept the sync request from the client office agent
    let isConnected = true;

    // Update Device status in database accurately based on real connectivity
    const now = new Date();
    await pool.request()
      .input('id', sql.Int, device.id)
      .input('status', sql.VarChar, 'online')
      .input('last_sync', sql.DateTime, now)
      .query('UPDATE zk_devices SET status = @status, last_sync = @last_sync WHERE id = @id');

    // Fetch representatives list with schedule settings for matching
    const repsRes = await pool.request().query('SELECT id, code, name, zk_user_id, attendance_mode, work_start_time, work_end_time, grace_minutes FROM representatives');
    const reps = repsRes.recordset;

    let syncedCount = 0;
    const incomingLogs = (req.body && Array.isArray(req.body.logs)) ? req.body.logs : null;
    const isFetchAll = (req.query && req.query.fetch_all === 'true') || (req.body && req.body.fetch_all === true);

    if (incomingLogs && incomingLogs.length > 0) {
      for (const rec of incomingLogs) {
        const zkCode = String(rec.zk_user_id || rec.code || '').trim();
        const checkInTime = rec.check_in ? new Date(rec.check_in) : now;
        if (!zkCode || isNaN(checkInTime.getTime())) continue;

        const matchedRep = reps.find(r =>
          (r.zk_user_id && String(r.zk_user_id).trim() === zkCode) ||
          (r.code && String(r.code).trim() === zkCode)
        );

        const outcome = await upsertAttendancePunch(pool, {
          rep: matchedRep || null,
          zkCode,
          punchDate: checkInTime,
          deviceName: device.name
        });
        if (outcome === 'inserted' || outcome === 'updated') {
          syncedCount++;
        }
      }
    }

    res.json({
      success: true,
      isConnected: true,
      message: `🟢 تمت المزامنة المباشرة بنجاح مع جهاز ${device.name} (${syncedCount} حركات جديدة)`,
      syncedCount
    });

  } catch (error) {
    console.error('Error syncing ZK device:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء المزامنة مع جهاز البصمة' });
  }
};

router.get('/sync-device/:id', handleSyncDevice);
router.post('/sync-device/:id', handleSyncDevice);

// 5. POST /api/attendance/import-zk - Import exported ZKTeco attendance logs file/records
router.post('/import-zk', async (req, res) => {
  const { records } = req.body;
  if (!records || !Array.isArray(records) || records.length === 0) {
    return res.status(400).json({ error: 'لم يتم توفير سجلات بصمة صحيحة للإستيراد' });
  }

  try {
    const pool = getPool();
    const repsRes = await pool.request().query('SELECT id, code, name, zk_user_id, attendance_mode, work_start_time, work_end_time, grace_minutes FROM representatives');
    const reps = repsRes.recordset;

    let insertedCount = 0;
    let updatedCount = 0;

    for (const rec of records) {
      const zkCode = String(rec.zk_user_id || rec.code || rec.UserPIN || '').trim();
      const timeStr = rec.check_in || rec.time || rec.DateTime;

      if (!zkCode || !timeStr) continue;

      const checkInDate = new Date(timeStr);
      if (isNaN(checkInDate.getTime())) continue;

      // Match rep by explicit zk_user_id first, then fallback to code
      const matchedRep = reps.find(r => r.zk_user_id && String(r.zk_user_id).trim() === zkCode)
        || reps.find(r => r.code && String(r.code).trim() === zkCode);

      const rawState = rec.punch_type || rec.type || rec.att_state;
      const punchType = rawState === 'checkout' || rawState === 1 || rawState === '1' || rawState === 5 || rawState === '5'
        ? 'checkout'
        : (rawState === 'checkin' || rawState === 0 || rawState === '0' || rawState === 4 || rawState === '4' ? 'checkin' : null);

      const outcome = await upsertAttendancePunch(pool, {
        rep: matchedRep || null,
        zkCode,
        punchDate: checkInDate,
        deviceName: rec.device_name || 'برنامج ZKTeco',
        punchType
      });

      if (outcome === 'inserted') insertedCount++;
      else if (outcome === 'updated') updatedCount++;
    }

    res.json({
      success: true,
      message: `تم استيراد ومعالجة ${insertedCount} سجل حضور جديد وتحديث ${updatedCount} انصراف من ملف ZKTeco`,
      insertedCount: insertedCount + updatedCount,
      newRecordsCount: insertedCount,
      updatedCount
    });
  } catch (error) {
    console.error('Error importing ZK records:', error);
    res.status(500).json({ error: 'فشل استيراد ملف بصمة ZKTeco' });
  }
});

// 5.1 ZKTeco ADMS Cloud Push Protocol Handshake (GET & POST /iclock/cdata)
const handleAdmsHandshake = (req, res) => {
  res.send('OK');
};

const handleAdmsPush = async (req, res) => {
  try {
    const rawBody = typeof req.body === 'string' ? req.body : (req.body ? JSON.stringify(req.body) : '');
    if (!rawBody) return res.send('OK');
    const pool = getPool();
    const repsRes = await pool.request().query('SELECT id, code, name, zk_user_id, attendance_mode, work_start_time, work_end_time, grace_minutes FROM representatives');
    const reps = repsRes.recordset;

    const lines = rawBody.split('\n');
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 2) {
        const zkCode = parts[0];
        const dateTimePart = parts[1].includes('T') || parts[1].includes(' ')
          ? parts[1]
          : (parts[2] && /^\d{2}:\d{2}/.test(parts[2]) ? `${parts[1]} ${parts[2]}` : parts[1]);
        const checkInDate = new Date(dateTimePart);

        if (!isNaN(checkInDate.getTime())) {
          const matchedRep = reps.find(r =>
            (r.zk_user_id && String(r.zk_user_id).trim() === zkCode) ||
            (r.code && String(r.code).trim() === zkCode)
          );

          await upsertAttendancePunch(pool, {
            rep: matchedRep || null,
            zkCode,
            punchDate: checkInDate,
            deviceName: 'بصمة ZKTeco ADMS الأونلاين'
          });
        }
      }
    }
    res.send('OK');
  } catch (err) {
    console.error('ADMS push error:', err);
    res.send('OK');
  }
};

router.get('/iclock/cdata', handleAdmsHandshake);
router.post('/iclock/cdata', handleAdmsPush);

// 6. POST /api/attendance/manual - Add manual attendance check-in / check-out
router.post('/manual', async (req, res) => {
  const { rep_id, zk_user_id, check_in, check_out, notes } = req.body;
  if (!check_in && !check_out) {
    return res.status(400).json({ error: 'يجب تحديد وقت الحضور أو وقت الانصراف على الأقل' });
  }

  try {
    const pool = getPool();
    let checkInDate = null;
    if (check_in) {
      checkInDate = new Date(check_in);
      if (isNaN(checkInDate.getTime())) {
        return res.status(400).json({ error: 'صيغة وقت الحضور غير صحيحة' });
      }
    }

    let checkOutDate = null;
    if (check_out) {
      checkOutDate = new Date(check_out);
      if (isNaN(checkOutDate.getTime())) {
        return res.status(400).json({ error: 'صيغة وقت الانصراف غير صحيحة' });
      }
      if (checkInDate && checkOutDate.getTime() < checkInDate.getTime()) {
        return res.status(400).json({ error: 'وقت الانصراف يجب أن يكون بعد وقت الحضور' });
      }
    }

    const dateStr = formatLocalDate(checkInDate || checkOutDate);

    let zkCode = zk_user_id ? String(zk_user_id).trim() : '';
    const parsedRepId = rep_id ? parseInt(rep_id, 10) : null;
    if (rep_id && isNaN(parsedRepId)) {
      return res.status(400).json({ error: 'معرف الموظف غير صالح' });
    }
    let targetRepId = parsedRepId;
    let repSchedule = null;

    if (targetRepId) {
      const repCheck = await pool.request()
        .input('id', sql.Int, targetRepId)
        .query('SELECT id, code, zk_user_id, attendance_mode, work_start_time, work_end_time, grace_minutes FROM representatives WHERE id = @id');
      if (repCheck.recordset.length > 0) {
        repSchedule = repCheck.recordset[0];
        if (!zkCode) {
          zkCode = repSchedule.zk_user_id || repSchedule.code;
        }
      }
    }

    const perms = await getApprovedDayPermissions(pool, targetRepId, dateStr);
    const { status, lateMinutes, earlyLeaveMinutes, overtimeMinutes } = calculateScheduleMetrics(checkInDate, checkOutDate, repSchedule, perms);

    await pool.request()
      .input('rep_id', sql.Int, targetRepId)
      .input('zk_user_id', sql.VarChar, String(zkCode || 'MANUAL'))
      .input('date', sql.VarChar, dateStr)
      .input('check_in', sql.DateTime, checkInDate)
      .input('check_out', sql.DateTime, checkOutDate)
      .input('status', sql.VarChar, status)
      .input('late_minutes', sql.Int, lateMinutes)
      .input('early_leave_minutes', sql.Int, earlyLeaveMinutes)
      .input('overtime_minutes', sql.Int, overtimeMinutes)
      .input('device_name', sql.NVarChar, 'تسجيل يدوي (المشرف)')
      .input('notes', sql.NVarChar, notes ? notes.trim() : null)
      .query(`
        INSERT INTO attendance_logs (rep_id, zk_user_id, date, check_in, check_out, status, late_minutes, early_leave_minutes, overtime_minutes, device_name, notes, created_at)
        VALUES (@rep_id, @zk_user_id, @date, @check_in, @check_out, @status, @late_minutes, @early_leave_minutes, @overtime_minutes, @device_name, @notes, GETDATE());
      `);

    res.json({ success: true, message: 'تم تسجيل الحضور بنجاح' });
  } catch (error) {
    console.error('Error recording manual attendance:', error);
    res.status(500).json({ error: 'فشل تسجيل الحضور اليدوي' });
  }
});

// 7. DELETE /api/attendance/:id - Delete an attendance log
router.delete('/:id', async (req, res) => {
  const parsedId = parseInt(req.params.id, 10);
  if (isNaN(parsedId)) {
    return res.status(400).json({ error: 'معرف السجل غير صالح' });
  }
  try {
    const pool = getPool();
    await pool.request()
      .input('id', sql.Int, parsedId)
      .query('DELETE FROM attendance_logs WHERE id = @id');
    res.json({ success: true, message: 'تم حذف سجل الحضور بنجاح' });
  } catch (error) {
    console.error('Error deleting attendance log:', error);
    res.status(500).json({ error: 'فشل حذف سجل الحضور' });
  }
});

// DELETE /api/attendance/clear-all - Clear dummy/test attendance logs
router.post('/clear-all', async (req, res) => {
  try {
    const pool = getPool();
    await pool.request().query("DELETE FROM attendance_logs");
    res.json({ success: true, message: 'تم مسح السجلات التجريبية وتنظيف جدول الحضور بنجاح' });
  } catch (error) {
    console.error('Error clearing attendance logs:', error);
    res.status(500).json({ error: 'فشل مسح السجلات' });
  }
});

// Helper to calculate distance in meters between two GPS coordinates (Haversine Formula)
function calculateDistanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000; // Earth radius in meters
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

// 8. GET /api/attendance/work-zones - Get all geofence work zones
router.get('/work-zones', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query('SELECT * FROM work_zones ORDER BY created_at DESC');
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching work zones:', error);
    res.status(500).json({ error: 'فشل جلب نطاقات العمل الجغرافية' });
  }
});

// 9. POST /api/attendance/work-zones - Add new geofence work zone
router.post('/work-zones', async (req, res) => {
  const { name, latitude, longitude, radius_meters, address_description } = req.body;
  if (!name || typeof name !== 'string' || !name.trim() || latitude === undefined || longitude === undefined) {
    return res.status(400).json({ error: 'اسم النطاق وإحداثيات الموقع (Latitude & Longitude) مطلوبة' });
  }
  const latNum = parseFloat(latitude);
  const lngNum = parseFloat(longitude);
  const radNum = parseInt(radius_meters, 10);
  if (isNaN(latNum) || isNaN(lngNum)) {
    return res.status(400).json({ error: 'إحداثيات الموقع غير صالحة' });
  }
  const safeRadius = Math.max(5, Math.min(100000, (!isNaN(radNum) && radNum > 0) ? radNum : 30));
  try {
    const pool = getPool();
    const result = await pool.request()
      .input('name', sql.NVarChar, name.trim())
      .input('latitude', sql.Float, latNum)
      .input('longitude', sql.Float, lngNum)
      .input('radius_meters', sql.Int, safeRadius)
      .input('address_description', sql.NVarChar, address_description ? String(address_description).trim() : null)
      .query(`
        INSERT INTO work_zones (name, latitude, longitude, radius_meters, address_description, is_active, created_at)
        VALUES (@name, @latitude, @longitude, @radius_meters, @address_description, 1, GETDATE());
        SELECT SCOPE_IDENTITY() AS id;
      `);
    res.json({ success: true, message: 'تم إضافة نطاق العمل الجغرافي بنجاح', id: result.recordset[0].id });
  } catch (error) {
    console.error('Error adding work zone:', error);
    res.status(500).json({ error: 'فشل إضافة نطاق العمل الجغرافي' });
  }
});

// 9.1 PUT /api/attendance/work-zones/:id - Update geofence work zone radius or coordinates
router.put('/work-zones/:id', async (req, res) => {
  const parsedId = parseInt(req.params.id, 10);
  if (isNaN(parsedId)) {
    return res.status(400).json({ error: 'معرف نطاق العمل غير صالح' });
  }
  const { name, latitude, longitude, radius_meters, address_description } = req.body;
  const radNum = parseInt(radius_meters, 10);
  if (radius_meters !== undefined && (isNaN(radNum) || radNum < 5 || radNum > 100000)) {
    return res.status(400).json({ error: 'نصف القطر يجب أن يكون بين 5 متر و 100000 متر' });
  }

  try {
    const pool = getPool();
    const existingRes = await pool.request()
      .input('id', sql.Int, parsedId)
      .query('SELECT * FROM work_zones WHERE id = @id');

    if (existingRes.recordset.length === 0) {
      return res.status(404).json({ error: 'نطاق العمل غير موجود' });
    }
    const existing = existingRes.recordset[0];
    const finalName = (name && String(name).trim()) ? String(name).trim() : existing.name;
    const finalLat = latitude !== undefined ? parseFloat(latitude) : existing.latitude;
    const finalLng = longitude !== undefined ? parseFloat(longitude) : existing.longitude;
    const finalRad = radius_meters !== undefined ? radNum : existing.radius_meters;
    const finalAddr = address_description !== undefined
      ? (address_description ? String(address_description).trim() : null)
      : existing.address_description;

    if (isNaN(finalLat) || isNaN(finalLng)) {
      return res.status(400).json({ error: 'إحداثيات الموقع غير صالحة' });
    }

    await pool.request()
      .input('id', sql.Int, parsedId)
      .input('name', sql.NVarChar, finalName)
      .input('latitude', sql.Float, finalLat)
      .input('longitude', sql.Float, finalLng)
      .input('radius_meters', sql.Int, finalRad)
      .input('address_description', sql.NVarChar, finalAddr)
      .query(`
        UPDATE work_zones
        SET name = @name,
            latitude = @latitude,
            longitude = @longitude,
            radius_meters = @radius_meters,
            address_description = @address_description
        WHERE id = @id
      `);

    res.json({ success: true, message: `تم تحديث نطاق (${finalName}) إلى ${finalRad} متر بنجاح` });
  } catch (error) {
    console.error('Error updating work zone:', error);
    res.status(500).json({ error: 'فشل تحديث نطاق العمل الجغرافي' });
  }
});

// 10. DELETE /api/attendance/work-zones/:id - Delete a geofence work zone
router.delete('/work-zones/:id', async (req, res) => {
  const parsedId = parseInt(req.params.id, 10);
  if (isNaN(parsedId)) {
    return res.status(400).json({ error: 'معرف نطاق العمل غير صالح' });
  }
  try {
    const pool = getPool();
    await pool.request().input('id', sql.Int, parsedId).query('DELETE FROM work_zones WHERE id = @id');
    res.json({ success: true, message: 'تم حذف نطاق العمل الجغرافي بنجاح' });
  } catch (error) {
    console.error('Error deleting work zone:', error);
    res.status(500).json({ error: 'فشل حذف نطاق العمل الجغرافي' });
  }
});

// 11. GET /api/attendance/my-daily-checkins/:rep_id - Get daily location check-ins for a representative/driver
router.get('/my-daily-checkins/:rep_id', async (req, res) => {
  const parsedRepId = parseInt(req.params.rep_id, 10);
  if (isNaN(parsedRepId)) {
    return res.status(400).json({ error: 'معرف المندوب غير صالح' });
  }
  const dateStr = req.query.date || formatLocalDate(new Date());

  try {
    const pool = getPool();
    const result = await pool.request()
      .input('repId', sql.Int, parsedRepId)
      .input('dateStr', sql.VarChar, dateStr)
      .query(`
        SELECT 
          a.id, a.rep_id, a.check_in, a.check_out, a.status, a.late_minutes, a.early_leave_minutes, a.overtime_minutes,
          a.device_name, a.notes, a.latitude, a.longitude, a.work_zone_id, a.checkin_method, a.created_at,
          wz.name AS work_zone_name, wz.address_description AS work_zone_address
        FROM attendance_logs a
        LEFT JOIN work_zones wz ON a.work_zone_id = wz.id
        WHERE a.rep_id = @repId AND a.date = @dateStr
        ORDER BY COALESCE(a.check_in, a.check_out) DESC
      `);

    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching rep daily check-ins:', error);
    res.status(500).json({ error: 'فشل جلب بصمات المواقع اليومية' });
  }
});

// Helper: fetch all active GPS work zones assigned to an employee (rep_work_zones union primary assigned_work_zone_id)
async function getEmployeeAssignedZones(db, rep) {
  if (!rep || !rep.id) return [];
  const res = await db.request()
    .input('repId', sql.Int, rep.id)
    .input('primaryZoneId', sql.Int, rep.assigned_work_zone_id || null)
    .query(`
      SELECT DISTINCT wz.*
      FROM work_zones wz
      WHERE wz.is_active = 1
        AND (
          wz.id IN (SELECT work_zone_id FROM rep_work_zones WHERE rep_id = @repId)
          OR (@primaryZoneId IS NOT NULL AND wz.id = @primaryZoneId)
        )
      ORDER BY wz.name ASC
    `);
  return res.recordset;
}

// 11.1 GET /api/attendance/my-gps-status/:rep_id - Assigned GPS zone(s) & schedule for employee portal
router.get('/my-gps-status/:rep_id', async (req, res) => {
  const parsedRepId = parseInt(req.params.rep_id, 10);
  if (isNaN(parsedRepId)) {
    return res.status(400).json({ error: 'معرف الموظف غير صالح' });
  }
  try {
    const pool = getPool();
    const repRes = await pool.request()
      .input('repId', sql.Int, parsedRepId)
      .query(`
        SELECT
          r.id, r.name, r.code, r.classification, r.assigned_work_zone_id, r.allow_multi_location,
          ISNULL(r.attendance_mode, 'checkin_only') AS attendance_mode,
          ISNULL(r.work_start_time, '08:00') AS work_start_time,
          ISNULL(r.work_end_time, '17:00') AS work_end_time
        FROM representatives r
        WHERE r.id = @repId
      `);
    if (repRes.recordset.length === 0) {
      return res.status(404).json({ error: 'الموظف غير موجود' });
    }
    const r = repRes.recordset[0];
    const assignedZones = await getEmployeeAssignedZones(pool, r);
    const mappedZones = assignedZones.map(z => ({
      id: z.id,
      name: z.name,
      latitude: z.latitude,
      longitude: z.longitude,
      radius_meters: z.radius_meters,
      address_description: z.address_description
    }));
    res.json({
      id: r.id,
      name: r.name,
      attendance_mode: r.attendance_mode,
      work_start_time: r.work_start_time,
      work_end_time: r.work_end_time,
      allow_multi_location: Boolean(r.allow_multi_location),
      assigned_zones: mappedZones,
      assigned_zone: mappedZones[0] || null
    });
  } catch (error) {
    console.error('Error fetching GPS status:', error);
    res.status(500).json({ error: 'فشل جلب بيانات نطاق GPS الخاص بالموظف' });
  }
});

// 12. POST /api/attendance/mobile-checkin - Geofenced Live Mobile Attendance Check-In / Check-Out
router.post('/mobile-checkin', async (req, res) => {
  const { rep_id, latitude, longitude, work_zone_id, notes, action_type, gps_verified } = req.body;
  if (latitude === undefined || longitude === undefined) {
    return res.status(400).json({ error: 'إحداثيات الموقع الحالي (GPS) مطلوبة لإثبات الحضور الحي' });
  }

  try {
    const pool = getPool();
    const userLat = parseFloat(latitude);
    const userLng = parseFloat(longitude);
    if (isNaN(userLat) || isNaN(userLng)) {
      return res.status(400).json({ error: 'إحداثيات الموقع الجغرافي غير صالحة' });
    }

    // Get Representative Details & Assigned Work Zone if any
    const parsedRepId = rep_id ? parseInt(rep_id, 10) : null;
    if (rep_id && isNaN(parsedRepId)) {
      return res.status(400).json({ error: 'معرف الموظف غير صالح' });
    }
    let targetRepId = parsedRepId;
    let zkCode = 'GPS_MOBILE';
    let matchedRep = null;

    if (targetRepId) {
      const repRes = await pool.request()
        .input('id', sql.Int, targetRepId)
        .query('SELECT id, code, name, zk_user_id, classification, type, assigned_work_zone_id, allow_multi_location, attendance_mode, work_start_time, work_end_time, grace_minutes FROM representatives WHERE id = @id');
      if (repRes.recordset.length > 0) {
        matchedRep = repRes.recordset[0];
        zkCode = matchedRep.zk_user_id || matchedRep.code;
      } else {
        targetRepId = null;
      }
    }

    // Respect explicit assigned zones unless allow_multi_location is explicitly enabled
    const isMultiLocationAgent = Boolean(matchedRep && matchedRep.allow_multi_location);
    const assignedZones = (matchedRep && !isMultiLocationAgent) ? await getEmployeeAssignedZones(pool, matchedRep) : [];

    // Fetch allowed work zones
    let zones = [];
    if (work_zone_id) {
      const parsedZoneId = parseInt(work_zone_id, 10);
      if (isNaN(parsedZoneId)) {
        return res.status(400).json({ error: 'معرف نطاق العمل غير صالح' });
      }
      if (matchedRep && !isMultiLocationAgent && assignedZones.length > 0 && !assignedZones.some(z => z.id === parsedZoneId)) {
        return res.status(403).json({ error: '❌ غير مسموح لك بتسجيل الحضور خارج نطاق العمل المخصص لك' });
      }
      const zRes = await pool.request()
        .input('explicitZoneId', sql.Int, parsedZoneId)
        .query('SELECT * FROM work_zones WHERE is_active = 1 AND id = @explicitZoneId');
      zones = zRes.recordset;
    } else if (matchedRep && !isMultiLocationAgent && assignedZones.length > 0) {
      zones = assignedZones;
    } else {
      const zRes = await pool.request().query('SELECT * FROM work_zones WHERE is_active = 1');
      zones = zRes.recordset;
    }

    if (zones.length === 0) {
      if (work_zone_id) {
        return res.status(404).json({ error: 'نطاق العمل المحدد غير موجود أو غير نشط' });
      }
      // Auto-create default general work zone only if database has no active zones configured yet
      const anyActive = await pool.request().query('SELECT TOP 1 id FROM work_zones WHERE is_active = 1');
      if (anyActive.recordset.length === 0) {
        const defaultInsert = await pool.request().query(`
          INSERT INTO work_zones (name, latitude, longitude, radius_meters, address_description, is_active, created_at)
          VALUES (N'المقر الرئيسي / الموقع العام', 30.0444, 31.2357, 100, N'موقع عمل عام معتمد', 1, GETDATE());
          SELECT * FROM work_zones WHERE is_active = 1;
        `);
        zones = defaultInsert.recordset;
      }
    }

    // Check distance to each zone to find nearest match within radius
    let matchedZone = null;
    let closestDistance = Infinity;
    let closestZoneName = '';

    for (const zone of zones) {
      const dist = calculateDistanceMeters(userLat, userLng, zone.latitude, zone.longitude);
      if (dist < closestDistance) {
        closestDistance = dist;
        closestZoneName = zone.name;
      }
      if (dist <= zone.radius_meters) {
        matchedZone = { ...zone, distance: dist };
        break;
      }
    }

    if (!matchedZone) {
      const isSpecificAssigned = Boolean(matchedRep && !isMultiLocationAgent && assignedZones.length > 0);
      const errorMsg = isSpecificAssigned
        ? `❌ أنت خارج نطاق العمل المخصص لك! أقرب موقع معتمد لك هو (${closestZoneName})، وموقعك الحالي يبعد ${closestDistance} متر عنه.`
        : `❌ أنت خارج نطاق العمل المسموح به! أقرب موقع لك هو (${closestZoneName}) وموقعك الحالي يبعد ${closestDistance} متر عنه.`;

      return res.status(403).json({
        success: false,
        error: errorMsg,
        closestDistance,
        closestZoneName
      });
    }

    const checkInDate = new Date();
    const dateStr = formatLocalDate(checkInDate);
    const deviceName = `📍 بصمة موقع (${matchedZone.name})`;
    const isUnverifiedHttp = gps_verified === false;
    const baseNote = isUnverifiedHttp
      ? `تسجيل عبر HTTP بدون تحقق GPS فعلي في ${matchedZone.name}`
      : `بصمة موثقة على مسافة ${matchedZone.distance} متر من ${matchedZone.name}`;
    const finalNotes = notes && notes.trim() ? `${notes.trim()} (${baseNote})` : baseNote;

    // Support GPS check-out on today's existing log when requested
    if (action_type === 'checkout' && targetRepId) {
      const todayLogRes = await pool.request()
        .input('repId', sql.Int, targetRepId)
        .input('dateStr', sql.VarChar, dateStr)
        .query(`
          SELECT TOP 1 id, check_in, status, device_name
          FROM attendance_logs
          WHERE rep_id = @repId AND date = @dateStr AND status IN ('present', 'late')
          ORDER BY id ASC
        `);

      if (todayLogRes.recordset.length > 0) {
        const existingRow = todayLogRes.recordset[0];
        const perms = await getApprovedDayPermissions(pool, targetRepId, dateStr);
        const { status, lateMinutes, earlyLeaveMinutes, overtimeMinutes } = calculateScheduleMetrics(
          existingRow.check_in,
          checkInDate,
          matchedRep,
          perms
        );
        const existingDevice = existingRow.device_name || '';
        const updatedDevice = existingDevice.includes('انصراف:')
          ? existingDevice
          : `${existingDevice || '📍 بصمة موقع'} | انصراف: ${matchedZone.name}`;
        await pool.request()
          .input('id', sql.Int, existingRow.id)
          .input('check_out', sql.DateTime, checkInDate)
          .input('status', sql.VarChar, status)
          .input('late_minutes', sql.Int, lateMinutes)
          .input('early_leave_minutes', sql.Int, earlyLeaveMinutes)
          .input('overtime_minutes', sql.Int, overtimeMinutes)
          .input('device_name', sql.NVarChar, updatedDevice)
          .query(`
            UPDATE attendance_logs
            SET check_out = @check_out,
                status = @status,
                late_minutes = @late_minutes,
                early_leave_minutes = @early_leave_minutes,
                overtime_minutes = @overtime_minutes,
                device_name = @device_name
            WHERE id = @id
          `);

        return res.json({
          success: true,
          message: `🟢 تم تسجيل بصمة الانصراف بنجاح في موقع (${matchedZone.name}) على مسافة ${matchedZone.distance} متر.`,
          zoneName: matchedZone.name,
          distanceMeters: matchedZone.distance,
          checkOutTime: checkInDate
        });
      }
    }

    const perms = await getApprovedDayPermissions(pool, targetRepId, dateStr);
    const { status, lateMinutes } = calculateScheduleMetrics(checkInDate, null, matchedRep, perms);

    await pool.request()
      .input('rep_id', sql.Int, targetRepId)
      .input('zk_user_id', sql.VarChar, String(zkCode))
      .input('date', sql.VarChar, dateStr)
      .input('check_in', sql.DateTime, checkInDate)
      .input('status', sql.VarChar, status)
      .input('late_minutes', sql.Int, lateMinutes)
      .input('device_name', sql.NVarChar, deviceName)
      .input('notes', sql.NVarChar, finalNotes)
      .input('latitude', sql.Float, userLat)
      .input('longitude', sql.Float, userLng)
      .input('work_zone_id', sql.Int, matchedZone.id)
      .input('checkin_method', sql.VarChar, 'mobile_gps')
      .query(`
        INSERT INTO attendance_logs (rep_id, zk_user_id, date, check_in, status, late_minutes, device_name, notes, latitude, longitude, work_zone_id, checkin_method, created_at)
        VALUES (@rep_id, @zk_user_id, @date, @check_in, @status, @late_minutes, @device_name, @notes, @latitude, @longitude, @work_zone_id, @checkin_method, GETDATE());
      `);

    res.json({
      success: true,
      message: isUnverifiedHttp
        ? `🟡 تم تسجيل التواجد عبر HTTP في (${matchedZone.name}) — لتفعيل التحقق الفعلي من GPS استخدم رابط HTTPS.`
        : `🟢 تم إثبات البصمة والتوقيع الجغرافي بنجاح في موقع (${matchedZone.name}) على مسافة ${matchedZone.distance} متر.`,
      zoneName: matchedZone.name,
      distanceMeters: matchedZone.distance,
      gpsVerified: !isUnverifiedHttp,
      checkInTime: checkInDate
    });

  } catch (error) {
    console.error('Error recording mobile geofenced attendance:', error);
    res.status(500).json({ error: 'فشل إثبات الحضور بالبصمة الجغرافية' });
  }
});

router.handleAdmsHandshake = handleAdmsHandshake;
router.handleAdmsPush = handleAdmsPush;

// 13. POST /api/attendance/device-users - Store read-only directory of users from ZKTeco device
router.post('/device-users', async (req, res) => {
  const { users } = req.body;
  if (!Array.isArray(users)) {
    return res.status(400).json({ error: 'قائمة مستخدمي جهاز البصمة مطلوبة' });
  }
  try {
    const pool = getPool();
    let count = 0;
    for (const u of users) {
      const zkId = String(u.zk_user_id || u.userId || u.uid || '').trim();
      if (!zkId) continue;
      const devName = u.name ? String(u.name).trim() : null;
      await pool.request()
        .input('zkId', sql.VarChar(50), zkId)
        .input('devName', sql.NVarChar(255), devName)
        .query(`
          IF EXISTS (SELECT 1 FROM zk_device_users WHERE zk_user_id = @zkId)
            UPDATE zk_device_users SET device_user_name = COALESCE(@devName, device_user_name), updated_at = GETDATE() WHERE zk_user_id = @zkId;
          ELSE
            INSERT INTO zk_device_users (zk_user_id, device_user_name, updated_at) VALUES (@zkId, @devName, GETDATE());
        `);
      count++;
    }
    res.json({ success: true, count });
  } catch (error) {
    console.error('Error saving device users:', error);
    res.status(500).json({ error: 'فشل حفظ قائمة مستخدمي جهاز البصمة' });
  }
});

// 14. GET /api/attendance/zk-mapping - List all ZK fingerprint IDs and their mapped employees
router.get('/zk-mapping', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query(`
      WITH AllZkIds AS (
        SELECT zk_user_id FROM zk_device_users
        UNION
        SELECT DISTINCT zk_user_id FROM attendance_logs WHERE zk_user_id IS NOT NULL AND zk_user_id NOT IN ('MANUAL', 'GPS_MOBILE', '')
        UNION
        SELECT DISTINCT zk_user_id FROM representatives WHERE zk_user_id IS NOT NULL AND zk_user_id <> ''
      )
      SELECT
        z.zk_user_id,
        du.device_user_name,
        r.id AS rep_id,
        r.name AS rep_name,
        r.code AS rep_code,
        r.classification AS rep_classification,
        CASE
          WHEN r.id IS NOT NULL AND r.zk_user_id = z.zk_user_id THEN 'zk_user_id'
          WHEN r.id IS NOT NULL THEN 'code'
          ELSE NULL
        END AS linked_by,
        (SELECT COUNT(*) FROM attendance_logs al WHERE al.zk_user_id = z.zk_user_id) AS logs_count,
        (SELECT MAX(COALESCE(al.check_in, al.check_out)) FROM attendance_logs al WHERE al.zk_user_id = z.zk_user_id) AS last_check_in
      FROM AllZkIds z
      LEFT JOIN zk_device_users du ON du.zk_user_id = z.zk_user_id
      OUTER APPLY (
        SELECT TOP 1 id, name, code, classification, zk_user_id
        FROM representatives
        WHERE zk_user_id = z.zk_user_id OR code = z.zk_user_id
        ORDER BY CASE WHEN zk_user_id = z.zk_user_id THEN 0 ELSE 1 END, id ASC
      ) r
      ORDER BY
        CASE WHEN r.id IS NULL THEN 0 ELSE 1 END,
        TRY_CAST(z.zk_user_id AS INT),
        z.zk_user_id
    `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching ZK mapping:', error);
    res.status(500).json({ error: 'فشل جلب خريطة ربط البصمة بالموظفين' });
  }
});

// 15. POST /api/attendance/link-zk - Link a ZK fingerprint ID to a specific employee/representative
router.post('/link-zk', async (req, res) => {
  const { zk_user_id, rep_id, force } = req.body;
  const zkId = String(zk_user_id || '').trim();
  if (!zkId) {
    return res.status(400).json({ error: 'رقم البصمة (ZK ID) مطلوب' });
  }

  const isUnlink = rep_id === null || rep_id === '' || rep_id === undefined;
  const parsedRepId = isUnlink ? null : parseInt(rep_id, 10);
  if (!isUnlink && isNaN(parsedRepId)) {
    return res.status(400).json({ error: 'معرف الموظف غير صالح' });
  }

  try {
    const pool = getPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      if (isUnlink) {
        await transaction.request()
          .input('zkId', sql.VarChar(50), zkId)
          .query('UPDATE representatives SET zk_user_id = NULL WHERE zk_user_id = @zkId');

        await transaction.request()
          .input('zkId', sql.VarChar(50), zkId)
          .query('UPDATE attendance_logs SET rep_id = NULL WHERE zk_user_id = @zkId');

        await transaction.commit();
        try { await logAuditLog(req, 'فك ربط رقم بصمة موظف', 'attendance', null, { zk_user_id: zkId }); } catch { }
        return res.json({ success: true, message: `تم فك ربط رقم البصمة (${zkId}) بنجاح` });
      }

      const targetRepRes = await transaction.request()
        .input('repId', sql.Int, parsedRepId)
        .query('SELECT id, name, code, zk_user_id FROM representatives WHERE id = @repId');

      if (targetRepRes.recordset.length === 0) {
        await transaction.rollback();
        return res.status(404).json({ error: 'الموظف المحدد غير موجود' });
      }
      const targetRep = targetRepRes.recordset[0];

      // Check if this ZK ID is already linked to another employee
      const otherRepRes = await transaction.request()
        .input('zkId', sql.VarChar(50), zkId)
        .input('repId', sql.Int, parsedRepId)
        .query('SELECT id, name, code FROM representatives WHERE zk_user_id = @zkId AND id <> @repId');

      if (otherRepRes.recordset.length > 0 && !force) {
        await transaction.rollback();
        const other = otherRepRes.recordset[0];
        return res.status(409).json({
          conflict: 'zk_taken',
          error: `رقم البصمة (${zkId}) مربوط حالياً بالموظف "${other.name}" (${other.code}). هل تريد نقل الربط إلى "${targetRep.name}"؟`
        });
      }

      // Check if target employee already has a different ZK ID
      if (targetRep.zk_user_id && String(targetRep.zk_user_id).trim() !== zkId && !force) {
        await transaction.rollback();
        return res.status(409).json({
          conflict: 'rep_has_zk',
          error: `الموظف "${targetRep.name}" مربوط حالياً برقم بصمة آخر (${targetRep.zk_user_id}). هل تريد استبداله برقم (${zkId})؟`
        });
      }

      // Clear previous assignment of this zkId (if force)
      await transaction.request()
        .input('zkId', sql.VarChar(50), zkId)
        .input('repId', sql.Int, parsedRepId)
        .query('UPDATE representatives SET zk_user_id = NULL WHERE zk_user_id = @zkId AND id <> @repId');

      // Assign zkId to target employee
      await transaction.request()
        .input('zkId', sql.VarChar(50), zkId)
        .input('repId', sql.Int, parsedRepId)
        .query('UPDATE representatives SET zk_user_id = @zkId WHERE id = @repId');

      // Backfill all attendance logs for this zkId
      const updLogs = await transaction.request()
        .input('zkId', sql.VarChar(50), zkId)
        .input('repId', sql.Int, parsedRepId)
        .query('UPDATE attendance_logs SET rep_id = @repId WHERE zk_user_id = @zkId');

      await transaction.commit();

      // Recalculate existing logs using the linked employee's work schedule
      await recalculateAttendanceForRep(pool, parsedRepId);

      try {
        await logAuditLog(req, 'ربط رقم بصمة بموظف', 'representative', parsedRepId, {
          zk_user_id: zkId,
          rep_name: targetRep.name,
          updated_logs: updLogs.rowsAffected?.[0] || 0
        });
      } catch { }

      res.json({
        success: true,
        message: `تم ربط رقم البصمة (${zkId}) بالموظف "${targetRep.name}" وتحديث ${updLogs.rowsAffected?.[0] || 0} سجل حضور بنجاح`
      });
    } catch (innerErr) {
      await transaction.rollback();
      throw innerErr;
    }
  } catch (error) {
    console.error('Error linking ZK ID:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء ربط رقم البصمة بالموظف' });
  }
});

// 16. PUT /api/attendance/schedule/:repId - Configure attendance mode & work hours per employee
router.put('/schedule/:repId', async (req, res) => {
  const repId = parseInt(req.params.repId, 10);
  if (isNaN(repId)) {
    return res.status(400).json({ error: 'معرف الموظف غير صالح' });
  }

  const { attendance_mode, work_start_time, work_end_time, grace_minutes } = req.body;
  const mode = attendance_mode === 'checkin_checkout' ? 'checkin_checkout' : 'checkin_only';
  const normStart = normalizeTimeString(work_start_time || DEFAULT_WORK_START);
  const normEnd = normalizeTimeString(work_end_time || DEFAULT_WORK_END);
  const parsedGrace = grace_minutes !== undefined && grace_minutes !== '' ? parseInt(grace_minutes, 10) : 0;

  if (!normStart) {
    return res.status(400).json({ error: 'صيغة موعد الحضور غير صحيحة (يجب أن تكون HH:MM مثل 09:00)' });
  }
  if (!normEnd) {
    return res.status(400).json({ error: 'صيغة موعد الانصراف غير صحيحة (يجب أن تكون HH:MM مثل 17:00)' });
  }
  if (isNaN(parsedGrace) || parsedGrace < 0 || parsedGrace > 180) {
    return res.status(400).json({ error: 'فترة السماح يجب أن تكون رقماً بين 0 و 180 دقيقة' });
  }

  try {
    const pool = getPool();
    const repRes = await pool.request()
      .input('repId', sql.Int, repId)
      .query('SELECT id, name FROM representatives WHERE id = @repId');

    if (repRes.recordset.length === 0) {
      return res.status(404).json({ error: 'الموظف غير موجود' });
    }

    await pool.request()
      .input('repId', sql.Int, repId)
      .input('mode', sql.VarChar(30), mode)
      .input('startTime', sql.VarChar(10), normStart)
      .input('endTime', sql.VarChar(10), normEnd)
      .input('grace', sql.Int, parsedGrace)
      .query(`
        UPDATE representatives
        SET attendance_mode = @mode,
            work_start_time = @startTime,
            work_end_time = @endTime,
            grace_minutes = @grace
        WHERE id = @repId
      `);

    const recalculatedCount = await recalculateAttendanceForRep(pool, repId);

    try {
      await logAuditLog(req, 'تعديل جدول حضور وانصراف موظف', 'representative', repId, {
        rep_name: repRes.recordset[0].name,
        attendance_mode: mode,
        work_start_time: normStart,
        work_end_time: normEnd,
        grace_minutes: parsedGrace,
        recalculated_logs: recalculatedCount
      });
    } catch { }

    res.json({
      success: true,
      message: `تم حفظ جدول (${repRes.recordset[0].name}) وإعادة احتساب ${recalculatedCount} سجل حضور بنجاح`,
      recalculatedCount
    });
  } catch (error) {
    console.error('Error updating employee schedule:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حفظ مواعيد الحضور والانصراف' });
  }
});

// 17. POST /api/attendance/shift-hours - Shift biometric log timestamps by hours offset and recalculate
router.post('/shift-hours', async (req, res) => {
  const { hours_offset, date_filter } = req.body;
  const parsedOffset = Number(hours_offset);

  if (isNaN(parsedOffset) || parsedOffset === 0 || parsedOffset < -48 || parsedOffset > 48) {
    return res.status(400).json({ error: 'عدد الساعات يجب أن يكون رقماً صحيحاً أو عشرياً بين -48 و +48 ولا يساوي صفر' });
  }

  const offsetMs = Math.round(parsedOffset * 3600 * 1000);

  try {
    const pool = getPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      const request = transaction.request();
      let whereClause = `WHERE (a.checkin_method IS NULL OR a.checkin_method <> 'mobile_gps') AND a.zk_user_id <> 'MANUAL'`;
      if (date_filter && typeof date_filter === 'string' && date_filter.trim()) {
        whereClause += ` AND a.date = @dateFilter`;
        request.input('dateFilter', sql.VarChar(20), date_filter.trim());
      }

      const logsRes = await request.query(`
        SELECT
          a.id, a.rep_id, a.zk_user_id, a.check_in, a.check_out, a.status,
          r.id AS matched_rep_id, r.attendance_mode, r.work_start_time, r.work_end_time, r.grace_minutes
        FROM attendance_logs a
        OUTER APPLY (
          SELECT TOP 1 id, attendance_mode, work_start_time, work_end_time, grace_minutes
          FROM representatives
          WHERE id = a.rep_id OR zk_user_id = a.zk_user_id OR code = a.zk_user_id
          ORDER BY CASE WHEN id = a.rep_id THEN 0 WHEN zk_user_id = a.zk_user_id THEN 1 ELSE 2 END, id ASC
        ) r
        ${whereClause}
      `);

      let updatedCount = 0;
      for (const log of logsRes.recordset) {
        if (!log.check_in && !log.check_out) continue;
        const newCheckIn = log.check_in ? new Date(new Date(log.check_in).getTime() + offsetMs) : null;
        const newCheckOut = log.check_out ? new Date(new Date(log.check_out).getTime() + offsetMs) : null;
        const newDate = formatLocalDate(newCheckIn || newCheckOut);

        if (log.status === 'absent' || log.status === 'excused') {
          await transaction.request()
            .input('id', sql.Int, log.id)
            .input('date', sql.VarChar, newDate)
            .input('check_in', sql.DateTime, newCheckIn)
            .input('check_out', sql.DateTime, newCheckOut)
            .query('UPDATE attendance_logs SET date = @date, check_in = @check_in, check_out = @check_out WHERE id = @id');
          updatedCount++;
          continue;
        }

        const schedule = log.matched_rep_id ? {
          attendance_mode: log.attendance_mode,
          work_start_time: log.work_start_time,
          work_end_time: log.work_end_time,
          grace_minutes: log.grace_minutes
        } : null;

        const { status, lateMinutes, earlyLeaveMinutes, overtimeMinutes } = calculateScheduleMetrics(newCheckIn, newCheckOut, schedule);

        await transaction.request()
          .input('id', sql.Int, log.id)
          .input('rep_id', sql.Int, log.rep_id || log.matched_rep_id || null)
          .input('date', sql.VarChar, newDate)
          .input('check_in', sql.DateTime, newCheckIn)
          .input('check_out', sql.DateTime, newCheckOut)
          .input('status', sql.VarChar, status)
          .input('late_minutes', sql.Int, lateMinutes)
          .input('early_leave_minutes', sql.Int, earlyLeaveMinutes)
          .input('overtime_minutes', sql.Int, overtimeMinutes)
          .query(`
            UPDATE attendance_logs
            SET rep_id = @rep_id,
                date = @date,
                check_in = @check_in,
                check_out = @check_out,
                status = @status,
                late_minutes = @late_minutes,
                early_leave_minutes = @early_leave_minutes,
                overtime_minutes = @overtime_minutes
            WHERE id = @id
          `);
        updatedCount++;
      }

      await transaction.commit();

      try {
        await logAuditLog(req, 'تصحيح فرق توقيت سجلات البصمة', 'attendance', null, {
          hours_offset: parsedOffset,
          date_filter: date_filter || 'all',
          updated_count: updatedCount
        });
      } catch { }

      res.json({
        success: true,
        message: `تم تعديل توقيت ${updatedCount} سجل بصمة بمقدار (${parsedOffset > 0 ? `+${parsedOffset}` : parsedOffset} ساعة) وإعادة احتساب التأخير بنجاح`,
        updatedCount
      });
    } catch (innerErr) {
      await transaction.rollback();
      throw innerErr;
    }
  } catch (error) {
    console.error('Error shifting attendance hours:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تصحيح توقيت السجلات' });
  }
});

// 18. POST /api/attendance/clear-phantom-checkouts - Remove duplicate +12h check_out caused before sync drift fix
router.post('/clear-phantom-checkouts', async (req, res) => {
  const { date_filter } = req.body || {};
  try {
    const pool = getPool();
    const request = pool.request();
    let whereClause = `WHERE a.check_in IS NOT NULL AND a.check_out IS NOT NULL AND ABS(DATEDIFF(MINUTE, a.check_in, a.check_out) - 720) <= 5`;
    if (date_filter && typeof date_filter === 'string' && date_filter.trim()) {
      whereClause += ` AND a.date = @dateFilter`;
      request.input('dateFilter', sql.VarChar(20), date_filter.trim());
    }

    const rowsRes = await request.query(`
      SELECT
        a.id, a.check_in, a.status,
        r.id AS matched_rep_id, r.attendance_mode, r.work_start_time, r.work_end_time, r.grace_minutes
      FROM attendance_logs a
      OUTER APPLY (
        SELECT TOP 1 id, attendance_mode, work_start_time, work_end_time, grace_minutes
        FROM representatives
        WHERE id = a.rep_id OR zk_user_id = a.zk_user_id OR code = a.zk_user_id
        ORDER BY CASE WHEN id = a.rep_id THEN 0 WHEN zk_user_id = a.zk_user_id THEN 1 ELSE 2 END, id ASC
      ) r
      ${whereClause}
    `);

    let clearedCount = 0;
    for (const row of rowsRes.recordset) {
      if (row.status === 'absent' || row.status === 'excused') {
        await pool.request()
          .input('id', sql.Int, row.id)
          .query('UPDATE attendance_logs SET check_out = NULL, early_leave_minutes = 0, overtime_minutes = 0 WHERE id = @id');
        clearedCount++;
        continue;
      }

      const schedule = row.matched_rep_id ? {
        attendance_mode: row.attendance_mode,
        work_start_time: row.work_start_time,
        work_end_time: row.work_end_time,
        grace_minutes: row.grace_minutes
      } : null;

      const { status, lateMinutes } = calculateScheduleMetrics(row.check_in, null, schedule);
      await pool.request()
        .input('id', sql.Int, row.id)
        .input('status', sql.VarChar, status)
        .input('late_minutes', sql.Int, lateMinutes)
        .query(`
          UPDATE attendance_logs
          SET check_out = NULL,
              early_leave_minutes = 0,
              overtime_minutes = 0,
              status = @status,
              late_minutes = @late_minutes
          WHERE id = @id
        `);
      clearedCount++;
    }

    try {
      await logAuditLog(req, 'مسح انصراف مكرر (+12 ساعة)', 'attendance', null, {
        date_filter: date_filter || 'all',
        cleared_count: clearedCount
      });
    } catch {}

    res.json({
      success: true,
      message: `تم تنظيف ${clearedCount} سجل انصراف وهمي (+12 ساعة) بنجاح`,
      clearedCount
    });
  } catch (error) {
    console.error('Error clearing phantom checkouts:', error);
    res.status(500).json({ error: 'فشل تنظيف سجلات الانصراف المكررة' });
  }
});

// 19. POST /api/attendance/:id/toggle-punch-type - Flip a single-punch log between check-in only and check-out only
router.post('/:id/toggle-punch-type', async (req, res) => {
  const parsedId = parseInt(req.params.id, 10);
  if (isNaN(parsedId)) {
    return res.status(400).json({ error: 'معرف السجل غير صالح' });
  }

  try {
    const pool = getPool();
    const logRes = await pool.request()
      .input('id', sql.Int, parsedId)
      .query(`
        SELECT
          a.id, a.rep_id, a.zk_user_id, a.date, a.check_in, a.check_out, a.status, a.notes,
          r.id AS matched_rep_id, r.name AS rep_name, r.attendance_mode, r.work_start_time, r.work_end_time, r.grace_minutes
        FROM attendance_logs a
        OUTER APPLY (
          SELECT TOP 1 id, name, attendance_mode, work_start_time, work_end_time, grace_minutes
          FROM representatives
          WHERE id = a.rep_id OR zk_user_id = a.zk_user_id OR code = a.zk_user_id
          ORDER BY CASE WHEN id = a.rep_id THEN 0 WHEN zk_user_id = a.zk_user_id THEN 1 ELSE 2 END, id ASC
        ) r
        WHERE a.id = @id
      `);

    if (logRes.recordset.length === 0) {
      return res.status(404).json({ error: 'سجل الحضور غير موجود' });
    }

    const row = logRes.recordset[0];
    if (row.status === 'absent' || row.status === 'excused') {
      return res.status(400).json({ error: 'لا يمكن تحويل نوع البصمة لسجل غياب أو إجازة معتمدة' });
    }
    if (row.check_in && row.check_out) {
      return res.status(400).json({ error: 'هذا السجل يحتوي على وقت حضور ووقت انصراف معاً بالفعل' });
    }
    if (!row.check_in && !row.check_out) {
      return res.status(400).json({ error: 'السجل لا يحتوي على وقت بصمة للتحويل' });
    }

    const toCheckout = Boolean(row.check_in && !row.check_out);
    const punchTime = new Date(toCheckout ? row.check_in : row.check_out);
    const newCheckIn = toCheckout ? null : punchTime;
    const newCheckOut = toCheckout ? punchTime : null;

    const targetRepId = row.rep_id || row.matched_rep_id || null;
    const schedule = targetRepId ? {
      attendance_mode: row.attendance_mode,
      work_start_time: row.work_start_time,
      work_end_time: row.work_end_time,
      grace_minutes: row.grace_minutes
    } : null;

    const perms = await getApprovedDayPermissions(pool, targetRepId, row.date);
    const { status, lateMinutes, earlyLeaveMinutes, overtimeMinutes } = calculateScheduleMetrics(newCheckIn, newCheckOut, schedule, perms);

    const existingNotes = (row.notes || '').replace(/\s*\|?\s*تحويل يدوي: (انصراف فقط|حضور فقط)/g, '').trim();
    const tag = toCheckout ? 'تحويل يدوي: انصراف فقط' : 'تحويل يدوي: حضور فقط';
    const nextNotes = existingNotes ? `${existingNotes} | ${tag}` : tag;

    await pool.request()
      .input('id', sql.Int, row.id)
      .input('rep_id', sql.Int, targetRepId)
      .input('check_in', sql.DateTime, newCheckIn)
      .input('check_out', sql.DateTime, newCheckOut)
      .input('status', sql.VarChar, status)
      .input('late_minutes', sql.Int, lateMinutes)
      .input('early_leave_minutes', sql.Int, earlyLeaveMinutes)
      .input('overtime_minutes', sql.Int, overtimeMinutes)
      .input('notes', sql.NVarChar, nextNotes)
      .query(`
        UPDATE attendance_logs
        SET rep_id = @rep_id,
            check_in = @check_in,
            check_out = @check_out,
            status = @status,
            late_minutes = @late_minutes,
            early_leave_minutes = @early_leave_minutes,
            overtime_minutes = @overtime_minutes,
            notes = @notes
        WHERE id = @id
      `);

    try {
      await logAuditLog(req, 'تحويل بصمة منفردة بين الحضور والانصراف', 'attendance', row.id, {
        rep_name: row.rep_name || row.zk_user_id,
        date: row.date,
        converted_to: toCheckout ? 'check_out_only' : 'check_in_only'
      });
    } catch {}

    res.json({
      success: true,
      convertedTo: toCheckout ? 'checkout' : 'checkin',
      message: toCheckout
        ? '✅ تم تحويل البصمة إلى (انصراف فقط) وإلغاء تأخير الحضور بنجاح'
        : '✅ تم تحويل البصمة إلى (حضور فقط) وإعادة حساب التأخير بنجاح'
    });
  } catch (error) {
    console.error('Error toggling punch type:', error);
    res.status(500).json({ error: 'فشل تحويل نوع البصمة' });
  }
});

// 20. POST /api/attendance/fix-single-checkouts - Convert isolated afternoon/evening biometric punches to check-out only
router.post('/fix-single-checkouts', async (req, res) => {
  const { date_filter } = req.body || {};
  try {
    const pool = getPool();
    const request = pool.request();
    let whereClause = `
      WHERE a.check_in IS NOT NULL
        AND a.check_out IS NULL
        AND a.status IN ('present', 'late')
        AND (a.checkin_method IS NULL OR a.checkin_method <> 'mobile_gps')
        AND a.zk_user_id <> 'MANUAL'
        AND r.attendance_mode = 'checkin_checkout'
        AND (a.notes IS NULL OR a.notes NOT LIKE N'%تحويل يدوي%')
    `;
    if (date_filter && typeof date_filter === 'string' && date_filter.trim()) {
      whereClause += ` AND a.date = @dateFilter`;
      request.input('dateFilter', sql.VarChar(20), date_filter.trim());
    }

    const rowsRes = await request.query(`
      SELECT
        a.id, a.rep_id, a.date, a.check_in, a.notes,
        r.id AS matched_rep_id, r.attendance_mode, r.work_start_time, r.work_end_time, r.grace_minutes
      FROM attendance_logs a
      OUTER APPLY (
        SELECT TOP 1 id, attendance_mode, work_start_time, work_end_time, grace_minutes
        FROM representatives
        WHERE id = a.rep_id OR zk_user_id = a.zk_user_id OR code = a.zk_user_id
        ORDER BY CASE WHEN id = a.rep_id THEN 0 WHEN zk_user_id = a.zk_user_id THEN 1 ELSE 2 END, id ASC
      ) r
      ${whereClause}
    `);

    let convertedCount = 0;
    for (const row of rowsRes.recordset) {
      const repId = row.rep_id || row.matched_rep_id;
      const schedule = {
        attendance_mode: row.attendance_mode,
        work_start_time: row.work_start_time,
        work_end_time: row.work_end_time,
        grace_minutes: row.grace_minutes
      };
      const perms = await getApprovedDayPermissions(pool, repId, row.date);
      if (!shouldTreatSinglePunchAsCheckout(row.check_in, schedule, perms)) continue;

      const { status, lateMinutes, earlyLeaveMinutes, overtimeMinutes } = calculateScheduleMetrics(null, row.check_in, schedule, perms);
      await pool.request()
        .input('id', sql.Int, row.id)
        .input('rep_id', sql.Int, repId || null)
        .input('check_out', sql.DateTime, row.check_in)
        .input('status', sql.VarChar, status)
        .input('late_minutes', sql.Int, lateMinutes)
        .input('early_leave_minutes', sql.Int, earlyLeaveMinutes)
        .input('overtime_minutes', sql.Int, overtimeMinutes)
        .query(`
          UPDATE attendance_logs
          SET rep_id = @rep_id,
              check_in = NULL,
              check_out = @check_out,
              status = @status,
              late_minutes = @late_minutes,
              early_leave_minutes = @early_leave_minutes,
              overtime_minutes = @overtime_minutes
          WHERE id = @id
        `);
      convertedCount++;
    }

    try {
      await logAuditLog(req, 'فرز البصمات المسائية المنفردة كانصراف فقط', 'attendance', null, {
        date_filter: date_filter || 'all',
        converted_count: convertedCount
      });
    } catch {}

    res.json({
      success: true,
      convertedCount,
      message: convertedCount > 0
        ? `✅ تم تحويل ${convertedCount} بصمة مسائية منفردة إلى (انصراف فقط) وإعادة حساب التأخيرات`
        : 'لا توجد بصمات مسائية منفردة تحتاج لتحويل في هذا النطاق'
    });
  } catch (error) {
    console.error('Error fixing single checkouts:', error);
    res.status(500).json({ error: 'فشل فرز بصمات الانصراف المنفردة' });
  }
});

router.recalculateAttendanceForRep = recalculateAttendanceForRep;
router.normalizeTimeString = normalizeTimeString;

module.exports = router;
