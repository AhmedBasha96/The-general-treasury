const express = require('express');
const router = express.Router();
const { getPool, logAuditLog, sql } = require('../db');
const attendanceRouter = require('./attendance');

const APP_TIMEZONE = process.env.APP_TIMEZONE || 'Africa/Cairo';

const LEAVE_TYPES = {
  annual: { label: 'إجازة سنوية', defaultPaid: true, isHalfDay: false },
  casual: { label: 'إجازة عارضة', defaultPaid: true, isHalfDay: false },
  sick: { label: 'إجازة مرضية', defaultPaid: true, isHalfDay: false },
  unpaid: { label: 'إجازة بدون أجر', defaultPaid: false, isHalfDay: false },
  half_day_late: { label: 'إذن نص يوم (حضور متأخر)', defaultPaid: true, isHalfDay: true },
  half_day_early: { label: 'إذن نص يوم (انصراف مبكر)', defaultPaid: true, isHalfDay: true }
};

function getCairoTodayStr() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: APP_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function getPreviousDateStr(dateStr) {
  const dt = parseIsoDateOnly(dateStr);
  if (!dt) return dateStr;
  const prev = new Date(dt.getTime() - 24 * 3600 * 1000);
  const y = prev.getUTCFullYear();
  const m = String(prev.getUTCMonth() + 1).padStart(2, '0');
  const d = String(prev.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// Compute unexcused absence ("لائحة") workdays where an employee missed work without an approved leave request
async function getPolicyAbsenceDays(db, { repId = null, startDate = null, endDate = null } = {}) {
  const todayStr = getCairoTodayStr();
  const yesterdayStr = getPreviousDateStr(todayStr);

  const defaultStart = `${todayStr.slice(0, 7)}-01`;
  const rangeStart = parseIsoDateOnly(startDate) ? startDate.trim() : defaultStart;
  const rawEnd = parseIsoDateOnly(endDate) ? endDate.trim() : yesterdayStr;
  const rangeEnd = rawEnd <= yesterdayStr ? rawEnd : yesterdayStr;

  if (rangeEnd < rangeStart) return [];

  // 1. Active company workdays in range (days with at least one check-in punch; automatically skips Fridays/holidays)
  const activeDaysRes = await db.request()
    .input('startD', sql.VarChar(20), rangeStart)
    .input('endD', sql.VarChar(20), rangeEnd)
    .query(`
      SELECT DISTINCT date
      FROM attendance_logs
      WHERE date >= @startD AND date <= @endD
        AND status IN ('present', 'late')
    `);
  const activeWorkdays = activeDaysRes.recordset.map(r => r.date).sort();

  // 2. Fetch tracked employees and their earliest punch date
  const empReq = db.request();
  let empFilter = `
    WHERE (
      (r.zk_user_id IS NOT NULL AND LTRIM(RTRIM(r.zk_user_id)) <> '')
      OR EXISTS (
        SELECT 1 FROM attendance_logs al
        WHERE al.rep_id = r.id OR al.zk_user_id = r.zk_user_id OR al.zk_user_id = r.code
      )
    )
  `;
  if (repId) {
    empReq.input('repId', sql.Int, parseInt(repId, 10));
    empFilter = 'WHERE r.id = @repId';
  }

  const empsRes = await empReq.query(`
    SELECT
      r.id, r.name, r.code, r.classification, r.zk_user_id, r.created_at,
      (
        SELECT MIN(al.date)
        FROM attendance_logs al
        WHERE al.rep_id = r.id
           OR (r.zk_user_id IS NOT NULL AND r.zk_user_id <> '' AND al.zk_user_id = r.zk_user_id)
           OR al.zk_user_id = r.code
      ) AS first_log_date
    FROM representatives r
    ${empFilter}
    ORDER BY r.name ASC
  `);
  const employees = empsRes.recordset;
  if (employees.length === 0) return [];

  // 3. Fetch attendance logs and leave requests in range
  const attReq = db.request()
    .input('startD', sql.VarChar(20), rangeStart)
    .input('endD', sql.VarChar(20), rangeEnd);
  const attLogsRes = await attReq.query(`
    SELECT id, rep_id, zk_user_id, date, status, device_name
    FROM attendance_logs
    WHERE date >= @startD AND date <= @endD
  `);

  const leaveReq = db.request()
    .input('startD', sql.VarChar(20), rangeStart)
    .input('endD', sql.VarChar(20), rangeEnd);
  const leavesRes = await leaveReq.query(`
    SELECT id, rep_id, leave_type, is_paid, start_date, end_date, status, created_at
    FROM leave_requests
    WHERE start_date <= @endD AND end_date >= @startD
    ORDER BY created_at DESC
  `);

  const result = [];

  for (const emp of employees) {
    const empZk = emp.zk_user_id ? String(emp.zk_user_id).trim() : '';
    const empCode = emp.code ? String(emp.code).trim() : '';
    const createdStr = emp.created_at ? new Date(emp.created_at).toISOString().slice(0, 10) : rangeStart;
    const empStartDate = emp.first_log_date || createdStr;

    const empLogs = attLogsRes.recordset.filter(l =>
      l.rep_id === emp.id ||
      (empZk && l.zk_user_id === empZk) ||
      (empCode && !empZk && l.zk_user_id === empCode)
    );
    const empLeaves = leavesRes.recordset.filter(lv => lv.rep_id === emp.id);

    const candidateDates = new Set(activeWorkdays);
    for (const l of empLogs) {
      if (l.status === 'policy') candidateDates.add(l.date);
    }

    const sortedDates = Array.from(candidateDates).sort();
    for (const d of sortedDates) {
      const dayLogs = empLogs.filter(l => l.date === d);
      const hasExplicitPolicy = dayLogs.some(l => l.status === 'policy');

      if (!hasExplicitPolicy && d < empStartDate) continue;

      const hasValidAttendanceOrExcuse = dayLogs.some(l =>
        l.status === 'present' || l.status === 'late' || l.status === 'excused'
      );
      if (hasValidAttendanceOrExcuse) continue;

      const approvedLeave = empLeaves.find(lv =>
        lv.status === 'approved' &&
        lv.leave_type !== 'half_day_late' &&
        lv.leave_type !== 'half_day_early' &&
        lv.start_date <= d &&
        lv.end_date >= d
      );
      if (approvedLeave) continue;

      const latestLeave = empLeaves.find(lv => lv.start_date <= d && lv.end_date >= d) || null;

      result.push({
        rep_id: emp.id,
        rep_name: emp.name,
        rep_code: emp.code,
        rep_classification: emp.classification,
        date: d,
        leave_request_id: latestLeave ? latestLeave.id : null,
        leave_status: latestLeave ? latestLeave.status : null,
        leave_type: latestLeave ? latestLeave.leave_type : null,
        source: hasExplicitPolicy ? 'marked' : 'missing_punch'
      });
    }
  }

  return result.sort((a, b) => (b.date.localeCompare(a.date)) || a.rep_name.localeCompare(b.rep_name));
}

function parseIsoDateOnly(str) {
  if (!str || typeof str !== 'string') return null;
  const match = str.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return dt;
}

function enumerateDates(startStr, endStr) {
  const startDt = parseIsoDateOnly(startStr);
  const endDt = parseIsoDateOnly(endStr);
  if (!startDt || !endDt || endDt < startDt) return null;

  const diffDays = Math.round((endDt.getTime() - startDt.getTime()) / (24 * 3600 * 1000)) + 1;
  if (diffDays > 60) return null;

  const dates = [];
  for (let i = 0; i < diffDays; i++) {
    const d = new Date(startDt.getTime() + i * 24 * 3600 * 1000);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    dates.push(`${y}-${m}-${day}`);
  }
  return dates;
}

// 1. GET /api/leaves - List leave requests (optionally filtered by status or rep_id)
router.get('/', async (req, res) => {
  const { status, rep_id } = req.query;
  try {
    const pool = getPool();
    const request = pool.request();
    const conditions = [];

    if (status && status !== 'all') {
      conditions.push('l.status = @status');
      request.input('status', sql.VarChar(20), status);
    }
    if (rep_id) {
      const parsedRepId = parseInt(rep_id, 10);
      if (isNaN(parsedRepId)) {
        return res.status(400).json({ error: 'معرف الموظف غير صالح' });
      }
      conditions.push('l.rep_id = @repId');
      request.input('repId', sql.Int, parsedRepId);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await request.query(`
      SELECT
        l.*,
        r.name AS rep_name,
        r.code AS rep_code,
        r.classification AS rep_classification,
        r.zk_user_id AS rep_zk_user_id
      FROM leave_requests l
      JOIN representatives r ON l.rep_id = r.id
      ${where}
      ORDER BY CASE WHEN l.status = 'pending' THEN 0 ELSE 1 END, l.created_at DESC
    `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching leave requests:', error);
    res.status(500).json({ error: 'فشل جلب طلبات الإجازات' });
  }
});

// 2. GET /api/leaves/pending-count - Count pending requests for manager badge
router.get('/pending-count', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query(`SELECT COUNT(*) AS count FROM leave_requests WHERE status = 'pending'`);
    res.json({ count: result.recordset[0]?.count || 0 });
  } catch (error) {
    console.error('Error counting pending leaves:', error);
    res.status(500).json({ error: 'فشل جلب عدد الإجازات المعلقة' });
  }
});

// 2.1 GET /api/leaves/policy-days - List unexcused missing workdays ("لائحة") until employee submits & gets leave approved
router.get('/policy-days', async (req, res) => {
  const { rep_id, start_date, end_date } = req.query;
  try {
    const pool = getPool();
    const days = await getPolicyAbsenceDays(pool, {
      repId: rep_id || null,
      startDate: start_date || null,
      endDate: end_date || null
    });
    res.json(days);
  } catch (error) {
    console.error('Error fetching policy days:', error);
    res.status(500).json({ error: 'فشل جلب أيام اللائحة والغياب بدون طلب' });
  }
});

// 3. POST /api/leaves - Submit a new leave or half-day permission request (status: pending)
router.post('/', async (req, res) => {
  const { rep_id, leave_type, is_paid, start_date, end_date, permission_minutes, reason, requested_by_role } = req.body;
  const parsedRepId = parseInt(req.params.rep_id || rep_id, 10);
  if (isNaN(parsedRepId)) {
    return res.status(400).json({ error: 'يرجى تحديد الموظف' });
  }

  const typeKey = LEAVE_TYPES[leave_type] ? leave_type : 'annual';
  const typeMeta = LEAVE_TYPES[typeKey];
  const isHalfDay = Boolean(typeMeta.isHalfDay);
  const paidFlag = is_paid !== undefined ? Boolean(is_paid) : typeMeta.defaultPaid;
  const dates = enumerateDates(start_date, isHalfDay ? start_date : (end_date || start_date));
  if (!dates || dates.length === 0) {
    return res.status(400).json({ error: 'تواريخ الإجازة غير صالحة أو تتجاوز 60 يوماً في الطلب الواحد' });
  }

  const cleanStart = dates[0];
  const cleanEnd = dates[dates.length - 1];
  const parsedPermMins = isHalfDay ? (parseInt(permission_minutes, 10) || 240) : 0;
  if (isHalfDay && (parsedPermMins < 30 || parsedPermMins > 480)) {
    return res.status(400).json({ error: 'مدة إذن نص اليوم يجب أن تكون بين 30 و 480 دقيقة' });
  }

  try {
    const pool = getPool();
    const repCheck = await pool.request()
      .input('repId', sql.Int, parsedRepId)
      .query('SELECT id, name FROM representatives WHERE id = @repId');
    if (repCheck.recordset.length === 0) {
      return res.status(404).json({ error: 'الموظف المحدد غير موجود' });
    }

    const overlapCheck = await pool.request()
      .input('repId', sql.Int, parsedRepId)
      .input('startD', sql.VarChar(20), cleanStart)
      .input('endD', sql.VarChar(20), cleanEnd)
      .query(`
        SELECT id, start_date, end_date, status
        FROM leave_requests
        WHERE rep_id = @repId
          AND status IN ('pending', 'approved')
          AND start_date <= @endD
          AND end_date >= @startD
      `);

    if (overlapCheck.recordset.length > 0) {
      return res.status(400).json({ error: 'يوجد بالفعل طلب إجازة معلق أو معتمد يتقاطع مع هذه التواريخ' });
    }

    const insRes = await pool.request()
      .input('repId', sql.Int, parsedRepId)
      .input('leaveType', sql.VarChar(30), typeKey)
      .input('isPaid', sql.Bit, paidFlag ? 1 : 0)
      .input('startDate', sql.VarChar(20), cleanStart)
      .input('endDate', sql.VarChar(20), cleanEnd)
      .input('daysCount', sql.Int, dates.length)
      .input('permMinutes', sql.Int, parsedPermMins)
      .input('reason', sql.NVarChar(500), reason ? String(reason).trim() : null)
      .input('requestedByRole', sql.VarChar(30), requested_by_role || req.headers['x-user-role'] || 'employee')
      .query(`
        INSERT INTO leave_requests (rep_id, leave_type, is_paid, start_date, end_date, days_count, permission_minutes, reason, status, requested_by_role, created_at)
        OUTPUT INSERTED.*
        VALUES (@repId, @leaveType, @isPaid, @startDate, @endDate, @daysCount, @permMinutes, @reason, 'pending', @requestedByRole, GETDATE())
      `);

    try {
      await logAuditLog(req, isHalfDay ? 'تقديم طلب إذن نص يوم' : 'تقديم طلب إجازة', 'leave_request', insRes.recordset[0].id, {
        rep_name: repCheck.recordset[0].name,
        leave_type: typeKey,
        is_paid: paidFlag,
        start_date: cleanStart,
        end_date: cleanEnd,
        days_count: dates.length,
        permission_minutes: parsedPermMins
      });
    } catch {}

    res.status(201).json({
      success: true,
      message: isHalfDay
        ? `تم إرسال طلب ${typeMeta.label} ليوم ${cleanStart} وبانتظار موافقة المدير`
        : `تم إرسال طلب الإجازة (${dates.length} يوم) وبانتظار موافقة المدير`,
      leave: insRes.recordset[0]
    });
  } catch (error) {
    console.error('Error creating leave request:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تسجيل طلب الإجازة' });
  }
});

// 4. POST /api/leaves/:id/approve - Manager approves leave & syncs attendance_logs
router.post('/:id/approve', async (req, res) => {
  const leaveId = parseInt(req.params.id, 10);
  if (isNaN(leaveId)) {
    return res.status(400).json({ error: 'معرف الطلب غير صالح' });
  }

  const userRole = req.headers['x-user-role'];
  if (userRole && userRole !== 'manager') {
    return res.status(403).json({ error: 'الموافقة على الإجازات متاحة للمدير فقط' });
  }

  const { decision_note } = req.body || {};
  const reviewerId = parseInt(req.headers['x-user-id'], 10) || null;
  const reviewerName = req.body?.reviewed_by_name || null;

  try {
    const pool = getPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      const leaveRes = await transaction.request()
        .input('id', sql.Int, leaveId)
        .query(`
          SELECT l.*, r.name AS rep_name, r.code AS rep_code, r.zk_user_id AS rep_zk_user_id
          FROM leave_requests l
          JOIN representatives r ON l.rep_id = r.id
          WHERE l.id = @id
        `);

      if (leaveRes.recordset.length === 0) {
        await transaction.rollback();
        return res.status(404).json({ error: 'طلب الإجازة غير موجود' });
      }

      const leave = leaveRes.recordset[0];
      if (leave.status !== 'pending') {
        await transaction.rollback();
        return res.status(400).json({ error: 'تمت مراجعة هذا الطلب مسبقاً' });
      }

      const dates = enumerateDates(leave.start_date, leave.end_date);
      if (!dates) {
        await transaction.rollback();
        return res.status(400).json({ error: 'تواريخ الطلب غير صالحة' });
      }

      await transaction.request()
        .input('id', sql.Int, leaveId)
        .input('note', sql.NVarChar(500), decision_note ? String(decision_note).trim() : null)
        .input('revId', sql.Int, reviewerId)
        .input('revName', sql.NVarChar(100), reviewerName || 'المدير')
        .query(`
          UPDATE leave_requests
          SET status = 'approved',
              decision_note = @note,
              reviewed_by = @revId,
              reviewed_by_name = @revName,
              reviewed_at = GETDATE()
          WHERE id = @id
        `);

      const isHalfDayPerm = Boolean(LEAVE_TYPES[leave.leave_type] && LEAVE_TYPES[leave.leave_type].isHalfDay);
      const typeLabel = (LEAVE_TYPES[leave.leave_type] && LEAVE_TYPES[leave.leave_type].label) || 'إجازة';

      if (isHalfDayPerm) {
        // Half-day permission keeps actual check_in/check_out punches and recalculates delay against permission_minutes
        const zkCode = leave.rep_zk_user_id || leave.rep_code || String(leave.rep_id);
        const permNote = `${typeLabel} معتمد (${leave.is_paid ? 'بأجر - يغطي التأخير/الانصراف' : 'خصم نص يوم من الراتب'})`;
        await transaction.request()
          .input('repId', sql.Int, leave.rep_id)
          .input('zkCode', sql.VarChar(50), zkCode)
          .input('dateStr', sql.VarChar(20), leave.start_date)
          .input('permNote', sql.NVarChar(500), permNote)
          .query(`
            UPDATE attendance_logs
            SET notes = CASE WHEN notes IS NULL OR LTRIM(RTRIM(notes)) = '' THEN @permNote ELSE notes + N' | ' + @permNote END
            WHERE date = @dateStr AND (rep_id = @repId OR zk_user_id = @zkCode)
          `);
        await attendanceRouter.recalculateAttendanceForRep(transaction, leave.rep_id);
        await transaction.commit();

        try {
          await logAuditLog(req, 'الموافقة على إذن نص يوم', 'leave_request', leaveId, {
            rep_name: leave.rep_name,
            leave_type: leave.leave_type,
            date: leave.start_date,
            permission_minutes: leave.permission_minutes,
            is_paid: Boolean(leave.is_paid)
          });
        } catch {}

        return res.json({
          success: true,
          message: `تمت الموافقة على ${typeLabel} لـ (${leave.rep_name}) يوم ${leave.start_date} وإعادة احتساب البصمة بنجاح`
        });
      }

      const targetAttStatus = leave.is_paid ? 'excused' : 'absent';
      const leaveNote = `${typeLabel} معتمدة (${leave.is_paid ? 'بأجر - لا تخصم' : 'بدون أجر - تُخصم'})`;
      const zkCode = leave.rep_zk_user_id || leave.rep_code || String(leave.rep_id);

      for (const dateStr of dates) {
        const existingLogRes = await transaction.request()
          .input('repId', sql.Int, leave.rep_id)
          .input('zkCode', sql.VarChar(50), zkCode)
          .input('dateStr', sql.VarChar(20), dateStr)
          .query(`
            SELECT TOP 1 id
            FROM attendance_logs
            WHERE date = @dateStr AND (rep_id = @repId OR zk_user_id = @zkCode)
            ORDER BY id ASC
          `);

        if (existingLogRes.recordset.length > 0) {
          await transaction.request()
            .input('logId', sql.Int, existingLogRes.recordset[0].id)
            .input('repId', sql.Int, leave.rep_id)
            .input('status', sql.VarChar(20), targetAttStatus)
            .input('notes', sql.NVarChar(500), leaveNote)
            .query(`
              UPDATE attendance_logs
              SET rep_id = @repId,
                  status = @status,
                  late_minutes = 0,
                  early_leave_minutes = 0,
                  overtime_minutes = 0,
                  notes = @notes
              WHERE id = @logId
            `);
        } else {
          const defaultCheckIn = new Date(`${dateStr}T08:00:00+02:00`);
          await transaction.request()
            .input('repId', sql.Int, leave.rep_id)
            .input('zkCode', sql.VarChar(50), zkCode)
            .input('dateStr', sql.VarChar(20), dateStr)
            .input('checkIn', sql.DateTime, defaultCheckIn)
            .input('status', sql.VarChar(20), targetAttStatus)
            .input('deviceName', sql.NVarChar(100), 'نظام الإجازات')
            .input('notes', sql.NVarChar(500), leaveNote)
            .query(`
              INSERT INTO attendance_logs (rep_id, zk_user_id, date, check_in, status, late_minutes, early_leave_minutes, overtime_minutes, device_name, notes, created_at)
              VALUES (@repId, @zkCode, @dateStr, @checkIn, @status, 0, 0, 0, @deviceName, @notes, GETDATE())
            `);
        }
      }

      await transaction.commit();

      try {
        await logAuditLog(req, 'الموافقة على طلب إجازة', 'leave_request', leaveId, {
          rep_name: leave.rep_name,
          days_count: dates.length,
          is_paid: Boolean(leave.is_paid),
          start_date: leave.start_date,
          end_date: leave.end_date
        });
      } catch {}

      res.json({
        success: true,
        message: `تمت الموافقة على إجازة (${leave.rep_name}) وتحديث ${dates.length} يوم في سجل الحضور بنجاح`
      });
    } catch (innerErr) {
      await transaction.rollback();
      throw innerErr;
    }
  } catch (error) {
    console.error('Error approving leave:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء الموافقة على طلب الإجازة' });
  }
});

