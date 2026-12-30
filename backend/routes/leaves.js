const express = require('express');
const router = express.Router();
const { getPool, logAuditLog, sql } = require('../db');

const LEAVE_TYPES = {
  annual: { label: 'إجازة سنوية', defaultPaid: true },
  casual: { label: 'إجازة عارضة', defaultPaid: true },
  sick: { label: 'إجازة مرضية', defaultPaid: true },
  unpaid: { label: 'إجازة بدون أجر', defaultPaid: false }
};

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

// 3. POST /api/leaves - Submit a new leave request (status: pending)
router.post('/', async (req, res) => {
  const { rep_id, leave_type, is_paid, start_date, end_date, reason, requested_by_role } = req.body;
  const parsedRepId = parseInt(rep_id, 10);
  if (isNaN(parsedRepId)) {
    return res.status(400).json({ error: 'يرجى تحديد الموظف' });
  }

  const typeKey = LEAVE_TYPES[leave_type] ? leave_type : 'annual';
  const paidFlag = is_paid !== undefined ? Boolean(is_paid) : LEAVE_TYPES[typeKey].defaultPaid;
  const dates = enumerateDates(start_date, end_date || start_date);
  if (!dates || dates.length === 0) {
    return res.status(400).json({ error: 'تواريخ الإجازة غير صالحة أو تتجاوز 60 يوماً في الطلب الواحد' });
  }

  const cleanStart = dates[0];
  const cleanEnd = dates[dates.length - 1];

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
      .input('reason', sql.NVarChar(500), reason ? String(reason).trim() : null)
      .input('requestedByRole', sql.VarChar(30), requested_by_role || req.headers['x-user-role'] || 'employee')
      .query(`
        INSERT INTO leave_requests (rep_id, leave_type, is_paid, start_date, end_date, days_count, reason, status, requested_by_role, created_at)
        OUTPUT INSERTED.*
        VALUES (@repId, @leaveType, @isPaid, @startDate, @endDate, @daysCount, @reason, 'pending', @requestedByRole, GETDATE())
      `);

    try {
      await logAuditLog(req, 'تقديم طلب إجازة', 'leave_request', insRes.recordset[0].id, {
        rep_name: repCheck.recordset[0].name,
        leave_type: typeKey,
        is_paid: paidFlag,
        start_date: cleanStart,
        end_date: cleanEnd,
        days_count: dates.length
      });
    } catch {}

    res.status(201).json({
      success: true,
      message: `تم إرسال طلب الإجازة (${dates.length} يوم) وبانتظار موافقة المدير`,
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

      const targetAttStatus = leave.is_paid ? 'excused' : 'absent';
      const typeLabel = (LEAVE_TYPES[leave.leave_type] && LEAVE_TYPES[leave.leave_type].label) || 'إجازة';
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
      .query('SELECT id, rep_id, status, start_date, end_date FROM leave_requests WHERE id = @id');

    if (leaveRes.recordset.length === 0) {
      return res.status(404).json({ error: 'الطلب غير موجود' });
    }

    const leave = leaveRes.recordset[0];
    const userRole = req.headers['x-user-role'];
    if (leave.status !== 'pending' && userRole !== 'manager') {
      return res.status(403).json({ error: 'لا يمكن إلغاء طلب إجازة تمت مراجعته إلا بواسطة المدير' });
    }

    await pool.request().input('id', sql.Int, leaveId).query('DELETE FROM leave_requests WHERE id = @id');

    // Clean up auto-generated leave attendance rows if manager deleted an approved leave
    if (leave.status === 'approved') {
      await pool.request()
        .input('repId', sql.Int, leave.rep_id)
        .input('startD', sql.VarChar(20), leave.start_date)
        .input('endD', sql.VarChar(20), leave.end_date)
        .query(`
          DELETE FROM attendance_logs
          WHERE rep_id = @repId AND date >= @startD AND date <= @endD AND device_name = N'نظام الإجازات'
        `);
    }

    res.json({ success: true, message: 'تم إلغاء طلب الإجازة بنجاح' });
  } catch (error) {
    console.error('Error deleting leave:', error);
    res.status(500).json({ error: 'فشل حذف طلب الإجازة' });
  }
});

module.exports = router;