// 5. POST /api/leaves/:id/reject - Manager rejects leave request
router.post('/:id/reject', async (req, res) => {
  const leaveId = parseInt(req.params.id, 10);
  if (isNaN(leaveId)) {
    return res.status(400).json({ error: 'معرف الطلب غير صالح' });
  }

  const userRole = req.headers['x-user-role'];
  if (userRole && userRole !== 'manager') {
    return res.status(403).json({ error: 'رفض الإجازات متاح للمدير فقط' });
  }

  const { decision_note } = req.body || {};
  const reviewerId = parseInt(req.headers['x-user-id'], 10) || null;
  const reviewerName = req.body?.reviewed_by_name || 'المدير';

  try {
    const pool = getPool();
    const leaveRes = await pool.request()
      .input('id', sql.Int, leaveId)
      .query('SELECT l.*, r.name AS rep_name FROM leave_requests l JOIN representatives r ON l.rep_id = r.id WHERE l.id = @id');

    if (leaveRes.recordset.length === 0) {
      return res.status(404).json({ error: 'طلب الإجازة غير موجود' });
    }
    if (leaveRes.recordset[0].status !== 'pending') {
      return res.status(400).json({ error: 'تمت مراجعة هذا الطلب مسبقاً' });
    }

    await pool.request()
      .input('id', sql.Int, leaveId)
      .input('note', sql.NVarChar(500), decision_note ? String(decision_note).trim() : null)
      .input('revId', sql.Int, reviewerId)
      .input('revName', sql.NVarChar(100), reviewerName)
      .query(`
        UPDATE leave_requests
        SET status = 'rejected',
            decision_note = @note,
            reviewed_by = @revId,
            reviewed_by_name = @revName,
            reviewed_at = GETDATE()
        WHERE id = @id
      `);

    try {
      await logAuditLog(req, 'رفض طلب إجازة', 'leave_request', leaveId, {
        rep_name: leaveRes.recordset[0].rep_name,
        decision_note: decision_note || null
      });
    } catch {}

    res.json({ success: true, message: 'تم رفض طلب الإجازة' });
  } catch (error) {
    console.error('Error rejecting leave:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء رفض طلب الإجازة' });
  }
});

// 6. DELETE /api/leaves/:id - Cancel pending leave request (or manager deletes)
router.delete('/:id', async (req, res) => {
  const leaveId = parseInt(req.params.id, 10);
  if (isNaN(leaveId)) {
    return res.status(400).json({ error: 'معرف الطلب غير صالح' });
  }

  try {
    const pool = getPool();
    const leaveRes = await pool.request()
      .input('id', sql.Int, leaveId)
      .query('SELECT id, rep_id, leave_type, status, start_date, end_date FROM leave_requests WHERE id = @id');

    if (leaveRes.recordset.length === 0) {
      return res.status(404).json({ error: 'الطلب غير موجود' });
    }

    const leave = leaveRes.recordset[0];
    const userRole = req.headers['x-user-role'];
    if (leave.status !== 'pending' && userRole !== 'manager') {
      return res.status(403).json({ error: 'لا يمكن إلغاء طلب إجازة تمت مراجعته إلا بواسطة المدير' });
    }

    await pool.request().input('id', sql.Int, leaveId).query('DELETE FROM leave_requests WHERE id = @id');

    // Clean up auto-generated leave attendance rows or recalculate half-day permission logs
    if (leave.status === 'approved') {
      if (leave.leave_type === 'half_day_late' || leave.leave_type === 'half_day_early') {
        await attendanceRouter.recalculateAttendanceForRep(pool, leave.rep_id);
      } else {
        await pool.request()
          .input('repId', sql.Int, leave.rep_id)
          .input('startD', sql.VarChar(20), leave.start_date)
          .input('endD', sql.VarChar(20), leave.end_date)
          .query(`
            DELETE FROM attendance_logs
            WHERE rep_id = @repId AND date >= @startD AND date <= @endD AND device_name = N'نظام الإجازات'
          `);
      }
    }

    res.json({ success: true, message: 'تم إلغاء طلب الإجازة بنجاح' });
  } catch (error) {
    console.error('Error deleting leave:', error);
    res.status(500).json({ error: 'فشل حذف طلب الإجازة' });
  }
});

router.getPolicyAbsenceDays = getPolicyAbsenceDays;
router.getCairoTodayStr = getCairoTodayStr;

module.exports = router;
