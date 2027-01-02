const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { connectDB, getPool, logAuditLog, sql } = require('./db');

const app = express();
const PORT = process.env.PORT || 5000;
app.use(cors());

// Serve uploaded car images statically with CORS support
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  maxAge: '1d',
  setHeaders: (res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
}));
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ limit: '5mb', extended: true }));
app.use(express.text({ type: 'text/plain', limit: '5mb' }));

// Direct Download Route for ZKTeco MB20 Sync Tool
app.get('/api/download-sync-tool', (req, res) => {
  const filePath = path.join(__dirname, 'zk_sync_agent.js');
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Content-Disposition', 'attachment; filename="zk_sync_agent.js"');
  res.sendFile(filePath);
});

// API Status endpoint
app.get('/api/status', (req, res) => {
  res.json({ status: 'OK', message: 'Cash Safe API is running.' });
});

// Car & Attendance routes
const carRouter = require('./routes/cars');
app.use('/api/cars', carRouter);
const transfersRouter = require('./routes/transfers');
app.use('/api/transfers', transfersRouter);
const attendanceRouter = require('./routes/attendance');
app.use('/api/attendance', attendanceRouter);
app.post('/iclock/cdata', attendanceRouter.handleAdmsPush);
const leavesRouter = require('./routes/leaves');
app.use('/api/leaves', leavesRouter);

// POST /api/auth/login
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'اسم المستخدم وكلمة المرور مطلوبان' });
  }

  try {
    const pool = getPool();

    // First, check if the username corresponds to a representative code
    const repResult = await pool.request()
      .input('username', sql.VarChar, username.trim())
      .query('SELECT * FROM representatives WHERE UPPER(code) = UPPER(@username)');

    if (repResult.recordset.length > 0) {
      const rep = repResult.recordset[0];
      if (!rep.password) {
        return res.status(401).json({ error: 'لم يتم تعيين كلمة مرور لهذا المندوب بعد' });
      }
      const isPasswordValid = bcrypt.compareSync(password, rep.password);
      if (!isPasswordValid) {
        return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
      }
      return res.json({
        id: rep.id,
        username: rep.code,
        name: rep.name,
        role: 'representative',
        assigned_agency_id: rep.agency_id
      });
    }

    // Fallback to checking the users table
    const userResult = await pool.request()
      .input('username', sql.VarChar, username.trim())
      .query('SELECT * FROM users WHERE UPPER(username) = UPPER(@username)');

    if (userResult.recordset.length === 0) {
      return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
    }

    const user = userResult.recordset[0];
    const isPasswordValid = bcrypt.compareSync(password, user.password);
    if (!isPasswordValid) {
      return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
    }

    res.json({
      id: user.id,
      username: user.username,
      role: user.role,
      assigned_agency_id: user.assigned_agency_id
    });
  } catch (error) {
    console.error('Error during login:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تسجيل الدخول' });
  }
});

// GET /api/users (List all users with assigned agency info) - Manager only
app.get('/api/users', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query(`
      SELECT u.id, u.username, u.role, u.assigned_agency_id, u.created_at,
             a.name AS agency_name, a.code AS agency_code
      FROM users u
      LEFT JOIN agencies a ON u.assigned_agency_id = a.id
      ORDER BY u.username
    `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching users:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب بيانات المستخدمين' });
  }
});

// POST /api/users (Add new user) - Manager only
app.post('/api/users', async (req, res) => {
  const { username, password, role, assigned_agency_id } = req.body;
  if (!username || !password || !role) {
    return res.status(400).json({ error: 'اسم المستخدم، كلمة المرور، والدور مطلوبون' });
  }

  try {
    const pool = getPool();

    // Check if username exists
    const checkUser = await pool.request()
      .input('username', sql.VarChar, username)
      .query('SELECT id FROM users WHERE username = @username');

    if (checkUser.recordset.length > 0) {
      return res.status(400).json({ error: 'اسم المستخدم مسجل مسبقاً' });
    }

    const hashedPassword = bcrypt.hashSync(password, 10);

    await pool.request()
      .input('username', sql.VarChar, username)
      .input('password', sql.VarChar, hashedPassword)
      .input('role', sql.VarChar, role)
      .input('assigned_agency_id', sql.Int, assigned_agency_id || null)
      .query(`
        INSERT INTO users (username, password, role, assigned_agency_id)
        VALUES (@username, @password, @role, @assigned_agency_id)
      `);

    res.status(201).json({ message: 'تم إضافة المستخدم بنجاح' });
  } catch (error) {
    console.error('Error creating user:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حفظ المستخدم' });
  }
});

// PUT /api/users/:id (Update user details) - Manager only
app.put('/api/users/:id', async (req, res) => {
  const userId = req.params.id;
  const { username, password, role, assigned_agency_id } = req.body;

  if (!username || !role) {
    return res.status(400).json({ error: 'اسم المستخدم والدور مطلوبان' });
  }

  try {
    const pool = getPool();

    // Check if username exists on another user
    const checkUser = await pool.request()
      .input('userId', sql.Int, userId)
      .input('username', sql.VarChar, username)
      .query('SELECT id FROM users WHERE username = @username AND id <> @userId');

    if (checkUser.recordset.length > 0) {
      return res.status(400).json({ error: 'اسم المستخدم مسجل مسبقاً لمستخدم آخر' });
    }

    let query = `
      UPDATE users 
      SET username = @username, 
          role = @role, 
          assigned_agency_id = @assigned_agency_id
    `;

    const request = pool.request()
      .input('userId', sql.Int, userId)
      .input('username', sql.VarChar, username)
      .input('role', sql.VarChar, role)
      .input('assigned_agency_id', sql.Int, assigned_agency_id || null);

    if (password && password.trim() !== '') {
      const hashedPassword = bcrypt.hashSync(password, 10);
      query += `, password = @password `;
      request.input('password', sql.VarChar, hashedPassword);
    }

    query += ` WHERE id = @userId `;

    await request.query(query);
    res.json({ message: 'تم تعديل بيانات المستخدم بنجاح' });
  } catch (error) {
    console.error('Error updating user:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تعديل بيانات المستخدم' });
  }
});

// Helper to get safe initial settings data
async function getSafeInitialData(txOrPool) {
  const initialBalanceResult = await txOrPool.request().query(
    "SELECT key_name, val FROM settings WHERE key_name LIKE 'safe_initial_%'"
  );

  const initialDenoms = {
    denom_200: 0, denom_100: 0, denom_50: 0, denom_20: 0, denom_10: 0, denom_5: 0, denom_1: 0
  };
  let rawInitialBalanceSetting = null;
  // الـ key موجود في الـ settings = تم التهيئة سواء كانت القيمة 0 أو أكبر
  let keyExistsInSettings = false;

  initialBalanceResult.recordset.forEach(row => {
    if (row.key_name === 'safe_initial_balance') {
      rawInitialBalanceSetting = parseFloat(row.val);
      keyExistsInSettings = true; // الـ key موجود = تم التهيئة
    }
    const match = row.key_name.match(/^safe_initial_denom_(\d+)$/);
    if (match) {
      const denom = parseInt(match[1]);
      const val = parseInt(row.val) || 0;
      initialDenoms[`denom_${denom}`] = val;
    }
  });

  // الرصيد الافتتاحي دايماً من safe_initial_balance المباشر - الفئات منفصلة للعرض فقط
  const safeInitialBalance = rawInitialBalanceSetting || 0;
  const safeInitialBalanceSet = keyExistsInSettings;

  return { safeInitialBalance, initialDenoms, safeInitialBalanceSet };
}

// Wrapper to get safe initial balance from settings
async function getSafeInitialBalance(txOrPool) {
  const data = await getSafeInitialData(txOrPool);
  return data.safeInitialBalance;
}

// Wrapper to get total physical cash safe balance (consistent across dashboard and backend validations)
async function getSafeCashBalance(txOrPool, excludeTxId = null) {
  const reqCash = txOrPool.request();
  const reqWd = txOrPool.request();

  let excludeClause = '';
  if (excludeTxId) {
    reqCash.input('excludeTxId', sql.Int, excludeTxId);
    reqWd.input('excludeTxId', sql.Int, excludeTxId);
    excludeClause = ' AND id <> @excludeTxId';
  }

  const cashDepositsResult = await reqCash.query(`
    SELECT ISNULL(SUM(amount), 0) AS total 
    FROM transactions WITH (UPDLOCK, TABLOCKX) 
    WHERE type = 'deposit' AND (payment_method = 'cash' OR payment_method IS NULL) 
      AND (status IN ('approved', 'disbursed') OR status IS NULL)
      ${excludeClause}
  `);

  const withdrawalsResult = await reqWd.query(`
    SELECT ISNULL(SUM(amount), 0) AS total 
    FROM transactions 
    WHERE (
      (type = 'withdrawal' AND (bank_id IS NULL OR payment_method = 'cash' OR payment_method IS NULL OR withdrawal_sub_type = 'bank_deposit') AND (status = 'disbursed' OR status IS NULL))
      OR
      (type = 'company_transfer' AND (payment_method = 'cash' OR payment_method IS NULL) AND (status = 'approved' OR status IS NULL))
    ) ${excludeClause}
  `);

  const safeInitialBalance = await getSafeInitialBalance(txOrPool);
  return safeInitialBalance + Number(cashDepositsResult.recordset[0].total) - Number(withdrawalsResult.recordset[0].total);
}


// GET /api/analytics/dashboard - Analytics & KPI metrics
app.get('/api/analytics/dashboard', async (req, res) => {
  try {
    const pool = getPool();

    // 1. Monthly Daily Flow (Current Month: deposits vs withdrawals per day)
    const dailyFlowRes = await pool.request().query(`
      SELECT 
        CONVERT(VARCHAR(10), date, 120) AS day_date,
        ISNULL(SUM(CASE WHEN type = 'deposit' AND (status IN ('approved', 'disbursed') OR status IS NULL) THEN amount ELSE 0 END), 0) AS total_deposits,
        ISNULL(SUM(CASE WHEN (type = 'withdrawal' AND (status = 'disbursed' OR status IS NULL)) OR (type = 'company_transfer' AND (status = 'approved' OR status IS NULL)) THEN amount ELSE 0 END), 0) AS total_withdrawals
      FROM transactions
      WHERE date >= DATEADD(month, DATEDIFF(month, 0, GETDATE()), 0)
      GROUP BY CONVERT(VARCHAR(10), date, 120)
      ORDER BY day_date ASC
    `);

    // 2. Expenses Distribution by Category (Current Month)
    const expensesCatRes = await pool.request().query(`
      SELECT 
        CASE 
          WHEN type = 'company_transfer' AND withdrawal_sub_type IS NULL THEN 'company_transfer'
          ELSE ISNULL(withdrawal_sub_type, 'other')
        END AS sub_type,
        ISNULL(SUM(amount), 0) AS total_amount
      FROM transactions
      WHERE type IN ('withdrawal', 'company_transfer')
        AND (status IN ('approved', 'disbursed') OR status IS NULL)
        AND date >= DATEADD(month, DATEDIFF(month, 0, GETDATE()), 0)
      GROUP BY CASE 
        WHEN type = 'company_transfer' AND withdrawal_sub_type IS NULL THEN 'company_transfer'
        ELSE ISNULL(withdrawal_sub_type, 'other')
      END
      ORDER BY total_amount DESC
    `);

    // 3. Top Representative by Deposits (Current Month)
    const topRepRes = await pool.request().query(`
      SELECT TOP 1 
        r.name AS rep_name, r.code AS rep_code,
        SUM(t.amount) AS total_deposited
      FROM transactions t
      JOIN representatives r ON t.rep_id = r.id
      WHERE t.type = 'deposit' AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL)
        AND t.date >= DATEADD(month, DATEDIFF(month, 0, GETDATE()), 0)
      GROUP BY r.name, r.code
      ORDER BY total_deposited DESC
    `);

    // 4. Top Car Expense (Current Month - aggregated separately to avoid Cartesian product)
    const topCarRes = await pool.request().query(`
      SELECT TOP 1 
        c.plate_number, c.driver_name,
        (ISNULL(f.fuel_total, 0) + ISNULL(m.maint_total, 0)) AS total_expense
      FROM cars c
      OUTER APPLY (
        SELECT ISNULL(SUM(fl.total_cost), 0) AS fuel_total
        FROM car_fuel_logs fl
        WHERE fl.car_id = c.id AND fl.date >= DATEADD(month, DATEDIFF(month, 0, GETDATE()), 0)
      ) f
      OUTER APPLY (
        SELECT ISNULL(SUM(ml.cost), 0) AS maint_total
        FROM car_maintenance_logs ml
        WHERE ml.car_id = c.id AND ml.date >= DATEADD(month, DATEDIFF(month, 0, GETDATE()), 0)
      ) m
      WHERE (ISNULL(f.fuel_total, 0) + ISNULL(m.maint_total, 0)) > 0
      ORDER BY total_expense DESC
    `);

    // 5. Average Daily Expense & Active Days (Current Month)
    const avgExpenseRes = await pool.request().query(`
      SELECT 
        COUNT(DISTINCT CONVERT(VARCHAR(10), date, 120)) AS active_days,
        ISNULL(SUM(amount), 0) AS total_withdrawals
      FROM transactions
      WHERE type IN ('withdrawal', 'company_transfer')
        AND (status IN ('approved', 'disbursed') OR status IS NULL)
        AND date >= DATEADD(month, DATEDIFF(month, 0, GETDATE()), 0)
    `);

    const activeDays = Number(avgExpenseRes.recordset[0]?.active_days) || 0;
    const totalMonthWithdrawals = Number(avgExpenseRes.recordset[0]?.total_withdrawals) || 0;
    const avgDailyExpense = Math.round(totalMonthWithdrawals / Math.max(activeDays, 1));

    res.json({
      monthlyFlow: dailyFlowRes.recordset,
      expensesByCategory: expensesCatRes.recordset,
      topRep: topRepRes.recordset[0] || null,
      topCar: topCarRes.recordset[0] || null,
      avgDailyExpense,
      activeDays,
      totalMonthWithdrawals
    });
  } catch (error) {
    console.error('Error fetching analytics:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب تحليلات النظام' });
  }
});

// GET /api/audit-logs - User Action Audit Logs
app.get('/api/audit-logs', async (req, res) => {
  try {
    const pool = getPool();
    let result = await pool.request().query(`
      SELECT TOP 100 id, user_id, user_name, user_role, action, entity_type, entity_id, details, created_at
      FROM audit_logs
      ORDER BY created_at DESC
    `);

    // If empty, auto-populate audit_logs from existing transactions as initial history
    if (result.recordset.length === 0) {
      const txs = await pool.request().query(`
        SELECT TOP 100 t.id, t.type, t.payment_method, t.amount, t.date, t.notes, t.status, t.withdrawal_sub_type,
               r.name AS rep_name, b.name AS bank_name, u.username AS creator_name
        FROM transactions t
        LEFT JOIN representatives r ON t.rep_id = r.id
        LEFT JOIN banks b ON t.bank_id = b.id
        LEFT JOIN users u ON t.created_by = u.id
        ORDER BY t.date DESC
      `);

      for (const tx of txs.recordset) {
        const actionName = tx.type === 'deposit' ? 'إيداع نقدية (وارد)'
          : tx.type === 'withdrawal' ? 'صرف نقدية (منصرف)'
            : tx.type === 'company_transfer' ? 'تحويل شركة'
              : 'تسوية فئات (فك)';

        const details = [
          `المبلغ: ${Number(tx.amount).toLocaleString('ar-EG')} ج.م`,
          tx.rep_name ? `المندوب: ${tx.rep_name}` : '',
          tx.bank_name ? `البنك: ${tx.bank_name}` : '',
          tx.withdrawal_sub_type ? `البند: ${tx.withdrawal_sub_type}` : '',
          tx.notes ? `ملاحظات: ${tx.notes}` : ''
        ].filter(Boolean).join(' | ');

        await pool.request()
          .input('userName', sql.NVarChar, tx.creator_name || 'أمين الخزينة')
          .input('userRole', sql.VarChar, 'accountant')
          .input('action', sql.NVarChar, actionName)
          .input('entityType', sql.NVarChar, 'transaction')
          .input('entityId', sql.Int, tx.id)
          .input('details', sql.NVarChar, details)
          .input('createdAt', sql.DateTime, tx.date)
          .query(`
            INSERT INTO audit_logs (user_name, user_role, action, entity_type, entity_id, details, created_at)
            VALUES (@userName, @userRole, @action, @entityType, @entityId, @details, @createdAt)
          `);
      }

      // Re-fetch after populating
      result = await pool.request().query(`
        SELECT TOP 100 id, user_id, user_name, user_role, action, entity_type, entity_id, details, created_at
        FROM audit_logs
        ORDER BY created_at DESC
      `);
    }

    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching audit logs:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب سجل الحركة والتدقيق' });
  }
});

// ==========================================================================
// LOANS & INSTALLMENTS API ROUTES
// ==========================================================================

// Helper function to seed initial 12 loans from image if DB is empty
async function seedInitialLoans() {
  try {
    const pool = getPool();

    const countRes = await pool.request().query('SELECT COUNT(*) AS total FROM loans');
    if (countRes.recordset[0].total > 0) return;

    console.log('Seeding initial 12 loans...');
    const loansToSeed = [
      {
        title: 'ابوظبي الاسلامي',
        loan_type: 'bank_loan',
        entity_name: 'ابوظبي الاسلامي',
        account_number: '100000861748',
        account_holder_name: 'ابراهيم',
        total_amount: 632640,
        paid_amount: 0,
        installment_amount: 10600,
        total_installments: 60,
        start_date: '2023-12-01',
        interest_rate: 16.40,
        due_day_text: '5 من كل شهر'
      },
      {
        title: 'ابو ظبي فاب مصر',
        loan_type: 'bank_loan',
        entity_name: 'ابو ظبي فاب مصر',
        account_number: '00-8190530001',
        account_holder_name: 'ابراهيم',
        total_amount: 2312640,
        paid_amount: 0,
        installment_amount: 32300,
        total_installments: 72,
        start_date: '2024-01-15',
        interest_rate: null,
        due_day_text: '15 من كل شهر'
      },
      {
        title: 'ابو ظبي فاب مصر (سامة)',
        loan_type: 'bank_loan',
        entity_name: 'ابو ظبي فاب مصر',
        account_number: '00/8238040001',
        account_holder_name: 'اسامه',
        total_amount: 2056500,
        paid_amount: 0,
        installment_amount: 34300,
        total_installments: 60,
        start_date: '2024-01-15',
        interest_rate: null,
        due_day_text: '15 من كل شهر'
      },
      {
        title: 'بنك siab',
        loan_type: 'bank_loan',
        entity_name: 'بنك siab',
        account_number: '4120149908110040',
        account_holder_name: 'ابراهيم',
        total_amount: 2233600,
        paid_amount: 0,
        installment_amount: 31000,
        total_installments: 72,
        start_date: '2025-04-15',
        interest_rate: null,
        due_day_text: '15 من كل شهر'
      },
      {
        title: 'ابوظبي فاب مصر شهاده',
        loan_type: 'bank_loan',
        entity_name: 'ابوظبي فاب مصر شهاده',
        account_number: '',
        account_holder_name: 'ابراهيم',
        total_amount: 1000000,
        paid_amount: 0,
        installment_amount: 50000,
        total_installments: 20,
        start_date: '2025-01-15',
        interest_rate: null,
        due_day_text: '15 من كل شهر'
      },
      {
        title: 'بنك القاهره',
        loan_type: 'bank_loan',
        entity_name: 'بنك القاهره',
        account_number: '0-1954090476542',
        account_holder_name: 'ابراهيم',
        total_amount: 1392000,
        paid_amount: 0,
        installment_amount: 29000,
        total_installments: 48,
        start_date: '2025-01-03',
        interest_rate: null,
        due_day_text: '3 من كل شهر'
      },
      {
        title: 'السيارات QNB',
        loan_type: 'car_installment',
        entity_name: 'السيارات QNB',
        account_number: '',
        account_holder_name: 'ابراهيم',
        total_amount: 4000000,
        paid_amount: 0,
        installment_amount: 69000,
        total_installments: 58,
        start_date: '2025-01-22',
        interest_rate: null,
        due_day_text: '22 شهريا'
      },
      {
        title: 'بنك الاسكان والتعمير',
        loan_type: 'bank_loan',
        entity_name: 'بنك الاسكان والتعمير',
        account_number: '0-240001398255',
        account_holder_name: 'ابراهيم',
        total_amount: 1000000,
        paid_amount: 0,
        installment_amount: 35000,
        total_installments: 60,
        start_date: '2025-04-13',
        interest_rate: null,
        due_day_text: '13 من كل شهر'
      },
      {
        title: 'بنك siab جديد',
        loan_type: 'bank_loan',
        entity_name: 'بنك siab جديد',
        account_number: '4120149908110040',
        account_holder_name: 'ابراهيم',
        total_amount: 1000000,
        paid_amount: 0,
        installment_amount: 36230,
        total_installments: 48,
        start_date: '2025-11-01',
        interest_rate: null,
        due_day_text: '1 من كل شهر'
      },
      {
        title: 'فاب مصر',
        loan_type: 'bank_loan',
        entity_name: 'فاب مصر',
        account_number: '',
        account_holder_name: 'ابراهيم',
        total_amount: 445000,
        paid_amount: 0,
        installment_amount: 11233,
        total_installments: 40,
        start_date: '2025-01-05',
        interest_rate: null,
        due_day_text: '5 من كل شهر'
      },
      {
        title: 'بنك المصري لتنمية الصادرات',
        loan_type: 'bank_loan',
        entity_name: 'بنك المصري لتنمية الصادرات',
        account_number: '203042138133260-1',
        account_holder_name: 'ابراهيم',
        total_amount: 1680000,
        paid_amount: 0,
        installment_amount: 49000,
        total_installments: 60,
        start_date: '2026-01-17',
        interest_rate: 15.00,
        due_day_text: 'من كل شهر 17'
      },
      {
        title: 'كريدي اجريكول',
        loan_type: 'bank_loan',
        entity_name: 'كريدي اجريكول',
        account_number: '11088180879448',
        account_holder_name: 'ابراهيم',
        total_amount: 1500000,
        paid_amount: 0,
        installment_amount: 50300,
        total_installments: 48,
        start_date: '2026-04-03',
        interest_rate: 15.00,
        due_day_text: 'من كل شهر 3'
      }
    ];

    for (const item of loansToSeed) {
      const loanRes = await pool.request()
        .input('title', sql.NVarChar, item.title)
        .input('loan_type', sql.NVarChar, item.loan_type)
        .input('entity_name', sql.NVarChar, item.entity_name)
        .input('account_number', sql.NVarChar, item.account_number || null)
        .input('account_holder_name', sql.NVarChar, item.account_holder_name || null)
        .input('total_amount', sql.Decimal(18, 2), item.total_amount)
        .input('installment_amount', sql.Decimal(18, 2), item.installment_amount)
        .input('total_installments', sql.Int, item.total_installments)
        .input('start_date', sql.Date, item.start_date)
        .input('interest_rate', sql.Decimal(5, 2), item.interest_rate || null)
        .input('due_day_text', sql.NVarChar, item.due_day_text || null)
        .input('frequency', sql.NVarChar, 'monthly')
        .query(`
          INSERT INTO loans (title, loan_type, entity_name, account_number, account_holder_name, total_amount, installment_amount, total_installments, start_date, interest_rate, due_day_text, frequency)
          OUTPUT INSERTED.id
          VALUES (@title, @loan_type, @entity_name, @account_number, @account_holder_name, @total_amount, @installment_amount, @total_installments, @start_date, @interest_rate, @due_day_text, @frequency)
        `);

      const loanId = loanRes.recordset[0].id;
      const startDateObj = new Date(item.start_date);

      for (let i = 1; i <= item.total_installments; i++) {
        const dueDate = new Date(startDateObj);
        dueDate.setMonth(dueDate.getMonth() + (i - 1));
        const dueDateStr = dueDate.toISOString().split('T')[0];

        await pool.request()
          .input('loanId', sql.Int, loanId)
          .input('instNum', sql.Int, i)
          .input('dueDate', sql.Date, dueDateStr)
          .input('amount', sql.Decimal(18, 2), item.installment_amount)
          .query(`
            INSERT INTO loan_installments (loan_id, installment_number, due_date, amount, status, paid_amount, paid_date, payment_method)
            VALUES (@loanId, @instNum, @dueDate, @amount, 'pending', 0, NULL, NULL)
          `);
      }
    }

    console.log('Finished seeding 12 initial loans starting with 0 paid amount!');
  } catch (err) {
    console.error('Error seeding initial loans:', err);
  }
}

// GET /api/loans - List all loans with progress and due stats
app.get('/api/loans', async (req, res) => {
  try {
    const pool = getPool();
    await seedInitialLoans();

    const loansRes = await pool.request().query(`
      SELECT 
        l.*,
        b.name AS bank_name,
        c.plate_number AS car_plate, c.driver_name AS car_driver,
        (SELECT COUNT(*) FROM loan_installments WHERE loan_id = l.id AND status = 'paid') AS paid_installments,
        (SELECT ISNULL(SUM(paid_amount), 0) FROM loan_installments WHERE loan_id = l.id AND status = 'paid') AS total_paid_amount,
        (SELECT TOP 1 due_date FROM loan_installments WHERE loan_id = l.id AND status = 'pending' ORDER BY installment_number ASC) AS next_due_date,
        (SELECT TOP 1 DATEDIFF(day, CAST(GETDATE() AS DATE), due_date) FROM loan_installments WHERE loan_id = l.id AND status = 'pending' ORDER BY installment_number ASC) AS next_due_days,
        (SELECT COUNT(*) FROM loan_installments WHERE loan_id = l.id AND status = 'pending' AND due_date <= GETDATE()) AS overdue_installments,
        (SELECT COUNT(*) FROM loan_installments WHERE loan_id = l.id AND status = 'pending' AND due_date BETWEEN GETDATE() AND DATEADD(day, 14, GETDATE())) AS upcoming_installments
      FROM loans l
      LEFT JOIN banks b ON l.bank_id = b.id
      LEFT JOIN cars c ON l.car_id = c.id
      ORDER BY l.id ASC
    `);

    const dueAlertsRes = await pool.request().query(`
      SELECT 
        i.id AS installment_id, i.installment_number, i.due_date, i.amount, i.status AS installment_status,
        DATEDIFF(day, CAST(GETDATE() AS DATE), i.due_date) AS days_until_due,
        l.id AS loan_id, l.title AS loan_title, l.loan_type, l.entity_name, l.due_day_text, l.due_day
      FROM loan_installments i
      JOIN loans l ON i.loan_id = l.id
      WHERE i.status = 'pending' AND i.due_date <= DATEADD(day, 14, GETDATE())
      ORDER BY i.due_date ASC
    `);

    res.json({
      loans: loansRes.recordset,
      dueAlerts: dueAlertsRes.recordset
    });
  } catch (error) {
    console.error('Error fetching loans:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب بيانات القروض والأقساط' });
  }
});

// POST /api/loans - Add new loan and auto-generate installments schedule
app.post('/api/loans', async (req, res) => {
  const { title, loan_type, entity_name, account_number, account_holder_name, bank_id, car_id, total_amount, installment_amount, total_installments, start_date, interest_rate, due_day, due_day_text, frequency, notes, initial_paid_amount } = req.body;

  if (!title || !loan_type || !entity_name || !total_amount || !installment_amount || !total_installments || !start_date) {
    return res.status(400).json({ error: 'يرجى إكمال جميع البيانات المطلوبة للقرض' });
  }

  try {
    const pool = getPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      const startDateObj = new Date(start_date);
      let targetDueDay = parseInt(due_day, 10);
      if (isNaN(targetDueDay) || targetDueDay < 1 || targetDueDay > 31) {
        const match = due_day_text ? due_day_text.match(/\d+/) : null;
        targetDueDay = match ? parseInt(match[0], 10) : startDateObj.getDate();
      }
      const formattedDueDayText = due_day_text || `يوم ${targetDueDay} من كل شهر`;

      const loanReq = transaction.request()
        .input('title', sql.NVarChar, title)
        .input('loan_type', sql.NVarChar, loan_type)
        .input('entity_name', sql.NVarChar, entity_name)
        .input('account_number', sql.NVarChar, account_number || null)
        .input('account_holder_name', sql.NVarChar, account_holder_name || null)
        .input('bank_id', sql.Int, bank_id || null)
        .input('car_id', sql.Int, car_id || null)
        .input('total_amount', sql.Decimal(18, 2), total_amount)
        .input('installment_amount', sql.Decimal(18, 2), installment_amount)
        .input('total_installments', sql.Int, total_installments)
        .input('start_date', sql.Date, start_date)
        .input('interest_rate', sql.Decimal(5, 2), interest_rate ? parseFloat(interest_rate) : null)
        .input('due_day', sql.Int, targetDueDay)
        .input('due_day_text', sql.NVarChar, formattedDueDayText)
        .input('frequency', sql.NVarChar, frequency || 'monthly')
        .input('notes', sql.NVarChar, notes || null);

      const loanResult = await loanReq.query(`
        INSERT INTO loans (title, loan_type, entity_name, account_number, account_holder_name, bank_id, car_id, total_amount, installment_amount, total_installments, start_date, interest_rate, due_day, due_day_text, frequency, notes)
        OUTPUT INSERTED.id
        VALUES (@title, @loan_type, @entity_name, @account_number, @account_holder_name, @bank_id, @car_id, @total_amount, @installment_amount, @total_installments, @start_date, @interest_rate, @due_day, @due_day_text, @frequency, @notes)
      `);

      const loanId = loanResult.recordset[0].id;
      let remainingPaidToDistribute = parseFloat(initial_paid_amount) || 0;
      const instAmt = parseFloat(installment_amount);

      // Auto-generate installments schedule based on exact due_day
      for (let i = 1; i <= total_installments; i++) {
        const dueDate = new Date(startDateObj);
        if (frequency === 'weekly') {
          dueDate.setDate(dueDate.getDate() + (i - 1) * 7);
        } else if (frequency === 'quarterly') {
          dueDate.setMonth(dueDate.getMonth() + (i - 1) * 3);
          const year = dueDate.getFullYear();
          const month = dueDate.getMonth();
          const daysInMonth = new Date(year, month + 1, 0).getDate();
          dueDate.setDate(Math.min(targetDueDay, daysInMonth));
        } else {
          dueDate.setMonth(dueDate.getMonth() + (i - 1));
          const year = dueDate.getFullYear();
          const month = dueDate.getMonth();
          const daysInMonth = new Date(year, month + 1, 0).getDate();
          dueDate.setDate(Math.min(targetDueDay, daysInMonth));
        }

        const dueDateStr = dueDate.toISOString().split('T')[0];

        let instPaid = 0;
        let status = 'pending';
        let paidDate = null;

        if (remainingPaidToDistribute > 0) {
          instPaid = Math.min(remainingPaidToDistribute, instAmt);
          remainingPaidToDistribute -= instPaid;
          status = 'paid';
          paidDate = startDateStr;
        }

        await transaction.request()
          .input('loanId', sql.Int, loanId)
          .input('instNum', sql.Int, i)
          .input('dueDate', sql.Date, dueDateStr)
          .input('amount', sql.Decimal(18, 2), installment_amount)
          .input('paidAmount', sql.Decimal(18, 2), instPaid)
          .input('status', sql.NVarChar, status)
          .input('paidDate', sql.Date, paidDate)
          .query(`
            INSERT INTO loan_installments (loan_id, installment_number, due_date, amount, paid_amount, status, paid_date, payment_method)
            VALUES (@loanId, @instNum, @dueDate, @amount, @paidAmount, @status, @paidDate, CASE WHEN @status = 'paid' THEN 'external' ELSE NULL END)
          `);
      }

      await transaction.commit();
      logAuditLog(req, 'إضافة قرض / التزام جديد', 'loan', loanId, { title, total_amount, total_installments, initial_paid_amount });

      res.status(201).json({ message: 'تم إضافة القرض وتوليد جدول الأقساط بنجاح', loanId });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error creating loan:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء إضافة القرض وجدولة الأقساط' });
  }
});

// GET /api/loans/:id/installments - Get all installments for a loan
app.get('/api/loans/:id/installments', async (req, res) => {
  const loanId = req.params.id;
  try {
    const pool = getPool();
    const result = await pool.request()
      .input('loanId', sql.Int, loanId)
      .query(`
        SELECT i.*, b.name AS bank_name
        FROM loan_installments i
        LEFT JOIN banks b ON i.bank_id = b.id
        WHERE i.loan_id = @loanId
        ORDER BY i.installment_number ASC
      `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching loan installments:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب جدول أقساط القرض' });
  }
});

// POST /api/loans/installments/:id/pay - Mark installment as paid (with cash, bank, or external options)
app.post('/api/loans/installments/:id/pay', async (req, res) => {
  const installmentId = req.params.id;
  const { payment_method = 'external', bank_id = null, notes = null } = req.body;
  const userId = req.headers['x-user-id'] || null;

  try {
    const pool = getPool();
    const instRes = await pool.request()
      .input('instId', sql.Int, installmentId)
      .query(`
        SELECT i.*, l.title AS loan_title, l.entity_name
        FROM loan_installments i
        JOIN loans l ON i.loan_id = l.id
        WHERE i.id = @instId
      `);

    if (instRes.recordset.length === 0) {
      return res.status(404).json({ error: 'القسط غير موجود' });
    }

    const inst = instRes.recordset[0];
    if (inst.status === 'paid') {
      return res.status(400).json({ error: 'هذا القسط مسدد بالفعل مسبقاً' });
    }

    let createdTransactionId = null;
    const instAmount = Number(inst.amount);
    const txNotes = notes
      ? `سداد قسط قرض: ${inst.loan_title} (قسط #${inst.installment_number}) - ${notes}`
      : `سداد قسط قرض: ${inst.loan_title} (قسط #${inst.installment_number})`;

    if (payment_method === 'cash') {
      // 1. Check Cash Safe Balance
      const currentSafeBalance = await getSafeCashBalance(pool);
      if (currentSafeBalance < instAmount) {
        return res.status(400).json({
          error: `رصيد الخزينة الرئيسية غير كافٍ لسداد القسط. الرصيد الحالي: ${currentSafeBalance.toLocaleString('ar-EG')} ج.م`
        });
      }

      // Insert Safe Cash Withdrawal Transaction
      const txRes = await pool.request()
        .input('type', sql.VarChar, 'withdrawal')
        .input('paymentMethod', sql.VarChar, 'cash')
        .input('subType', sql.NVarChar, 'loan')
        .input('amount', sql.Decimal(18, 2), instAmount)
        .input('notes', sql.NVarChar, txNotes)
        .input('status', sql.VarChar, 'disbursed')
        .input('createdBy', sql.Int, userId)
        .query(`
          INSERT INTO transactions (type, payment_method, withdrawal_sub_type, amount, date, notes, status, created_by)
          OUTPUT INSERTED.id
          VALUES (@type, @paymentMethod, @subType, @amount, GETDATE(), @notes, @status, @createdBy)
        `);

      createdTransactionId = txRes.recordset[0].id;
    } else if (payment_method === 'bank') {
      // 2. Check Bank Account Selection and Balance
      if (!bank_id) {
        return res.status(400).json({ error: 'يرجى تحديد الحساب البنكي المراد الخصم منه' });
      }

      const bankCheck = await pool.request()
        .input('bankId', sql.Int, bank_id)
        .query(`SELECT * FROM banks WHERE id = @bankId`);

      if (bankCheck.recordset.length === 0) {
        return res.status(404).json({ error: 'الحساب البنكي المحدد غير موجود' });
      }

      // Insert Bank Withdrawal Transaction
      const txRes = await pool.request()
        .input('bankId', sql.Int, bank_id)
        .input('type', sql.VarChar, 'withdrawal')
        .input('paymentMethod', sql.VarChar, 'bank')
        .input('subType', sql.NVarChar, 'loan')
        .input('amount', sql.Decimal(18, 2), instAmount)
        .input('notes', sql.NVarChar, txNotes)
        .input('status', sql.VarChar, 'disbursed')
        .input('createdBy', sql.Int, userId)
        .query(`
          INSERT INTO transactions (bank_id, type, payment_method, withdrawal_sub_type, amount, date, notes, status, created_by)
          OUTPUT INSERTED.id
          VALUES (@bankId, @type, @paymentMethod, @subType, @amount, GETDATE(), @notes, @status, @createdBy)
        `);

      createdTransactionId = txRes.recordset[0].id;
    }

    // Update loan_installment status to paid with full payment details
    await pool.request()
      .input('instId', sql.Int, installmentId)
      .input('paidAmount', sql.Decimal(18, 2), instAmount)
      .input('paymentMethod', sql.NVarChar, payment_method)
      .input('bankId', sql.Int, payment_method === 'bank' ? bank_id : null)
      .input('txId', sql.Int, createdTransactionId)
      .input('notes', sql.NVarChar, notes || null)
      .query(`
        UPDATE loan_installments
        SET status = 'paid',
            paid_amount = @paidAmount,
            paid_date = GETDATE(),
            payment_method = @paymentMethod,
            bank_id = @bankId,
            transaction_id = @txId,
            notes = @notes
        WHERE id = @instId
      `);

    // Check if all installments for this loan are paid -> mark loan as completed
    const checkPendingRes = await pool.request()
      .input('loanId', sql.Int, inst.loan_id)
      .query(`SELECT COUNT(*) AS pending_count FROM loan_installments WHERE loan_id = @loanId AND status = 'pending'`);

    if (checkPendingRes.recordset[0].pending_count === 0) {
      await pool.request()
        .input('loanId', sql.Int, inst.loan_id)
        .query(`UPDATE loans SET status = 'completed' WHERE id = @loanId`);
    }

    logAuditLog(req, 'تسجيل سداد قسط قرض', 'loan_installment', parseInt(installmentId), { loan_title: inst.loan_title, amount: instAmount, payment_method });

    res.json({
      message: payment_method === 'cash'
        ? 'تم تسجيل السداد بنجاح وخصم قيمة القسط من الخزينة الرئيسية'
        : payment_method === 'bank'
          ? 'تم تسجيل السداد بنجاح وخصم قيمة القسط من الحساب البنكي'
          : 'تم تسجيل السداد بنجاح كإشعارات ومتابعة فقط (بدون خصم من الخزينة أو البنوك)',
      transactionId: createdTransactionId
    });
  } catch (error) {
    console.error('Error paying installment:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تسجيل سداد القسط' });
  }
});

// PUT /api/loans/:id - Update an existing loan
app.put('/api/loans/:id', async (req, res) => {
  const loanId = req.params.id;
  const {
    title,
    loan_type,
    entity_name,
    account_number,
    account_holder_name,
    bank_id,
    car_id,
    total_amount,
    installment_amount,
    total_installments,
    start_date,
    interest_rate,
    due_day,
    due_day_text,
    frequency,
    notes
  } = req.body;

  if (!title || !loan_type || !entity_name || !total_amount || !installment_amount || !total_installments || !start_date) {
    return res.status(400).json({ error: 'يرجى إكمال جميع البيانات المطلوبة للقرض' });
  }

  try {
    const pool = getPool();

    const existingLoanRes = await pool.request()
      .input('loanId', sql.Int, loanId)
      .query('SELECT * FROM loans WHERE id = @loanId');

    if (existingLoanRes.recordset.length === 0) {
      return res.status(404).json({ error: 'القرض غير موجود' });
    }

    const currentLoan = existingLoanRes.recordset[0];
    const startDateObj = new Date(start_date);
    let targetDueDay = parseInt(due_day, 10);
    if (isNaN(targetDueDay) || targetDueDay < 1 || targetDueDay > 31) {
      const match = due_day_text ? due_day_text.match(/\d+/) : null;
      targetDueDay = match ? parseInt(match[0], 10) : startDateObj.getDate();
    }
    const formattedDueDayText = due_day_text || `يوم ${targetDueDay} من كل شهر`;

    await pool.request()
      .input('loanId', sql.Int, loanId)
      .input('title', sql.NVarChar, title)
      .input('loan_type', sql.NVarChar, loan_type)
      .input('entity_name', sql.NVarChar, entity_name)
      .input('account_number', sql.NVarChar, account_number || null)
      .input('account_holder_name', sql.NVarChar, account_holder_name || null)
      .input('bank_id', sql.Int, bank_id || null)
      .input('car_id', sql.Int, car_id || null)
      .input('total_amount', sql.Decimal(18, 2), total_amount)
      .input('installment_amount', sql.Decimal(18, 2), installment_amount)
      .input('total_installments', sql.Int, total_installments)
      .input('start_date', sql.Date, start_date)
      .input('interest_rate', sql.Decimal(5, 2), interest_rate ? parseFloat(interest_rate) : null)
      .input('due_day', sql.Int, targetDueDay)
      .input('due_day_text', sql.NVarChar, formattedDueDayText)
      .input('frequency', sql.NVarChar, frequency || 'monthly')
      .input('notes', sql.NVarChar, notes || null)
      .query(`
        UPDATE loans
        SET title = @title,
            loan_type = @loan_type,
            entity_name = @entity_name,
            account_number = @account_number,
            account_holder_name = @account_holder_name,
            bank_id = @bank_id,
            car_id = @car_id,
            total_amount = @total_amount,
            installment_amount = @installment_amount,
            total_installments = @total_installments,
            start_date = @start_date,
            interest_rate = @interest_rate,
            due_day = @due_day,
            due_day_text = @due_day_text,
            frequency = @frequency,
            notes = @notes
        WHERE id = @loanId
      `);

    // Update amount for pending installments if installment_amount changed
    if (Number(currentLoan.installment_amount) !== Number(installment_amount)) {
      await pool.request()
        .input('loanId', sql.Int, loanId)
        .input('newAmount', sql.Decimal(18, 2), installment_amount)
        .query(`
          UPDATE loan_installments
          SET amount = @newAmount
          WHERE loan_id = @loanId AND status = 'pending'
        `);
    }

    logAuditLog(req, 'تعديل بيانات قرض أو التزام', 'loan', parseInt(loanId), { title, total_amount });
    res.json({ message: 'تم تحديث بيانات القرض بنجاح' });
  } catch (error) {
    console.error('Error updating loan:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تعديل بيانات القرض' });
  }
});

// DELETE /api/loans/:id - Delete/Cancel a loan
app.delete('/api/loans/:id', async (req, res) => {
  const loanId = req.params.id;
  try {
    const pool = getPool();
    await pool.request()
      .input('loanId', sql.Int, loanId)
      .query('DELETE FROM loans WHERE id = @loanId');

    logAuditLog(req, 'حذف / إلغاء قرض أو التزام', 'loan', parseInt(loanId));
    res.json({ message: 'تم حذف القرض والأقساط التابعة له بنجاح' });
  } catch (error) {
    console.error('Error deleting loan:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حذف القرض' });
  }
});

// 1. GET /api/dashboard
app.get('/api/dashboard', async (req, res) => {
  const userRole = req.headers['x-user-role'];
  const userAgencyId = parseInt(req.headers['x-user-agency-id']);

  try {
    const pool = getPool();

    // Helper to generate a pool request with agencyId parameter if user is an accountant
    const createFilteredRequest = () => {
      const r = pool.request();
      if (userRole === 'accountant' && !isNaN(userAgencyId)) {
        r.input('agencyId', sql.Int, userAgencyId);
      }
      return r;
    };

    let agencyJoin = ' LEFT JOIN representatives r ON t.rep_id = r.id ';
    let agencyFilter = '';

    if (userRole === 'accountant' && !isNaN(userAgencyId)) {
      agencyFilter = ' AND (r.agency_id = @agencyId OR t.agency_id = @agencyId) ';
    }

    // Cash deposits only (enter the physical safe)
    const cashDepositsResult = await createFilteredRequest().query(`
      SELECT ISNULL(SUM(t.amount), 0) AS total 
      FROM transactions t
      ${agencyJoin}
      WHERE t.type = 'deposit' AND (t.payment_method = 'cash' OR t.payment_method IS NULL)
        AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL)
        ${agencyFilter}
    `);

    // Bank transfer deposits only (cash transfers going directly to bank)
    const bankTransferResult = await createFilteredRequest().query(`
      SELECT ISNULL(SUM(t.amount), 0) AS total 
      FROM transactions t
      ${agencyJoin}
      WHERE t.type = 'deposit' AND t.payment_method = 'bank_transfer'
        AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL)
        ${agencyFilter}
    `);

    // Total withdrawals (from physical safe) including cash company transfers (excluding direct bank expenses)
    const withdrawalsResult = await createFilteredRequest().query(`
      SELECT ISNULL(SUM(t.amount), 0) AS total 
      FROM transactions t
      ${agencyJoin}
      WHERE (
        (t.type = 'withdrawal' AND (t.bank_id IS NULL OR t.payment_method = 'cash' OR t.payment_method IS NULL OR t.withdrawal_sub_type = 'bank_deposit') AND (t.status = 'disbursed' OR t.status IS NULL))
        OR
        (t.type = 'company_transfer' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND (t.status = 'approved' OR t.status IS NULL))
      )
      ${agencyFilter}
    `);

    const { safeInitialBalance, initialDenoms, safeInitialBalanceSet } = await getSafeInitialData(pool);

    const cashDeposits = Number(cashDepositsResult.recordset[0].total);
    const bankTransferTotal = Number(bankTransferResult.recordset[0].total);
    const totalWithdrawals = Number(withdrawalsResult.recordset[0].total);
    const totalDeposits = cashDeposits + bankTransferTotal;
    const cashSafeBalance = safeInitialBalance + cashDeposits - totalWithdrawals;

    // Reps count
    let repsQuery = 'SELECT COUNT(*) AS count FROM representatives';
    if (userRole === 'accountant' && !isNaN(userAgencyId)) {
      repsQuery = 'SELECT COUNT(*) AS count FROM representatives WHERE agency_id = @agencyId';
    }
    const repsCountResult = await createFilteredRequest().query(repsQuery);

    // Recent transactions (top 10)
    const recentTxResult = await createFilteredRequest().query(`
      SELECT TOP 10 
        t.id, t.rep_id, t.bank_id, t.company_id, t.type, t.payment_method, t.amount, t.date, t.notes, t.receipt_image, t.withdrawal_sub_type, t.status,
        t.denom_200, t.denom_100, t.denom_50, t.denom_20, t.denom_10, t.denom_5, t.denom_1,
        r.name AS rep_name, r.code AS rep_code,
        b.name AS bank_name, b.code AS bank_code,
        c.name AS company_name, c.code AS company_code,
        a.name AS agency_name, a.code AS agency_code,
        s.name AS supervisor_name, s.code AS supervisor_code,
        u.username AS creator_name, u2.username AS approver_name
      FROM transactions t
      LEFT JOIN representatives r ON t.rep_id = r.id
      LEFT JOIN banks b ON t.bank_id = b.id
      LEFT JOIN companies c ON t.company_id = c.id
      LEFT JOIN agencies a ON (r.agency_id = a.id OR t.agency_id = a.id)
      LEFT JOIN supervisors s ON r.supervisor_id = s.id
      LEFT JOIN users u ON t.created_by = u.id
      LEFT JOIN users u2 ON t.approved_by = u2.id
      WHERE (t.status IS NULL OR t.status != 'rejected') ${agencyFilter}
      ORDER BY t.date DESC
    `);

    // Safe Denominations Breakdown
    const denomsResult = await createFilteredRequest().query(`
      SELECT 
        ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_200 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_200 ELSE t.denom_200 END), 0) AS denom_200,
        ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_100 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_100 ELSE t.denom_100 END), 0) AS denom_100,
        ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_50 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_50 ELSE t.denom_50 END), 0) AS denom_50,
        ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_20 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_20 ELSE t.denom_20 END), 0) AS denom_20,
        ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_10 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_10 ELSE t.denom_10 END), 0) AS denom_10,
        ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_5 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_5 ELSE t.denom_5 END), 0) AS denom_5,
        ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_1 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_1 ELSE t.denom_1 END), 0) AS denom_1
      FROM transactions t
      ${agencyJoin}
      WHERE (
        (t.type = 'deposit' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
        OR 
        (t.type = 'withdrawal' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND (t.status = 'disbursed' OR t.status IS NULL))
        OR
        (t.type = 'company_transfer' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
        OR
        (t.type = 'exchange' AND (t.status = 'approved' OR t.status IS NULL))
      )
      ${agencyFilter}
    `);

    // حساب الفئات النقدية الفعلية بالخزينة من مجموع الحركات + الفئات الافتتاحية إن وجدت
    const safeDenominations = {
      denom_200: Math.max(0, (Number(denomsResult.recordset[0].denom_200) || 0) + (initialDenoms?.denom_200 || 0)),
      denom_100: Math.max(0, (Number(denomsResult.recordset[0].denom_100) || 0) + (initialDenoms?.denom_100 || 0)),
      denom_50: Math.max(0, (Number(denomsResult.recordset[0].denom_50) || 0) + (initialDenoms?.denom_50 || 0)),
      denom_20: Math.max(0, (Number(denomsResult.recordset[0].denom_20) || 0) + (initialDenoms?.denom_20 || 0)),
      denom_10: Math.max(0, (Number(denomsResult.recordset[0].denom_10) || 0) + (initialDenoms?.denom_10 || 0)),
      denom_5: Math.max(0, (Number(denomsResult.recordset[0].denom_5) || 0) + (initialDenoms?.denom_5 || 0)),
      denom_1: Math.max(0, (Number(denomsResult.recordset[0].denom_1) || 0) + (initialDenoms?.denom_1 || 0)),
    };

    const physicalDenomSum =
      (safeDenominations.denom_200 * 200) +
      (safeDenominations.denom_100 * 100) +
      (safeDenominations.denom_50 * 50) +
      (safeDenominations.denom_20 * 20) +
      (safeDenominations.denom_10 * 10) +
      (safeDenominations.denom_5 * 5) +
      (safeDenominations.denom_1 * 1);

    const netTransactionBalance = cashDeposits - totalWithdrawals;
    const auditDiscrepancy = cashSafeBalance - physicalDenomSum;
    const isAuditMatched = Math.abs(auditDiscrepancy) < 0.01;

    res.json({
      summary: {
        totalDeposits,
        cashDeposits,
        bankTransferTotal,
        totalWithdrawals,
        cashSafeBalance,
        safeBalance: cashSafeBalance, // backward compat
        repsCount: repsCountResult.recordset[0].count,
        safeDenominations,
        safeInitialBalance,
        safeInitialBalanceSet,
        physicalDenomSum,
        netTransactionBalance,
        auditDiscrepancy,
        isAuditMatched,
        // هل الفئات المسجلة في الحركات بتطابق الرصيد الحقيقي؟
        denomsMatchBalance: Math.abs(auditDiscrepancy) < 0.01,
        // نسبة تغطية الفئات للرصيد الحقيقي
        denomsCoveragePercent: cashSafeBalance > 0 ? Math.min(100, Math.round((physicalDenomSum / cashSafeBalance) * 100)) : 0
      },
      recentTransactions: recentTxResult.recordset
    });
  } catch (error) {
    console.error('Error fetching dashboard stats:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب بيانات لوحة التحكم' });
  }
});

// GET /api/safe/audit-check - Permanent Real-time Safe Balance Audit
app.get('/api/safe/audit-check', async (req, res) => {
  try {
    const pool = getPool();
    const { safeInitialBalance, initialDenoms, safeInitialBalanceSet } = await getSafeInitialData(pool);

    const cashDepRes = await pool.request().query(`
      SELECT ISNULL(SUM(amount), 0) AS total 
      FROM transactions 
      WHERE type = 'deposit' AND (payment_method = 'cash' OR payment_method IS NULL)
        AND (status IN ('approved', 'disbursed') OR status IS NULL)
    `);

    const withRes = await pool.request().query(`
      SELECT ISNULL(SUM(amount), 0) AS total 
      FROM transactions 
      WHERE ((type = 'withdrawal' AND (status = 'disbursed' OR status IS NULL))
        OR (type = 'company_transfer' AND (payment_method = 'cash' OR payment_method IS NULL) AND (status IN ('approved', 'disbursed') OR status IS NULL)))
    `);

    const denomsResult = await pool.request().query(`
      SELECT 
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_200 WHEN type IN ('withdrawal', 'company_transfer') THEN -denom_200 ELSE denom_200 END), 0) AS denom_200,
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_100 WHEN type IN ('withdrawal', 'company_transfer') THEN -denom_100 ELSE denom_100 END), 0) AS denom_100,
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_50 WHEN type IN ('withdrawal', 'company_transfer') THEN -denom_50 ELSE denom_50 END), 0) AS denom_50,
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_20 WHEN type IN ('withdrawal', 'company_transfer') THEN -denom_20 ELSE denom_20 END), 0) AS denom_20,
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_10 WHEN type IN ('withdrawal', 'company_transfer') THEN -denom_10 ELSE denom_10 END), 0) AS denom_10,
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_5 WHEN type IN ('withdrawal', 'company_transfer') THEN -denom_5 ELSE denom_5 END), 0) AS denom_5,
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_1 WHEN type IN ('withdrawal', 'company_transfer') THEN -denom_1 ELSE denom_1 END), 0) AS denom_1
      FROM transactions
      WHERE (
        (type = 'deposit' AND (payment_method = 'cash' OR payment_method IS NULL) AND (status IN ('approved', 'disbursed') OR status IS NULL))
        OR 
        (type = 'withdrawal' AND (payment_method = 'cash' OR payment_method IS NULL) AND (status = 'disbursed' OR status IS NULL))
        OR
        (type = 'company_transfer' AND (payment_method = 'cash' OR payment_method IS NULL) AND (status IN ('approved', 'disbursed') OR status IS NULL))
        OR
        (type = 'exchange' AND (status = 'approved' OR status IS NULL))
      )
    `);

    const cashDeposits = Number(cashDepRes.recordset[0].total) || 0;
    const totalWithdrawals = Number(withRes.recordset[0].total) || 0;
    const netTransactionsBalance = cashDeposits - totalWithdrawals;
    const calculatedTotalBalance = safeInitialBalance + netTransactionsBalance;

    const currentDenoms = {
      denom_200: Math.max(0, (Number(denomsResult.recordset[0].denom_200) || 0) + (initialDenoms?.denom_200 || 0)),
      denom_100: Math.max(0, (Number(denomsResult.recordset[0].denom_100) || 0) + (initialDenoms?.denom_100 || 0)),
      denom_50: Math.max(0, (Number(denomsResult.recordset[0].denom_50) || 0) + (initialDenoms?.denom_50 || 0)),
      denom_20: Math.max(0, (Number(denomsResult.recordset[0].denom_20) || 0) + (initialDenoms?.denom_20 || 0)),
      denom_10: Math.max(0, (Number(denomsResult.recordset[0].denom_10) || 0) + (initialDenoms?.denom_10 || 0)),
      denom_5: Math.max(0, (Number(denomsResult.recordset[0].denom_5) || 0) + (initialDenoms?.denom_5 || 0)),
      denom_1: Math.max(0, (Number(denomsResult.recordset[0].denom_1) || 0) + (initialDenoms?.denom_1 || 0)),
    };

    const physicalDenominationsTotal =
      (currentDenoms.denom_200 * 200) +
      (currentDenoms.denom_100 * 100) +
      (currentDenoms.denom_50 * 50) +
      (currentDenoms.denom_20 * 20) +
      (currentDenoms.denom_10 * 10) +
      (currentDenoms.denom_5 * 5) +
      (currentDenoms.denom_1 * 1);

    const auditDiscrepancy = calculatedTotalBalance - physicalDenominationsTotal;
    const isAuditMatched = Math.abs(auditDiscrepancy) < 0.01;

    res.json({
      timestamp: new Date().toISOString(),
      auditStatus: isAuditMatched ? 'MATCHED' : 'DISCREPANCY',
      initialBalance: safeInitialBalance,
      cashDepositsTotal: cashDeposits,
      cashWithdrawalsTotal: totalWithdrawals,
      netTransactionsBalance,
      calculatedTotalBalance,
      physicalDenominationsTotal,
      currentDenoms,
      auditDiscrepancy
    });
  } catch (error) {
    console.error('Error running safe audit check:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تنفيذ الفحص المالي للخزنة' });
  }
});

// POST /api/safe/auto-initialize - Auto-calculate initial denominations from all transactions
// يحسب الفئات النقدية تلقائياً من مجموع جميع حركات الخزنة بدون إدخال يدوي
app.post('/api/safe/auto-initialize', async (req, res) => {
  try {
    const pool = getPool();

    // جمع صافي الفئات من جميع الحركات (إيداعات موجبة - صرف سالب)
    const denomsResult = await pool.request().query(`
      SELECT
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_200 WHEN type IN ('withdrawal','company_transfer') THEN -denom_200 ELSE 0 END), 0) AS denom_200,
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_100 WHEN type IN ('withdrawal','company_transfer') THEN -denom_100 ELSE 0 END), 0) AS denom_100,
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_50  WHEN type IN ('withdrawal','company_transfer') THEN -denom_50  ELSE 0 END), 0) AS denom_50,
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_20  WHEN type IN ('withdrawal','company_transfer') THEN -denom_20  ELSE 0 END), 0) AS denom_20,
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_10  WHEN type IN ('withdrawal','company_transfer') THEN -denom_10  ELSE 0 END), 0) AS denom_10,
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_5   WHEN type IN ('withdrawal','company_transfer') THEN -denom_5   ELSE 0 END), 0) AS denom_5,
        ISNULL(SUM(CASE WHEN type = 'deposit' THEN denom_1   WHEN type IN ('withdrawal','company_transfer') THEN -denom_1   ELSE 0 END), 0) AS denom_1
      FROM transactions
      WHERE (
        (type = 'deposit' AND (payment_method = 'cash' OR payment_method IS NULL) AND (status IN ('approved','disbursed') OR status IS NULL))
        OR
        (type = 'withdrawal' AND (payment_method = 'cash' OR payment_method IS NULL) AND (status = 'disbursed' OR status IS NULL))
        OR
        (type = 'company_transfer' AND (payment_method = 'cash' OR payment_method IS NULL) AND (status IN ('approved','disbursed') OR status IS NULL))
      )
    `);

    const netDenoms = denomsResult.recordset[0];

    // حساب الرصيد الكلي من الحركات فقط (بدون رصيد افتتاحي)
    const cashDepRes = await pool.request().query(`
      SELECT ISNULL(SUM(amount), 0) AS total FROM transactions
      WHERE type = 'deposit' AND (payment_method = 'cash' OR payment_method IS NULL)
        AND (status IN ('approved','disbursed') OR status IS NULL)
    `);
    const withRes = await pool.request().query(`
      SELECT ISNULL(SUM(amount), 0) AS total FROM transactions
      WHERE ((type = 'withdrawal' AND (status = 'disbursed' OR status IS NULL))
        OR (type = 'company_transfer' AND (payment_method = 'cash' OR payment_method IS NULL) AND (status IN ('approved','disbursed') OR status IS NULL)))
    `);

    const cashDeposits = Number(cashDepRes.recordset[0].total) || 0;
    const totalWithdrawals = Number(withRes.recordset[0].total) || 0;
    const netBalance = cashDeposits - totalWithdrawals;

    // حفظ الرصيد الافتتاحي = 0 والفئات الافتتاحية = 0 (كل شيء من الحركات)
    const settingsToSave = [
      { key: 'safe_initial_balance', value: 0 },
      { key: 'safe_initial_denom_200', value: 0 },
      { key: 'safe_initial_denom_100', value: 0 },
      { key: 'safe_initial_denom_50', value: 0 },
      { key: 'safe_initial_denom_20', value: 0 },
      { key: 'safe_initial_denom_10', value: 0 },
      { key: 'safe_initial_denom_5', value: 0 },
      { key: 'safe_initial_denom_1', value: 0 }
    ];

    for (const s of settingsToSave) {
      const check = await pool.request()
        .input('k', sql.NVarChar, s.key)
        .query(`SELECT COUNT(*) AS cnt FROM settings WHERE key_name = @k`);
      if (check.recordset[0].cnt > 0) {
        await pool.request()
          .input('k', sql.NVarChar, s.key)
          .input('v', sql.NVarChar, String(s.value))
          .query(`UPDATE settings SET val = @v WHERE key_name = @k`);
      } else {
        await pool.request()
          .input('k', sql.NVarChar, s.key)
          .input('v', sql.NVarChar, String(s.value))
          .query(`INSERT INTO settings (key_name, val) VALUES (@k, @v)`);
      }
    }

    // الفئات الحالية الفعلية = صافي حركات الفئات مباشرة
    const currentDenoms = {
      denom_200: Math.max(0, Number(netDenoms.denom_200) || 0),
      denom_100: Math.max(0, Number(netDenoms.denom_100) || 0),
      denom_50: Math.max(0, Number(netDenoms.denom_50) || 0),
      denom_20: Math.max(0, Number(netDenoms.denom_20) || 0),
      denom_10: Math.max(0, Number(netDenoms.denom_10) || 0),
      denom_5: Math.max(0, Number(netDenoms.denom_5) || 0),
      denom_1: Math.max(0, Number(netDenoms.denom_1) || 0),
    };

    const physicalTotal =
      (currentDenoms.denom_200 * 200) + (currentDenoms.denom_100 * 100) +
      (currentDenoms.denom_50 * 50) + (currentDenoms.denom_20 * 20) +
      (currentDenoms.denom_10 * 10) + (currentDenoms.denom_5 * 5) +
      (currentDenoms.denom_1 * 1);

    res.json({
      success: true,
      message: 'تم احتساب الرصيد الافتتاحي تلقائياً من مجموع الحركات',
      netBalanceFromTransactions: netBalance,
      physicalDenominationsTotal: physicalTotal,
      currentDenoms
    });

  } catch (error) {
    console.error('Error in auto-initialize safe:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء الحساب التلقائي للرصيد الافتتاحي' });
  }
});

// POST /api/safe/set-initial-balance - Manager sets initial balance directly
// يضبط المدير الرصيد الافتتاحي مباشرة بدون الحاجة لقاعدة البيانات
app.post('/api/safe/set-initial-balance', async (req, res) => {
  try {
    const pool = getPool();
    const { initialBalance } = req.body;

    if (initialBalance === undefined || isNaN(Number(initialBalance)) || Number(initialBalance) < 0) {
      return res.status(400).json({ error: 'قيمة الرصيد الافتتاحي غير صالحة' });
    }

    const balance = Number(initialBalance);

    // حفظ الرصيد الافتتاحي وتصفير الفئات حتى يُستخدم الرقم المباشر
    const keys = [
      { key: 'safe_initial_balance', val: String(balance) },
      { key: 'safe_initial_denom_200', val: '0' },
      { key: 'safe_initial_denom_100', val: '0' },
      { key: 'safe_initial_denom_50', val: '0' },
      { key: 'safe_initial_denom_20', val: '0' },
      { key: 'safe_initial_denom_10', val: '0' },
      { key: 'safe_initial_denom_5', val: '0' },
      { key: 'safe_initial_denom_1', val: '0' },
    ];

    for (const k of keys) {
      const check = await pool.request()
        .input('kk', sql.NVarChar, k.key)
        .query('SELECT COUNT(*) AS cnt FROM settings WHERE key_name = @kk');
      if (check.recordset[0].cnt > 0) {
        await pool.request()
          .input('kk', sql.NVarChar, k.key)
          .input('vv', sql.NVarChar, k.val)
          .query('UPDATE settings SET val = @vv WHERE key_name = @kk');
      } else {
        await pool.request()
          .input('kk', sql.NVarChar, k.key)
          .input('vv', sql.NVarChar, k.val)
          .query('INSERT INTO settings (key_name, val) VALUES (@kk, @vv)');
      }
    }

    // حساب الرصيد الجديد للتحقق
    const dep = await pool.request().query(`
      SELECT ISNULL(SUM(amount),0) AS total FROM transactions
      WHERE type='deposit' AND (payment_method='cash' OR payment_method IS NULL)
        AND (status IN ('approved','disbursed') OR status IS NULL)
    `);
    const with1 = await pool.request().query(`
      SELECT ISNULL(SUM(amount),0) AS total FROM transactions
      WHERE (type='withdrawal' AND (status='disbursed' OR status IS NULL))
         OR (type='company_transfer' AND (payment_method='cash' OR payment_method IS NULL) AND (status='approved' OR status IS NULL))
    `);

    const cashDep = Number(dep.recordset[0].total);
    const totalWith = Number(with1.recordset[0].total);
    const newBalance = balance + cashDep - totalWith;

    res.json({
      success: true,
      message: 'تم تحديث الرصيد الافتتاحي بنجاح',
      initialBalanceSaved: balance,
      cashDeposits: cashDep,
      totalWithdrawals: totalWith,
      newCashSafeBalance: newBalance
    });

  } catch (error) {
    console.error('Error setting initial balance:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تحديث الرصيد الافتتاحي' });
  }
});

// 1.5 GET /api/agencies (List all agencies with accounts summary)
app.get('/api/agencies', async (req, res) => {
  const userRole = req.headers['x-user-role'];
  const userAgencyId = parseInt(req.headers['x-user-agency-id']);

  try {
    const pool = getPool();
    const request = pool.request();
    let agencyFilter = '';

    if (userRole === 'accountant' && !isNaN(userAgencyId)) {
      agencyFilter = ' WHERE a.id = @agencyId ';
      request.input('agencyId', sql.Int, userAgencyId);
    }

    const result = await request.query(`
      SELECT 
        a.id, a.code, a.name, a.created_at,
        (SELECT COUNT(id) FROM representatives WHERE agency_id = a.id) AS reps_count,
        ISNULL(SUM(CASE WHEN t.type = 'deposit' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) THEN t.amount ELSE 0 END), 0) AS cash_deposits,
        ISNULL(SUM(CASE WHEN t.type = 'deposit' AND t.payment_method = 'bank_transfer' THEN t.amount ELSE 0 END), 0) AS bank_transfer_deposits,
        ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.amount ELSE 0 END), 0) AS total_deposits,
        ISNULL(SUM(CASE WHEN t.type = 'withdrawal' THEN t.amount ELSE 0 END), 0) AS total_withdrawals,
        ISNULL(SUM(CASE WHEN t.type = 'deposit' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) THEN t.amount
                        WHEN t.type = 'withdrawal' THEN -t.amount ELSE 0 END), 0) AS cash_balance
      FROM agencies a
      LEFT JOIN transactions t ON (
         t.rep_id IN (SELECT id FROM representatives WHERE agency_id = a.id)
         OR t.agency_id = a.id
      ) AND (
         (t.type = 'deposit' AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
         OR (t.type = 'withdrawal' AND (t.status = 'disbursed' OR t.status IS NULL))
      )
      ${agencyFilter}
      GROUP BY a.id, a.code, a.name, a.created_at
      ORDER BY a.name
    `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching agencies:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب بيانات التوكيلات' });
  }
});

// 1.6 POST /api/agencies (Add new agency)
app.post('/api/agencies', async (req, res) => {
  const { code, name } = req.body;
  if (!code || !name) {
    return res.status(400).json({ error: 'كود التوكيل والاسم مطلوبان' });
  }
  try {
    const pool = getPool();

    // Check if code exists
    const checkCode = await pool.request()
      .input('code', sql.VarChar, code)
      .query('SELECT id FROM agencies WHERE code = @code');

    if (checkCode.recordset.length > 0) {
      return res.status(400).json({ error: 'كود التوكيل مسجل مسبقاً لتوكيل آخر' });
    }

    await pool.request()
      .input('code', sql.VarChar, code)
      .input('name', sql.NVarChar, name)
      .query('INSERT INTO agencies (code, name) VALUES (@code, @name)');

    res.status(201).json({ message: 'تم إضافة التوكيل بنجاح' });
  } catch (error) {
    console.error('Error creating agency:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حفظ التوكيل' });
  }
});

// 1.7 DELETE /api/agencies/:id (Delete agency)
app.delete('/api/agencies/:id', async (req, res) => {
  const agencyId = req.params.id;
  try {
    const pool = getPool();

    // Check if exists
    const checkAgency = await pool.request()
      .input('agencyId', sql.Int, agencyId)
      .query('SELECT id FROM agencies WHERE id = @agencyId');

    if (checkAgency.recordset.length === 0) {
      return res.status(404).json({ error: 'التوكيل غير موجود' });
    }

    await pool.request()
      .input('agencyId', sql.Int, agencyId)
      .query('DELETE FROM agencies WHERE id = @agencyId');

    res.json({ message: 'تم حذف التوكيل بنجاح' });
  } catch (error) {
    console.error('Error deleting agency:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حذف التوكيل' });
  }
});

// 1.8 GET /api/agencies/:id/transactions (Ledger for a specific agency)
app.get('/api/agencies/:id/transactions', async (req, res) => {
  const agencyId = req.params.id;
  const userRole = req.headers['x-user-role'];
  const userAgencyId = parseInt(req.headers['x-user-agency-id']);

  if (userRole === 'accountant' && !isNaN(userAgencyId) && Number(agencyId) !== userAgencyId) {
    return res.status(403).json({ error: 'غير مسموح لك بالاطلاع على حسابات هذا التوكيل' });
  }

  try {
    const pool = getPool();

    // Fetch agency details
    const agencyResult = await pool.request()
      .input('agencyId', sql.Int, agencyId)
      .query('SELECT * FROM agencies WHERE id = @agencyId');

    if (agencyResult.recordset.length === 0) {
      return res.status(404).json({ error: 'التوكيل غير موجود' });
    }

    const agency = agencyResult.recordset[0];

    // Fetch transactions of all representatives belonging to this agency, and direct agency transactions
    const txResult = await pool.request()
      .input('agencyId', sql.Int, agencyId)
      .query(`
        SELECT t.id, t.type, t.payment_method, t.amount, t.date, t.notes, t.receipt_image, t.withdrawal_sub_type, t.status,
               t.denom_200, t.denom_100, t.denom_50, t.denom_20, t.denom_10, t.denom_5, t.denom_1,
               r.name AS rep_name, r.code AS rep_code,
               b.name AS bank_name, b.code AS bank_code,
               u.username AS creator_name, u2.username AS approver_name
        FROM transactions t
        LEFT JOIN representatives r ON t.rep_id = r.id
        LEFT JOIN banks b ON t.bank_id = b.id
        LEFT JOIN users u ON t.created_by = u.id
        LEFT JOIN users u2 ON t.approved_by = u2.id
        WHERE (r.agency_id = @agencyId OR t.agency_id = @agencyId) AND (t.status IS NULL OR t.status != 'rejected')
        ORDER BY t.date DESC
      `);

    let cashDeposits = 0;
    let bankTransferDeposits = 0;
    let withdrawals = 0;

    txResult.recordset.forEach(tx => {
      if (tx.type === 'deposit' && (tx.status === 'approved' || tx.status === 'disbursed' || tx.status === null)) {
        if (tx.payment_method === 'bank_transfer') {
          bankTransferDeposits += Number(tx.amount);
        } else {
          cashDeposits += Number(tx.amount);
        }
      } else if (tx.type === 'withdrawal' && (tx.status === 'disbursed' || tx.status === null)) {
        withdrawals += Number(tx.amount);
      }
    });

    res.json({
      agency,
      summary: {
        cashDeposits,
        bankTransferDeposits,
        totalDeposits: cashDeposits + bankTransferDeposits,
        totalWithdrawals: withdrawals,
        cashBalance: cashDeposits - withdrawals,
        balance: cashDeposits + bankTransferDeposits - withdrawals
      },
      transactions: txResult.recordset
    });
  } catch (error) {
    console.error('Error fetching agency ledger:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب كشف حساب التوكيل' });
  }
});

// ================= BANK ENDPOINTS =================

// 1.9 GET /api/banks (List all banks with accounts summary)
app.get('/api/banks', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query(`
      SELECT 
        b.id, b.code, b.name, b.account_number, b.account_name, b.branch, b.initial_balance, b.commission_percent, b.created_at,
        ISNULL(SUM(CASE
          WHEN t.type = 'withdrawal' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND ISNULL(t.withdrawal_sub_type, '') <> 'owner_repayment' AND t.bank_id = b.id THEN t.amount
          WHEN t.type = 'deposit' AND (t.payment_method = 'bank_transfer' OR t.withdrawal_sub_type = 'owner_funding') AND t.bank_id = b.id THEN ISNULL(t.net_amount, t.amount)
          WHEN t.type = 'bank_transfer' AND t.to_bank_id = b.id THEN t.amount
          ELSE 0 END), 0) AS total_deposits,
        ISNULL(SUM(CASE 
          WHEN t.type = 'deposit' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND ISNULL(t.withdrawal_sub_type, '') <> 'owner_funding' AND t.bank_id = b.id THEN t.amount 
          WHEN t.type = 'company_transfer' AND t.bank_id = b.id THEN t.amount
          WHEN t.type = 'withdrawal' AND (t.payment_method = 'bank_transfer' OR t.withdrawal_sub_type = 'owner_repayment') AND t.bank_id = b.id THEN t.amount
          WHEN t.type = 'bank_transfer' AND t.bank_id = b.id THEN t.amount
          ELSE 0 END), 0) AS total_withdrawals,
        b.initial_balance + 
        ISNULL(SUM(CASE
          WHEN t.type = 'withdrawal' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND ISNULL(t.withdrawal_sub_type, '') <> 'owner_repayment' AND t.bank_id = b.id THEN t.amount
          WHEN t.type = 'deposit' AND (t.payment_method = 'bank_transfer' OR t.withdrawal_sub_type = 'owner_funding') AND t.bank_id = b.id THEN ISNULL(t.net_amount, t.amount)
          WHEN t.type = 'deposit' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND ISNULL(t.withdrawal_sub_type, '') <> 'owner_funding' AND t.bank_id = b.id THEN -t.amount
          WHEN t.type = 'company_transfer' AND t.bank_id = b.id THEN -t.amount
          WHEN t.type = 'withdrawal' AND (t.payment_method = 'bank_transfer' OR t.withdrawal_sub_type = 'owner_repayment') AND t.bank_id = b.id THEN -t.amount
          WHEN t.type = 'bank_transfer' AND t.to_bank_id = b.id THEN t.amount
          WHEN t.type = 'bank_transfer' AND t.bank_id = b.id THEN -t.amount
          ELSE 0 END), 0) AS balance
      FROM banks b
      LEFT JOIN transactions t ON (b.id = t.bank_id OR b.id = t.to_bank_id) AND (
         (t.type = 'deposit' AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
         OR (t.type = 'withdrawal' AND (t.status = 'disbursed' OR t.status IS NULL))
         OR (t.type = 'company_transfer' AND (t.status = 'approved' OR t.status IS NULL))
         OR (t.type = 'bank_transfer' AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
      )
      GROUP BY b.id, b.code, b.name, b.account_number, b.account_name, b.branch, b.initial_balance, b.commission_percent, b.created_at
      ORDER BY b.name
    `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching banks:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب بيانات البنوك' });
  }
});

// 1.91 POST /api/banks (Add new bank account)
app.post('/api/banks', async (req, res) => {
  const { code, name, account_number, account_name, branch, initial_balance, commission_percent } = req.body;
  if (!code || !name || !account_number) {
    return res.status(400).json({ error: 'كود البنك، اسم البنك، ورقم الحساب مطلوبان' });
  }
  const initBal = parseFloat(initial_balance) || 0;
  const commPercent = parseFloat(commission_percent) || 0;
  try {
    const pool = getPool();

    // Check if code exists
    const checkCode = await pool.request()
      .input('code', sql.VarChar, code)
      .query('SELECT id FROM banks WHERE code = @code');

    if (checkCode.recordset.length > 0) {
      return res.status(400).json({ error: 'كود البنك مسجل مسبقاً لبنك آخر' });
    }

    await pool.request()
      .input('code', sql.VarChar, code)
      .input('name', sql.NVarChar, name)
      .input('account_number', sql.VarChar, account_number)
      .input('account_name', sql.NVarChar, account_name || null)
      .input('branch', sql.NVarChar, branch || null)
      .input('initial_balance', sql.Decimal(18, 2), initBal)
      .input('commission_percent', sql.Decimal(5, 2), commPercent)
      .query(`
        INSERT INTO banks (code, name, account_number, account_name, branch, initial_balance, commission_percent)
        VALUES (@code, @name, @account_number, @account_name, @branch, @initial_balance, @commission_percent)
      `);

    res.status(201).json({ message: 'تم إضافة البنك بنجاح' });
  } catch (error) {
    console.error('Error creating bank:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حفظ البنك' });
  }
});

// 1.92 DELETE /api/banks/:id (Delete bank account)
app.delete('/api/banks/:id', async (req, res) => {
  const bankId = req.params.id;
  try {
    const pool = getPool();

    // Check if exists
    const checkBank = await pool.request()
      .input('bankId', sql.Int, bankId)
      .query('SELECT id FROM banks WHERE id = @bankId');

    if (checkBank.recordset.length === 0) {
      return res.status(404).json({ error: 'الحساب البنكي غير موجود' });
    }

    await pool.request()
      .input('bankId', sql.Int, bankId)
      .query('DELETE FROM banks WHERE id = @bankId');

    res.json({ message: 'تم حذف الحساب البنكي بنجاح' });
  } catch (error) {
    console.error('Error deleting bank:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حذف الحساب البنكي' });
  }
});

// POST /api/banks/initial-balances (Update initial balance for multiple banks in bulk)
app.post('/api/banks/initial-balances', async (req, res) => {
  const { balances } = req.body; // Map of { bankId: initial_balance }
  const userRole = req.headers['x-user-role'];

  if (userRole !== 'manager') {
    return res.status(403).json({ error: 'غير مصرح لك بتعديل الأرصدة الافتتاحية' });
  }

  if (!balances || typeof balances !== 'object') {
    return res.status(400).json({ error: 'البيانات المرسلة غير صالحة' });
  }

  try {
    const pool = getPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      for (const [bankIdStr, balanceVal] of Object.entries(balances)) {
        const bankId = parseInt(bankIdStr);
        const initBal = parseFloat(balanceVal) || 0;

        if (isNaN(bankId) || initBal < 0) continue;

        await transaction.request()
          .input('id', sql.Int, bankId)
          .input('initial_balance', sql.Decimal(18, 2), initBal)
          .query('UPDATE banks SET initial_balance = @initial_balance WHERE id = @id');
      }

      await transaction.commit();
      res.json({ message: 'تم حفظ الأرصدة الافتتاحية للبنوك بنجاح' });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error saving bank initial balances:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حفظ الأرصدة الافتتاحية للبنوك' });
  }
});

// Helper function to calculate exact current bank balance matching bank ledger API
async function getCalculatedBankBalance(txContext, bankId, excludeTxId = null) {
  const bankRes = await txContext.request()
    .input('bankId', sql.Int, bankId)
    .query('SELECT initial_balance FROM banks WHERE id = @bankId');
  if (bankRes.recordset.length === 0) return 0;

  const initialBal = Number(bankRes.recordset[0].initial_balance) || 0;

  const txResult = await txContext.request()
    .input('bankId', sql.Int, bankId)
    .query(`
      SELECT id, type, payment_method, amount, net_amount, status, bank_id, to_bank_id
      FROM transactions WITH (UPDLOCK)
      WHERE (bank_id = @bankId OR to_bank_id = @bankId) AND (status IS NULL OR status != 'rejected')
    `);

  let totalDeposits = 0;
  let totalWithdrawals = 0;

  txResult.recordset.forEach(tx => {
    if (excludeTxId && Number(tx.id) === Number(excludeTxId)) return;

    if (tx.type === 'bank_transfer' && (tx.status === 'approved' || tx.status === 'disbursed' || tx.status === null)) {
      if (Number(tx.to_bank_id) === Number(bankId)) {
        totalDeposits += Number(tx.amount);
      } else if (Number(tx.bank_id) === Number(bankId)) {
        totalWithdrawals += Number(tx.amount);
      }
    } else if (tx.type === 'withdrawal' && (tx.status === 'disbursed' || tx.status === null)) {
      if (tx.payment_method === 'bank_transfer') {
        totalWithdrawals += Number(tx.amount);
      } else {
        totalDeposits += Number(tx.amount);
      }
    } else if (tx.type === 'deposit') {
      if (tx.status === 'approved' || tx.status === 'disbursed' || tx.status === null) {
        if (tx.payment_method === 'bank_transfer') {
          const effectiveNet = (tx.net_amount !== null && tx.net_amount !== undefined) ? Number(tx.net_amount) : Number(tx.amount);
          totalDeposits += effectiveNet;
        } else if (tx.payment_method === 'cash' || !tx.payment_method) {
          totalWithdrawals += Number(tx.amount);
        }
      }
    } else if (tx.type === 'company_transfer' && (tx.status === 'approved' || tx.status === null)) {
      totalWithdrawals += Number(tx.amount);
    }
  });

  return initialBal + totalDeposits - totalWithdrawals;
}

// 1.93 GET /api/banks/:id/transactions (Ledger for a specific bank)
app.get('/api/banks/:id/transactions', async (req, res) => {
  const bankId = req.params.id;
  try {
    const pool = getPool();

    // Fetch bank details
    const bankResult = await pool.request()
      .input('bankId', sql.Int, bankId)
      .query('SELECT * FROM banks WHERE id = @bankId');

    if (bankResult.recordset.length === 0) {
      return res.status(404).json({ error: 'الحساب البنكي غير موجود' });
    }

    const bank = bankResult.recordset[0];

    // Fetch transactions mapped to this bank
    const txResult = await pool.request()
      .input('bankId', sql.Int, bankId)
      .query(`
        SELECT t.id, t.type, t.payment_method, t.amount, t.commission_rate, t.commission_amount, t.net_amount, t.date, t.notes, t.receipt_image, t.status, t.withdrawal_sub_type,
               t.denom_200, t.denom_100, t.denom_50, t.denom_20, t.denom_10, t.denom_5, t.denom_1,
               t.rep_id, t.bank_id, t.to_bank_id,
               r.name AS rep_name, r.code AS rep_code,
               c.name AS company_name, c.code AS company_code,
               b1.name AS bank_name, b1.code AS bank_code,
               b2.name AS to_bank_name, b2.code AS to_bank_code,
               u.username AS creator_name, u2.username AS approver_name
        FROM transactions t
        LEFT JOIN representatives r ON t.rep_id = r.id
        LEFT JOIN companies c ON t.company_id = c.id
        LEFT JOIN banks b1 ON t.bank_id = b1.id
        LEFT JOIN banks b2 ON t.to_bank_id = b2.id
        LEFT JOIN users u ON t.created_by = u.id
        LEFT JOIN users u2 ON t.approved_by = u2.id
        WHERE (t.bank_id = @bankId OR t.to_bank_id = @bankId) AND (t.status IS NULL OR t.status != 'rejected')
        ORDER BY t.date DESC
      `);

    // Calculate total bank deposits and withdrawals with correct logic
    let totalDeposits = 0; // inflows to bank (withdrawals from safe + bank_transfer deposits)
    let totalWithdrawals = 0; // outflows from bank (cash deposits coming from bank + transfers to companies)

    txResult.recordset.forEach(tx => {
      if (tx.type === 'bank_transfer' && (tx.status === 'approved' || tx.status === 'disbursed' || tx.status === null)) {
        if (Number(tx.to_bank_id) === Number(bankId)) {
          totalDeposits += Number(tx.amount);
        } else if (Number(tx.bank_id) === Number(bankId)) {
          totalWithdrawals += Number(tx.amount);
        }
      } else if (tx.type === 'withdrawal' && (tx.status === 'disbursed' || tx.status === null)) {
        if (tx.payment_method === 'bank_transfer') {
          totalWithdrawals += Number(tx.amount);
        } else {
          totalDeposits += Number(tx.amount);
        }
      } else if (tx.type === 'deposit') {
        if (tx.status === 'approved' || tx.status === 'disbursed' || tx.status === null) {
          if (tx.payment_method === 'bank_transfer') {
            const effectiveNet = (tx.net_amount !== null && tx.net_amount !== undefined) ? Number(tx.net_amount) : Number(tx.amount);
            totalDeposits += effectiveNet;
          } else if (tx.payment_method === 'cash' || !tx.payment_method) {
            totalWithdrawals += Number(tx.amount);
          }
        }
      } else if (tx.type === 'company_transfer' && (tx.status === 'approved' || tx.status === null)) {
        totalWithdrawals += Number(tx.amount);
      }
    });

    res.json({
      bank,
      summary: {
        totalDeposits,
        totalWithdrawals,
        balance: Number(bank.initial_balance) + totalDeposits - totalWithdrawals
      },
      transactions: txResult.recordset
    });
  } catch (error) {
    console.error('Error fetching bank ledger:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب كشف حساب البنك' });
  }
});

// ================= COMPANY ENDPOINTS =================

// GET /api/companies (List all companies with total transfers)
app.get('/api/companies', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query(`
      SELECT 
        c.id, c.code, c.name, c.bank_account_number, c.bank_name, c.created_at,
        ISNULL(SUM(CASE WHEN t.type = 'company_transfer' AND (t.status = 'approved' OR t.status = 'disbursed' OR t.status IS NULL) THEN t.amount ELSE 0 END), 0) AS total_transfers
      FROM companies c
      LEFT JOIN transactions t ON c.id = t.company_id
      GROUP BY c.id, c.code, c.name, c.bank_account_number, c.bank_name, c.created_at
      ORDER BY c.name
    `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching companies:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب بيانات الشركات' });
  }
});

// POST /api/companies (Add new company)
app.post('/api/companies', async (req, res) => {
  const { code, name, bank_account_number, bank_name } = req.body;
  if (!name) {
    return res.status(400).json({ error: 'اسم الشركة مطلوب' });
  }

  let companyCode = code ? code.trim() : '';

  try {
    const pool = getPool();

    // Auto-generate code if not provided
    if (!companyCode) {
      const countResult = await pool.request().query('SELECT COUNT(*) AS total FROM companies');
      const total = countResult.recordset[0].total;
      let nextNum = total + 1;
      let generatedCode = `COM-${String(nextNum).padStart(4, '0')}`;

      // Ensure uniqueness
      let codeExists = true;
      while (codeExists) {
        const checkCode = await pool.request()
          .input('code', sql.VarChar, generatedCode)
          .query('SELECT id FROM companies WHERE code = @code');
        if (checkCode.recordset.length === 0) {
          codeExists = false;
        } else {
          nextNum++;
          generatedCode = `COM-${String(nextNum).padStart(4, '0')}`;
        }
      }
      companyCode = generatedCode;
    } else {
      // Check if manually provided code exists
      const checkCode = await pool.request()
        .input('code', sql.VarChar, companyCode)
        .query('SELECT id FROM companies WHERE code = @code');

      if (checkCode.recordset.length > 0) {
        return res.status(400).json({ error: 'كود الشركة مسجل مسبقاً لشركة أخرى' });
      }
    }

    await pool.request()
      .input('code', sql.VarChar, companyCode)
      .input('name', sql.NVarChar, name)
      .input('bank_account_number', sql.VarChar, bank_account_number || null)
      .input('bank_name', sql.NVarChar, bank_name || null)
      .query(`
        INSERT INTO companies (code, name, bank_account_number, bank_name)
        VALUES (@code, @name, @bank_account_number, @bank_name)
      `);

    res.status(201).json({ message: 'تم إضافة الشركة بنجاح', code: companyCode });
  } catch (error) {
    console.error('Error creating company:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حفظ الشركة' });
  }
});

// DELETE /api/companies/:id (Delete company)
app.delete('/api/companies/:id', async (req, res) => {
  const companyId = req.params.id;
  try {
    const pool = getPool();

    // Check if company exists
    const checkCompany = await pool.request()
      .input('companyId', sql.Int, companyId)
      .query('SELECT id FROM companies WHERE id = @companyId');

    if (checkCompany.recordset.length === 0) {
      return res.status(404).json({ error: 'الشركة غير موجودة' });
    }

    // Check if there are transactions associated with this company
    const checkTx = await pool.request()
      .input('companyId', sql.Int, companyId)
      .query('SELECT TOP 1 id FROM transactions WHERE company_id = @companyId');

    if (checkTx.recordset.length > 0) {
      return res.status(400).json({ error: 'لا يمكن حذف الشركة لوجود معاملات مالية مرتبطة بها' });
    }

    await pool.request()
      .input('companyId', sql.Int, companyId)
      .query('DELETE FROM companies WHERE id = @companyId');

    res.json({ message: 'تم حذف الشركة بنجاح' });
  } catch (error) {
    console.error('Error deleting company:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حذف الشركة' });
  }
});

// GET /api/companies/:id/transactions (Ledger for a specific company)
app.get('/api/companies/:id/transactions', async (req, res) => {
  const companyId = req.params.id;
  try {
    const pool = getPool();

    // Fetch company details
    const companyResult = await pool.request()
      .input('companyId', sql.Int, companyId)
      .query('SELECT * FROM companies WHERE id = @companyId');

    if (companyResult.recordset.length === 0) {
      return res.status(404).json({ error: 'الشركة غير موجودة' });
    }

    const company = companyResult.recordset[0];

    // Fetch transactions mapped to this company
    const txResult = await pool.request()
      .input('companyId', sql.Int, companyId)
      .query(`
        SELECT t.id, t.type, t.payment_method, t.amount, t.date, t.notes, t.status,
               b.name AS bank_name, b.code AS bank_code, b.account_number AS bank_account_number,
               u.username AS creator_name, u2.username AS approver_name
        FROM transactions t
        LEFT JOIN banks b ON t.bank_id = b.id
        LEFT JOIN users u ON t.created_by = u.id
        LEFT JOIN users u2 ON t.approved_by = u2.id
        WHERE t.company_id = @companyId AND (t.status = 'approved' OR t.status = 'disbursed' OR t.status IS NULL)
        ORDER BY t.date DESC
      `);

    res.json({
      company,
      summary: {
        totalTransfers: txResult.recordset.reduce((sum, tx) => sum + Number(tx.amount), 0)
      },
      transactions: txResult.recordset
    });
  } catch (error) {
    console.error('Error fetching company ledger:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب كشف حساب الشركة' });
  }
});

// ================= SUPERVISOR ENDPOINTS =================

// 1.94 GET /api/supervisors (List all supervisors with reps count)
app.get('/api/supervisors', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query(`
      SELECT 
        s.id, s.code, s.name, s.created_at,
        COUNT(DISTINCT r.id) AS reps_count
      FROM supervisors s
      LEFT JOIN representatives r ON s.id = r.supervisor_id
      GROUP BY s.id, s.code, s.name, s.created_at
      ORDER BY s.name
    `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching supervisors:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب بيانات المشرفين' });
  }
});

// 1.95 POST /api/supervisors (Add new supervisor)
app.post('/api/supervisors', async (req, res) => {
  const { code, name } = req.body;
  if (!code || !name) {
    return res.status(400).json({ error: 'كود المشرف واسمه مطلوبان' });
  }
  try {
    const pool = getPool();

    // Check if code exists
    const checkCode = await pool.request()
      .input('code', sql.VarChar, code)
      .query('SELECT id FROM supervisors WHERE code = @code');

    if (checkCode.recordset.length > 0) {
      return res.status(400).json({ error: 'كود المشرف مسجل مسبقاً لمشرف آخر' });
    }

    // Use a transaction to ensure atomic insert in both supervisors and representatives tables
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
      const result = await transaction.request()
        .input('code', sql.VarChar, code)
        .input('name', sql.NVarChar, name)
        .query('INSERT INTO supervisors (code, name) VALUES (@code, @name); SELECT SCOPE_IDENTITY() as id;');

      const supervisorId = result.recordset[0].id;

      // Auto-create a financial representative account if code doesn't exist in representatives
      const checkRepCode = await transaction.request()
        .input('code', sql.VarChar, code)
        .query('SELECT id FROM representatives WHERE code = @code');

      if (checkRepCode.recordset.length === 0) {
        await transaction.request()
          .input('code', sql.VarChar, code)
          .input('name', sql.NVarChar, name)
          .input('supervisor_id', sql.Int, supervisorId)
          .query(`
            INSERT INTO representatives (code, name, type, classification, supervisor_id) 
            VALUES (@code, @name, 'retail', 'supervisor_staff', @supervisor_id)
          `);
      }

      await transaction.commit();
      res.status(201).json({ message: 'تم إضافة المشرف وحسابه المالي بنجاح' });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error creating supervisor:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حفظ المشرف' });
  }
});

// 1.96 DELETE /api/supervisors/:id (Delete supervisor)
app.delete('/api/supervisors/:id', async (req, res) => {
  const supervisorId = req.params.id;
  try {
    const pool = getPool();

    // Check if exists
    const checkSup = await pool.request()
      .input('supervisorId', sql.Int, supervisorId)
      .query('SELECT id FROM supervisors WHERE id = @supervisorId');

    if (checkSup.recordset.length === 0) {
      return res.status(404).json({ error: 'المشرف غير موجود' });
    }

    await pool.request()
      .input('supervisorId', sql.Int, supervisorId)
      .query('DELETE FROM supervisors WHERE id = @supervisorId');

    res.json({ message: 'تم حذف المشرف بنجاح' });
  } catch (error) {
    console.error('Error deleting supervisor:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حذف المشرف' });
  }
});

// 1.96.5 PUT /api/supervisors/:id (Update supervisor details)
app.put('/api/supervisors/:id', async (req, res) => {
  const supervisorId = req.params.id;
  const { name } = req.body;

  if (!name || name.trim() === '') {
    return res.status(400).json({ error: 'اسم المشرف مطلوب' });
  }

  try {
    const pool = getPool();
    const checkSup = await pool.request()
      .input('supervisorId', sql.Int, supervisorId)
      .query('SELECT id, code FROM supervisors WHERE id = @supervisorId');

    if (checkSup.recordset.length === 0) {
      return res.status(404).json({ error: 'المشرف غير موجود' });
    }

    const supCode = checkSup.recordset[0].code;
    const cleanName = name.trim();

    // Update supervisors table
    await pool.request()
      .input('supervisorId', sql.Int, supervisorId)
      .input('name', sql.NVarChar, cleanName)
      .query('UPDATE supervisors SET name = @name WHERE id = @supervisorId');

    // Also update representatives table if linked by code or supervisor_id with supervisor_staff classification
    await pool.request()
      .input('name', sql.NVarChar, cleanName)
      .input('code', sql.VarChar, supCode)
      .input('supervisorId', sql.Int, supervisorId)
      .query(`
        UPDATE representatives
        SET name = @name
        WHERE code = @code OR (supervisor_id = @supervisorId AND classification = 'supervisor_staff')
      `);

    res.json({ message: 'تم تحديث بيانات المشرف بنجاح' });
  } catch (error) {
    console.error('Error updating supervisor:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تحديث بيانات المشرف' });
  }
});

// 1.97 GET /api/supervisors/:id/reps (List of representatives linked to a supervisor)
app.get('/api/supervisors/:id/reps', async (req, res) => {
  const supervisorId = req.params.id;
  const userRole = req.headers['x-user-role'];
  const userAgencyId = parseInt(req.headers['x-user-agency-id']);

  try {
    const pool = getPool();

    // Fetch supervisor details
    const supResult = await pool.request()
      .input('supervisorId', sql.Int, supervisorId)
      .query('SELECT * FROM supervisors WHERE id = @supervisorId');

    if (supResult.recordset.length === 0) {
      return res.status(404).json({ error: 'المشرف غير موجود' });
    }

    const supervisor = supResult.recordset[0];

    let agencyFilter = '';
    const request = pool.request().input('supervisorId', sql.Int, supervisorId);

    if (userRole === 'accountant' && !isNaN(userAgencyId)) {
      agencyFilter = ' AND r.agency_id = @agencyId ';
      request.input('agencyId', sql.Int, userAgencyId);
    }

    // Fetch representatives linked to this supervisor
    const repsResult = await request.query(`
      SELECT r.id, r.code, r.name, r.phone, r.type,
             a.name AS agency_name, a.code AS agency_code,
             ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.amount WHEN t.type = 'withdrawal' THEN -t.amount ELSE 0 END), 0) AS balance,
             ISNULL(SUM(CASE WHEN t.type = 'withdrawal' AND t.withdrawal_sub_type LIKE 'car%' AND (t.status = 'disbursed' OR t.status IS NULL) THEN t.amount ELSE 0 END), 0) AS total_car_expenses,
             ISNULL(SUM(CASE WHEN t.type = 'withdrawal' AND t.withdrawal_sub_type = 'car_gas' AND (t.status = 'disbursed' OR t.status IS NULL) THEN t.amount ELSE 0 END), 0) AS gas_total,
             ISNULL(SUM(CASE WHEN t.type = 'withdrawal' AND t.withdrawal_sub_type = 'car_oil' AND (t.status = 'disbursed' OR t.status IS NULL) THEN t.amount ELSE 0 END), 0) AS oil_total,
             ISNULL(SUM(CASE WHEN t.type = 'withdrawal' AND (t.withdrawal_sub_type NOT IN ('car_gas', 'car_oil') AND t.withdrawal_sub_type LIKE 'car%') AND (t.status = 'disbursed' OR t.status IS NULL) THEN t.amount ELSE 0 END), 0) AS other_total
      FROM representatives r
      LEFT JOIN agencies a ON r.agency_id = a.id
      LEFT JOIN transactions t ON r.id = t.rep_id AND (
         (t.type = 'deposit' AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
         OR (t.type = 'withdrawal' AND (t.status = 'disbursed' OR t.status IS NULL))
      )
      WHERE r.supervisor_id = @supervisorId ${agencyFilter}
      GROUP BY r.id, r.code, r.name, r.phone, r.type, a.name, a.code
      ORDER BY r.name
    `);

    res.json({
      supervisor,
      representatives: repsResult.recordset
    });
  } catch (error) {
    console.error('Error fetching supervisor reps:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب مناديب المشرف' });
  }
});

// 2. GET /api/reps & /api/representatives (List all representatives with balances and agency info)
const handleGetReps = async (req, res) => {
  const userRole = req.headers['x-user-role'];
  const userAgencyId = parseInt(req.headers['x-user-agency-id']);

  try {
    const pool = getPool();
    const request = pool.request();
    let agencyFilter = ' WHERE 1=1 ';

    if (userRole === 'accountant' && !isNaN(userAgencyId)) {
      agencyFilter = ' WHERE r.agency_id = @agencyId ';
      request.input('agencyId', sql.Int, userAgencyId);
    }

    const result = await request.query(`
      SELECT 
        r.id, r.code, r.name, r.phone, r.type, r.classification, r.zk_user_id, r.agency_id, r.supervisor_id, r.assigned_work_zone_id, r.allow_multi_location,
        ISNULL(r.attendance_mode, 'checkin_only') AS attendance_mode,
        ISNULL(r.work_start_time, '08:00') AS work_start_time,
        ISNULL(r.work_end_time, '17:00') AS work_end_time,
        ISNULL(r.grace_minutes, 0) AS grace_minutes,
        r.created_at,
        a.name AS agency_name, a.code AS agency_code,
        s.name AS supervisor_name, s.code AS supervisor_code,
        wz.name AS assigned_work_zone_name,
        ISNULL(SUM(CASE WHEN t.type = 'deposit' AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL) THEN t.amount ELSE 0 END), 0) AS total_deposits,
        ISNULL(SUM(CASE WHEN t.type = 'withdrawal' AND (t.status = 'disbursed' OR t.status IS NULL) THEN t.amount ELSE 0 END), 0) AS total_disbursed,
        ISNULL(SUM(CASE WHEN t.type = 'deposit' AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL) THEN t.amount ELSE 0 END), 0) AS balance
      FROM representatives r
      LEFT JOIN agencies a ON r.agency_id = a.id
      LEFT JOIN supervisors s ON r.supervisor_id = s.id
      LEFT JOIN work_zones wz ON r.assigned_work_zone_id = wz.id
      LEFT JOIN transactions t ON r.id = t.rep_id
      ${agencyFilter}
      GROUP BY r.id, r.code, r.name, r.phone, r.type, r.classification, r.zk_user_id, r.agency_id, r.supervisor_id, r.assigned_work_zone_id, r.allow_multi_location, r.attendance_mode, r.work_start_time, r.work_end_time, r.grace_minutes, r.created_at, a.name, a.code, s.name, s.code, wz.name
      ORDER BY r.name
    `);
    const repZonesRes = await pool.request().query(`
      SELECT rwz.rep_id, rwz.work_zone_id, wz.name AS zone_name
      FROM rep_work_zones rwz
      JOIN work_zones wz ON rwz.work_zone_id = wz.id AND wz.is_active = 1
      ORDER BY wz.name ASC
    `);
    const zoneMap = {};
    for (const row of repZonesRes.recordset) {
      if (!zoneMap[row.rep_id]) zoneMap[row.rep_id] = [];
      zoneMap[row.rep_id].push({ id: row.work_zone_id, name: row.zone_name });
    }

    const enrichedReps = result.recordset.map(r => {
      const multi = zoneMap[r.id] || [];
      const ids = multi.map(z => z.id);
      const names = multi.map(z => z.name);
      if (r.assigned_work_zone_id && !ids.includes(r.assigned_work_zone_id)) {
        ids.unshift(r.assigned_work_zone_id);
        if (r.assigned_work_zone_name) names.unshift(r.assigned_work_zone_name);
      }
      return {
        ...r,
        assigned_work_zone_ids: ids,
        assigned_work_zone_names: names
      };
    });

    res.json(enrichedReps);
  } catch (error) {
    console.error('Error fetching representatives:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب بيانات المناديب' });
  }
};

function parseZoneIdsInput(zoneIdsArr, singleZoneId) {
  const raw = Array.isArray(zoneIdsArr) ? zoneIdsArr : (singleZoneId ? [singleZoneId] : []);
  const set = new Set();
  for (const val of raw) {
    const n = parseInt(val, 10);
    if (!isNaN(n) && n > 0) set.add(n);
  }
  return Array.from(set);
}

app.get('/api/reps', handleGetReps);
app.get('/api/representatives', handleGetReps);

// 3. POST /api/reps (Add new representative mapped to agency & work zone)
app.post('/api/reps', async (req, res) => {
  const { code, name, phone, type, classification, zk_user_id, agency_id, supervisor_id, assigned_work_zone_id, assigned_work_zone_ids, allow_multi_location, password, attendance_mode, work_start_time, work_end_time, grace_minutes } = req.body;

  const repClassification = classification || 'retail_rep';
  const isRep = (repClassification === 'retail_rep' || repClassification === 'wholesale_rep');

  if (!code || !name) {
    return res.status(400).json({ error: 'كود الموظف واسمه مطلوبان' });
  }

  if (isRep && !agency_id) {
    return res.status(400).json({ error: 'التوكيل مطلوب للمناديب' });
  }

  const repType = type || 'retail';
  if (isRep && repType !== 'retail' && repType !== 'wholesale') {
    return res.status(400).json({ error: 'نوع المندوب غير صالح' });
  }

  try {
    const pool = getPool();

    // Verify agency exists if provided
    if (agency_id) {
      const checkAgency = await pool.request()
        .input('agencyId', sql.Int, agency_id)
        .query('SELECT id FROM agencies WHERE id = @agencyId');
      if (checkAgency.recordset.length === 0) {
        return res.status(400).json({ error: 'التوكيل المحدد غير موجود' });
      }
    }

    // Verify supervisor exists if provided
    if (isRep && supervisor_id) {
      const checkSup = await pool.request()
        .input('supervisorId', sql.Int, supervisor_id)
        .query('SELECT id FROM supervisors WHERE id = @supervisorId');
      if (checkSup.recordset.length === 0) {
        return res.status(400).json({ error: 'المشرف المحدد غير موجود' });
      }
    }

    // Check if code exists
    const checkCode = await pool.request()
      .input('code', sql.VarChar, code)
      .query('SELECT id FROM representatives WHERE code = @code');

    if (checkCode.recordset.length > 0) {
      return res.status(400).json({ error: 'كود الموظف/المندوب مسجل مسبقاً لشخص آخر' });
    }

    // Hash password if provided
    let hashedPassword = null;
    if (password && password.trim() !== '') {
      hashedPassword = bcrypt.hashSync(password, 10);
    }

    const zoneIds = parseZoneIdsInput(assigned_work_zone_ids, assigned_work_zone_id);
    const zoneId = zoneIds[0] || null;
    const isMultiLoc = (allow_multi_location !== undefined)
      ? (allow_multi_location ? 1 : 0)
      : (zoneIds.length === 0 && (repClassification === 'driver' || repClassification === 'retail_rep' || repClassification === 'wholesale_rep') ? 1 : 0);
    const repAgencyId = (agency_id && agency_id !== '') ? parseInt(agency_id) : null;
    const cleanZkId = zk_user_id ? String(zk_user_id).trim() : null;
    const attMode = attendance_mode === 'checkin_checkout' ? 'checkin_checkout' : 'checkin_only';
    const workStart = attendanceRouter.normalizeTimeString(work_start_time || '08:00');
    const workEnd = attendanceRouter.normalizeTimeString(work_end_time || '17:00');
    const parsedGrace = grace_minutes !== undefined && grace_minutes !== '' ? parseInt(grace_minutes, 10) : 0;
    if (!workStart || !workEnd) {
      return res.status(400).json({ error: 'صيغة موعد الحضور أو الانصراف غير صحيحة (HH:MM)' });
    }
    if (isNaN(parsedGrace) || parsedGrace < 0 || parsedGrace > 180) {
      return res.status(400).json({ error: 'فترة السماح يجب أن تكون رقماً بين 0 و 180 دقيقة' });
    }

    // Insert rep
    const insertRepRes = await pool.request()
      .input('code', sql.VarChar, code)
      .input('name', sql.NVarChar, name)
      .input('phone', sql.VarChar, phone || null)
      .input('type', sql.VarChar, isRep ? repType : 'retail')
      .input('classification', sql.VarChar, repClassification)
      .input('zk_user_id', sql.VarChar, cleanZkId)
      .input('agency_id', sql.Int, repAgencyId)
      .input('supervisor_id', sql.Int, isRep ? supervisor_id || null : null)
      .input('assigned_work_zone_id', sql.Int, zoneId)
      .input('allow_multi_location', sql.Bit, isMultiLoc)
      .input('attendance_mode', sql.VarChar(30), attMode)
      .input('work_start_time', sql.VarChar(10), workStart)
      .input('work_end_time', sql.VarChar(10), workEnd)
      .input('grace_minutes', sql.Int, parsedGrace)
      .input('password', sql.VarChar, hashedPassword)
      .query(`
        INSERT INTO representatives (code, name, phone, type, classification, zk_user_id, agency_id, supervisor_id, assigned_work_zone_id, allow_multi_location, attendance_mode, work_start_time, work_end_time, grace_minutes, password)
        OUTPUT INSERTED.id
        VALUES (@code, @name, @phone, @type, @classification, @zk_user_id, @agency_id, @supervisor_id, @assigned_work_zone_id, @allow_multi_location, @attendance_mode, @work_start_time, @work_end_time, @grace_minutes, @password)
      `);

    const newRepId = insertRepRes.recordset[0]?.id;
    if (newRepId && zoneIds.length > 0) {
      for (const zId of zoneIds) {
        await pool.request()
          .input('repId', sql.Int, newRepId)
          .input('zId', sql.Int, zId)
          .query('INSERT INTO rep_work_zones (rep_id, work_zone_id) VALUES (@repId, @zId)');
      }
    }
    if (newRepId && cleanZkId) {
      await pool.request()
        .input('repId', sql.Int, newRepId)
        .input('zkId', sql.VarChar, cleanZkId)
        .query('UPDATE attendance_logs SET rep_id = @repId WHERE zk_user_id = @zkId AND rep_id IS NULL');
      await attendanceRouter.recalculateAttendanceForRep(pool, newRepId);
    }

    res.status(201).json({ message: 'تم إضافة الموظف/المندوب بنجاح' });
  } catch (error) {
    console.error('Error creating representative:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حفظ الموظف/المندوب' });
  }
});

// 3.1 PUT /api/reps/:id (Update representative details)
app.put('/api/reps/:id', async (req, res) => {
  const repId = parseInt(req.params.id, 10);
  if (isNaN(repId)) {
    return res.status(400).json({ error: 'معرف الموظف غير صالح' });
  }
  const { name, phone, agency_id, supervisor_id, assigned_work_zone_id, assigned_work_zone_ids, allow_multi_location, classification, type, zk_user_id, attendance_mode, work_start_time, work_end_time, grace_minutes } = req.body;
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'اسم الموظف مطلوب' });
  }

  try {
    const pool = getPool();
    const zonesProvided = assigned_work_zone_ids !== undefined || assigned_work_zone_id !== undefined;
    const repCls = classification || 'retail_rep';
    const currentRepResult = await pool.request()
      .input('repId', sql.Int, repId)
      .query('SELECT code, classification, zk_user_id, assigned_work_zone_id, allow_multi_location, attendance_mode, work_start_time, work_end_time, grace_minutes FROM representatives WHERE id = @repId');

    if (currentRepResult.recordset.length === 0) {
      return res.status(404).json({ error: 'الموظف غير موجود' });
    }

    const existingRep = currentRepResult.recordset[0];
    const zoneIds = zonesProvided
      ? parseZoneIdsInput(assigned_work_zone_ids, assigned_work_zone_id)
      : null;
    const zoneId = zonesProvided ? (zoneIds[0] || null) : existingRep.assigned_work_zone_id;
    const isMultiLoc = (allow_multi_location !== undefined)
      ? (allow_multi_location ? 1 : 0)
      : (existingRep.allow_multi_location ? 1 : 0);
    const cleanZkId = zk_user_id !== undefined
      ? (zk_user_id && String(zk_user_id).trim() !== '' ? String(zk_user_id).trim() : null)
      : existingRep.zk_user_id;

    const finalAttMode = attendance_mode !== undefined
      ? (attendance_mode === 'checkin_checkout' ? 'checkin_checkout' : 'checkin_only')
      : (existingRep.attendance_mode || 'checkin_only');
    const finalWorkStart = work_start_time !== undefined
      ? attendanceRouter.normalizeTimeString(work_start_time)
      : (existingRep.work_start_time || '08:00');
    const finalWorkEnd = work_end_time !== undefined
      ? attendanceRouter.normalizeTimeString(work_end_time)
      : (existingRep.work_end_time || '17:00');
    const finalGrace = grace_minutes !== undefined
      ? (grace_minutes !== '' ? parseInt(grace_minutes, 10) : 0)
      : (existingRep.grace_minutes ?? 0);

    if (!finalWorkStart || !finalWorkEnd) {
      return res.status(400).json({ error: 'صيغة موعد الحضور أو الانصراف غير صحيحة (HH:MM)' });
    }
    if (isNaN(finalGrace) || finalGrace < 0 || finalGrace > 180) {
      return res.status(400).json({ error: 'فترة السماح يجب أن تكون رقماً بين 0 و 180 دقيقة' });
    }

    await pool.request()
      .input('repId', sql.Int, repId)
      .input('name', sql.NVarChar, String(name).trim())
      .input('phone', sql.VarChar, phone || null)
      .input('type', sql.VarChar, type || 'retail')
      .input('classification', sql.VarChar, repCls)
      .input('zk_user_id', sql.VarChar, cleanZkId)
      .input('agency_id', sql.Int, agency_id || null)
      .input('supervisor_id', sql.Int, supervisor_id || null)
      .input('assigned_work_zone_id', sql.Int, zoneId)
      .input('allow_multi_location', sql.Bit, isMultiLoc)
      .input('attendance_mode', sql.VarChar(30), finalAttMode)
      .input('work_start_time', sql.VarChar(10), finalWorkStart)
      .input('work_end_time', sql.VarChar(10), finalWorkEnd)
      .input('grace_minutes', sql.Int, finalGrace)
      .query(`
        UPDATE representatives
        SET name = @name,
            phone = @phone,
            type = @type,
            classification = @classification,
            zk_user_id = @zk_user_id,
            agency_id = @agency_id,
            supervisor_id = @supervisor_id,
            assigned_work_zone_id = @assigned_work_zone_id,
            allow_multi_location = @allow_multi_location,
            attendance_mode = @attendance_mode,
            work_start_time = @work_start_time,
            work_end_time = @work_end_time,
            grace_minutes = @grace_minutes
        WHERE id = @repId
      `);

    if (zonesProvided) {
      await pool.request().input('repId', sql.Int, repId).query('DELETE FROM rep_work_zones WHERE rep_id = @repId');
      for (const zId of zoneIds) {
        await pool.request()
          .input('repId', sql.Int, repId)
          .input('zId', sql.Int, zId)
          .query('INSERT INTO rep_work_zones (rep_id, work_zone_id) VALUES (@repId, @zId)');
      }
    }

    if (cleanZkId) {
      await pool.request()
        .input('repId', sql.Int, repId)
        .input('zkId', sql.VarChar, cleanZkId)
        .query('UPDATE attendance_logs SET rep_id = @repId WHERE zk_user_id = @zkId AND (rep_id IS NULL OR rep_id <> @repId)');
    }

    await attendanceRouter.recalculateAttendanceForRep(pool, repId);

    // If rep code matches a supervisor or is supervisor_staff, update supervisors table too
    if (currentRepResult.recordset.length > 0 && currentRepResult.recordset[0].code) {
      const repCode = currentRepResult.recordset[0].code;
      await pool.request()
        .input('code', sql.VarChar, repCode)
        .input('name', sql.NVarChar, name)
        .query('UPDATE supervisors SET name = @name WHERE code = @code');
    }

    res.json({ message: 'تم تحديث بيانات الموظف/المندوب بنجاح' });
  } catch (error) {
    console.error('Error updating representative:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تحديث بيانات الموظف/المندوب' });
  }
});

// 3.2 PUT /api/reps/:id/password (Set/Change representative password) - Manager only
app.put('/api/reps/:id/password', async (req, res) => {
  const repId = req.params.id;
  const { password } = req.body;
  const userRole = req.headers['x-user-role'];

  if (userRole !== 'manager') {
    return res.status(403).json({ error: 'غير مسموح لغير المدراء بتعديل كلمة المرور للمناديب' });
  }

  if (!password || password.trim() === '') {
    return res.status(400).json({ error: 'كلمة المرور مطلوبة' });
  }

  try {
    const pool = getPool();

    // Verify representative exists
    const checkRep = await pool.request()
      .input('repId', sql.Int, repId)
      .query('SELECT id FROM representatives WHERE id = @repId');

    if (checkRep.recordset.length === 0) {
      return res.status(404).json({ error: 'المندوب غير موجود' });
    }

    const hashedPassword = bcrypt.hashSync(password, 10);

    await pool.request()
      .input('repId', sql.Int, repId)
      .input('password', sql.VarChar, hashedPassword)
      .query('UPDATE representatives SET password = @password WHERE id = @repId');

    res.json({ message: 'تم تحديث كلمة المرور للمندوب بنجاح' });
  } catch (error) {
    console.error('Error updating representative password:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تحديث كلمة المرور' });
  }
});

// 3.5 DELETE /api/reps/:id (Delete representative)
app.delete('/api/reps/:id', async (req, res) => {
  const repId = req.params.id;
  try {
    const pool = getPool();

    // Verify representative exists
    const checkRep = await pool.request()
      .input('repId', sql.Int, repId)
      .query('SELECT id FROM representatives WHERE id = @repId');

    if (checkRep.recordset.length === 0) {
      return res.status(404).json({ error: 'المندوب غير موجود' });
    }

    // Delete representative
    await pool.request()
      .input('repId', sql.Int, repId)
      .query('DELETE FROM representatives WHERE id = @repId');

    res.json({ message: 'تم حذف المندوب بنجاح' });
  } catch (error) {
    console.error('Error deleting representative:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حذف المندوب' });
  }
});

// 4. GET /api/reps/:id/transactions (Ledger/statement for a specific representative)
app.get('/api/reps/:id/transactions', async (req, res) => {
  const repId = req.params.id;
  const userRole = req.headers['x-user-role'];
  const userAgencyId = parseInt(req.headers['x-user-agency-id']);

  // Period filtering parameters
  const period = req.query.period; // 'current_month' (default for rep), 'all', 'custom'
  const monthParam = req.query.month;
  const yearParam = req.query.year;

  try {
    const pool = getPool();

    // Check if representative belongs to accountant's assigned agency
    if (userRole === 'accountant' && !isNaN(userAgencyId)) {
      const repAgencyCheck = await pool.request()
        .input('repId', sql.Int, repId)
        .query('SELECT agency_id FROM representatives WHERE id = @repId');

      if (repAgencyCheck.recordset.length === 0 || repAgencyCheck.recordset[0].agency_id !== userAgencyId) {
        return res.status(403).json({ error: 'غير مسموح لك بالاطلاع على حسابات مندوب من توكيل آخر' });
      }
    }

    // Fetch representative details with agency and supervisor
    const repResult = await pool.request()
      .input('repId', sql.Int, repId)
      .query(`
        SELECT r.id, r.code, r.name, r.phone, r.type, r.classification, r.created_at,
               a.name AS agency_name, a.code AS agency_code,
               s.name AS supervisor_name, s.code AS supervisor_code
        FROM representatives r
        LEFT JOIN agencies a ON r.agency_id = a.id
        LEFT JOIN supervisors s ON r.supervisor_id = s.id
        WHERE r.id = @repId
      `);

    if (repResult.recordset.length === 0) {
      return res.status(404).json({ error: 'المندوب غير موجود' });
    }

    const rep = repResult.recordset[0];

    // Determine if filtering by date period
    // Default for representative role is current month unless period === 'all'
    const isAllTime = (period === 'all');
    let startDate = null;
    let endDate = null;
    let targetMonth = null;
    let targetYear = null;

    if (!isAllTime) {
      const now = new Date();
      targetYear = yearParam ? parseInt(yearParam) : now.getFullYear();
      targetMonth = monthParam ? parseInt(monthParam) : (now.getMonth() + 1);

      const startMonthStr = String(targetMonth).padStart(2, '0');
      startDate = `${targetYear}-${startMonthStr}-01 00:00:00`;

      const nextMonthDate = new Date(targetYear, targetMonth, 1);
      const nextYear = nextMonthDate.getFullYear();
      const nextMonthStr = String(nextMonthDate.getMonth() + 1).padStart(2, '0');
      endDate = `${nextYear}-${nextMonthStr}-01 00:00:00`;
    }

    const txRequest = pool.request().input('repId', sql.Int, repId);

    let dateFilter = '';
    if (!isAllTime && startDate && endDate) {
      dateFilter = ' AND t.date >= @startDate AND t.date < @endDate ';
      txRequest.input('startDate', sql.VarChar, startDate);
      txRequest.input('endDate', sql.VarChar, endDate);
    }

    const txResult = await txRequest.query(`
      SELECT t.id, t.type, t.amount, t.date, t.notes, t.receipt_image, t.payment_method, t.withdrawal_sub_type, t.status,
             b.name AS bank_name,
             u.username AS creator_name, u2.username AS approver_name
      FROM transactions t
      LEFT JOIN banks b ON t.bank_id = b.id
      LEFT JOIN users u ON t.created_by = u.id
      LEFT JOIN users u2 ON t.approved_by = u2.id
      WHERE t.rep_id = @repId AND (t.status IS NULL OR t.status != 'rejected') ${dateFilter}
      ORDER BY t.date DESC
    `);

    // Revenue = deposits made BY the rep (توريد نقدية)
    // Disbursements = payments made TO the rep (راتب / سلفة / عمولة) — separate account, NOT deducted from revenue
    let cashDeposits = 0;
    let bankTransferDeposits = 0;
    let totalDisbursed = 0; // Money paid to the rep (salary, loan, etc.) — tracked separately

    txResult.recordset.forEach(tx => {
      if (tx.type === 'deposit' && (tx.status === 'approved' || tx.status === 'disbursed' || tx.status === null)) {
        if (tx.payment_method === 'bank_transfer') {
          bankTransferDeposits += Number(tx.amount);
        } else {
          cashDeposits += Number(tx.amount);
        }
      } else if (tx.type === 'withdrawal' && (tx.status === 'disbursed' || tx.status === null)) {
        // Withdrawal = disbursement FROM safe TO rep (salary/loan/commission)
        // This is a SEPARATE expense entry — does NOT reduce the rep's revenue/deposits
        totalDisbursed += Number(tx.amount);
      }
    });

    const totalDeposits = cashDeposits + bankTransferDeposits;
    // Balance = total revenue deposited by the rep (withdrawals are NOT deducted)
    const balance = totalDeposits;
    const cashBalance = cashDeposits;

    res.json({
      representative: rep,
      period: isAllTime ? 'all' : 'current_month',
      selectedMonth: targetMonth,
      selectedYear: targetYear,
      summary: {
        cashDeposits,
        bankTransferDeposits,
        totalDeposits,
        totalDisbursed,        // Salary/loan/commission paid to rep
        totalWithdrawals: totalDisbursed, // Keep backward compat key
        cashBalance,
        balance
      },
      transactions: txResult.recordset
    });
  } catch (error) {
    console.error('Error fetching rep ledger:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب كشف حساب المندوب' });
  }
});
// GET /api/reports/daily (Detailed report for manager by single date or date range)
app.get('/api/reports/daily', async (req, res) => {
  const dateParam = req.query.date;
  const startDate = (req.query.startDate || req.query.start_date || dateParam || '').trim();
  const endDate = (req.query.endDate || req.query.end_date || dateParam || startDate).trim();

  if (!startDate) {
    return res.status(400).json({ error: 'التاريخ مطلوب لتوليد التقرير' });
  }

  const isRange = startDate !== endDate;

  try {
    const pool = getPool();

    // 1. Fetch safe initial balance using unified helper
    const { safeInitialBalance } = await getSafeInitialData(pool);

    // 2. Calculate safe balance BEFORE startDate (Opening Safe Cash Balance)
    const safeBefore = await pool.request()
      .input('startDate', sql.VarChar, startDate)
      .query(`
        SELECT 
          ISNULL(SUM(CASE WHEN type = 'deposit' AND (payment_method = 'cash' OR payment_method IS NULL) THEN amount ELSE 0 END), 0) AS total_deposits,
          ISNULL(SUM(CASE 
            WHEN (type = 'withdrawal' AND (bank_id IS NULL OR payment_method = 'cash' OR payment_method IS NULL OR withdrawal_sub_type = 'bank_deposit') AND (status = 'disbursed' OR status IS NULL))
              OR (type = 'company_transfer' AND (payment_method = 'cash' OR payment_method IS NULL) AND (status IN ('approved', 'disbursed') OR status IS NULL))
            THEN amount ELSE 0 END), 0) AS total_withdrawals
        FROM transactions
        WHERE CAST(date AS DATE) < CAST(@startDate AS DATE) AND (
          (type = 'deposit' AND (status IN ('approved', 'disbursed') OR status IS NULL))
          OR (type = 'withdrawal' AND (bank_id IS NULL OR payment_method = 'cash' OR payment_method IS NULL OR withdrawal_sub_type = 'bank_deposit') AND (status = 'disbursed' OR status IS NULL))
          OR (type = 'company_transfer' AND (payment_method = 'cash' OR payment_method IS NULL) AND (status IN ('approved', 'disbursed') OR status IS NULL))
        )
      `);
    const openingSafeBalance = safeInitialBalance + Number(safeBefore.recordset[0].total_deposits) - Number(safeBefore.recordset[0].total_withdrawals);

    // 3. Fetch all transaction operations between startDate and endDate
    const dayTransactions = await pool.request()
      .input('startDate', sql.VarChar, startDate)
      .input('endDate', sql.VarChar, endDate)
      .query(`
        SELECT 
          t.id, t.rep_id, t.bank_id, t.company_id, t.type, t.payment_method, t.amount, t.date, t.notes, t.receipt_image, t.withdrawal_sub_type, t.status,
          r.name AS rep_name, r.code AS rep_code,
          b.name AS bank_name, b.code AS bank_code,
          c.name AS company_name, c.code AS company_code,
          u.username AS creator_name, u2.username AS approver_name
        FROM transactions t
        LEFT JOIN representatives r ON t.rep_id = r.id
        LEFT JOIN banks b ON t.bank_id = b.id
        LEFT JOIN companies c ON t.company_id = c.id
        LEFT JOIN users u ON t.created_by = u.id
        LEFT JOIN users u2 ON t.approved_by = u2.id
        WHERE CAST(t.date AS DATE) >= CAST(@startDate AS DATE) 
          AND CAST(t.date AS DATE) <= CAST(@endDate AS DATE) 
          AND (t.status IS NULL OR t.status != 'rejected')
        ORDER BY t.date ASC
      `);

    // 4. Fetch list of banks and compute their opening and closing balances for this period using unified logic
    const banksList = await pool.request().query('SELECT id, name, code, initial_balance, account_number FROM banks ORDER BY name');

    const banksSummary = [];
    for (const bank of banksList.recordset) {
      // Fetch all transactions for this bank up to endDate
      const bankTxsRes = await pool.request()
        .input('bankId', sql.Int, bank.id)
        .input('endDate', sql.VarChar, endDate)
        .query(`
          SELECT t.id, t.type, t.payment_method, t.amount, t.date, t.status, t.bank_id, t.to_bank_id
          FROM transactions t
          WHERE (t.bank_id = @bankId OR t.to_bank_id = @bankId)
            AND CAST(t.date AS DATE) <= CAST(@endDate AS DATE)
            AND (t.status IS NULL OR t.status != 'rejected')
          ORDER BY t.date ASC
        `);

      let openingBankBalance = Number(bank.initial_balance) || 0;
      let totalDepositsThisDay = 0;
      let totalWithdrawalsThisDay = 0;

      bankTxsRes.recordset.forEach(tx => {
        const txDateStr = tx.date ? new Date(tx.date).toISOString().split('T')[0] : '';
        const isBeforeStart = txDateStr < startDate;
        const isInPeriod = txDateStr >= startDate && txDateStr <= endDate;

        let isDeposit = false;
        let isWithdrawal = false;

        if (tx.type === 'bank_transfer' && (tx.status === 'approved' || tx.status === 'disbursed' || tx.status === null)) {
          if (Number(tx.to_bank_id) === Number(bank.id)) {
            isDeposit = true;
          } else if (Number(tx.bank_id) === Number(bank.id)) {
            isWithdrawal = true;
          }
        } else if (tx.type === 'withdrawal' && (tx.status === 'disbursed' || tx.status === null)) {
          if (tx.payment_method === 'bank_transfer') {
            isWithdrawal = true;
          } else {
            isDeposit = true;
          }
        } else if (tx.type === 'deposit') {
          if (tx.status === 'approved' || tx.status === 'disbursed' || tx.status === null) {
            if (tx.payment_method === 'bank_transfer') {
              isDeposit = true;
            } else if (tx.payment_method === 'cash' || !tx.payment_method) {
              isWithdrawal = true;
            }
          }
        } else if (tx.type === 'company_transfer' && (tx.status === 'approved' || tx.status === null)) {
          isWithdrawal = true;
        }

        const amt = Number(tx.amount) || 0;

        if (isBeforeStart) {
          if (isDeposit) openingBankBalance += amt;
          if (isWithdrawal) openingBankBalance -= amt;
        } else if (isInPeriod) {
          if (isDeposit) totalDepositsThisDay += amt;
          if (isWithdrawal) totalWithdrawalsThisDay += amt;
        }
      });

      const closingBankBalance = openingBankBalance + totalDepositsThisDay - totalWithdrawalsThisDay;

      banksSummary.push({
        id: bank.id,
        name: bank.name,
        code: bank.code,
        account_number: bank.account_number,
        openingBalance: openingBankBalance,
        deposits: totalDepositsThisDay,
        withdrawals: totalWithdrawalsThisDay,
        closingBalance: closingBankBalance
      });
    }

    // 5. Calculate safe metrics during this period
    const dayCashDeposits = dayTransactions.recordset
      .filter(t => t.type === 'deposit' && (t.payment_method === 'cash' || t.payment_method === null) && (t.status === 'approved' || t.status === 'disbursed' || t.status === null))
      .reduce((sum, t) => sum + Number(t.amount), 0);
    const dayCashWithdrawals = dayTransactions.recordset
      .filter(t =>
        (t.type === 'withdrawal' && (!t.bank_id || t.payment_method === 'cash' || t.payment_method === null || t.withdrawal_sub_type === 'bank_deposit') && (t.status === 'disbursed' || t.status === null))
        || (t.type === 'company_transfer' && (!t.bank_id || t.payment_method === 'cash' || t.payment_method === null) && (t.status === 'approved' || t.status === 'disbursed' || t.status === null))
      )
      .reduce((sum, t) => sum + Number(t.amount), 0);
    const closingSafeBalance = openingSafeBalance + dayCashDeposits - dayCashWithdrawals;

    const reportDateLabel = isRange ? `${startDate} إلى ${endDate}` : startDate;

    res.json({
      date: reportDateLabel,
      startDate,
      endDate,
      isRange,
      safeSummary: {
        openingBalance: openingSafeBalance,
        deposits: dayCashDeposits,
        withdrawals: dayCashWithdrawals,
        closingBalance: closingSafeBalance
      },
      banksSummary,
      transactions: dayTransactions.recordset
    });
  } catch (error) {
    console.error('Error generating report:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء إعداد التقرير' });
  }
});

// 5. GET /api/transactions (All transactions with filters)
app.get('/api/transactions', async (req, res) => {
  const { type, rep_id, bank_id, start_date, end_date, withdrawal_sub_type, status } = req.query;
  const userRole = req.headers['x-user-role'];
  const userAgencyId = parseInt(req.headers['x-user-agency-id']);

  try {
    const pool = getPool();
    let query = `
      SELECT t.id, t.rep_id, t.bank_id, t.to_bank_id, t.company_id, t.car_id, t.type, t.payment_method, t.amount, t.date, t.notes, t.receipt_image, t.withdrawal_sub_type, t.status,
             t.denom_200, t.denom_100, t.denom_50, t.denom_20, t.denom_10, t.denom_5, t.denom_1,
             r.name AS rep_name, r.code AS rep_code,
             b.name AS bank_name, b.code AS bank_code,
             b2.name AS to_bank_name, b2.code AS to_bank_code,
             c.name AS company_name, c.code AS company_code,
             car.plate_number AS car_plate_number, car.plate_letters AS car_plate_letters, car.plate_numbers AS car_plate_numbers,
             a.name AS agency_name, a.code AS agency_code,
             s.name AS supervisor_name, s.code AS supervisor_code,
             u.username AS creator_name, u2.username AS approver_name
      FROM transactions t
      LEFT JOIN representatives r ON t.rep_id = r.id
      LEFT JOIN banks b ON t.bank_id = b.id
      LEFT JOIN banks b2 ON t.to_bank_id = b2.id
      LEFT JOIN companies c ON t.company_id = c.id
      LEFT JOIN cars car ON t.car_id = car.id
      LEFT JOIN agencies a ON (r.agency_id = a.id OR t.agency_id = a.id)
      LEFT JOIN supervisors s ON r.supervisor_id = s.id
      LEFT JOIN users u ON t.created_by = u.id
      LEFT JOIN users u2 ON t.approved_by = u2.id
      WHERE 1=1
    `;

    const request = pool.request();

    if (userRole === 'accountant' && !isNaN(userAgencyId)) {
      query += ` AND (r.agency_id = @userAgencyId OR t.agency_id = @userAgencyId) `;
      request.input('userAgencyId', sql.Int, userAgencyId);
    }

    if (type) {
      query += ` AND t.type = @type`;
      request.input('type', sql.VarChar, type);
    }

    if (rep_id) {
      query += ` AND t.rep_id = @rep_id`;
      request.input('rep_id', sql.Int, rep_id);
    }

    if (bank_id) {
      query += ` AND (t.bank_id = @bank_id OR t.to_bank_id = @bank_id)`;
      request.input('bank_id', sql.Int, bank_id);
    }

    if (status) {
      if (status !== 'all') {
        query += ` AND t.status = @status`;
        request.input('status', sql.VarChar, status);
      }
    } else {
      query += ` AND (t.status IS NULL OR t.status != 'rejected')`;
    }

    if (withdrawal_sub_type) {
      if (withdrawal_sub_type === 'car') {
        query += ` AND (t.withdrawal_sub_type = 'car' OR t.withdrawal_sub_type LIKE 'car_%')`;
      } else {
        query += ` AND t.withdrawal_sub_type = @withdrawal_sub_type`;
        request.input('withdrawal_sub_type', sql.VarChar, withdrawal_sub_type);
      }
    }

    if (start_date) {
      query += ` AND t.date >= @start_date`;
      request.input('start_date', sql.VarChar, start_date + ' 00:00:00');
    }

    if (end_date) {
      query += ` AND t.date <= @end_date`;
      request.input('end_date', sql.VarChar, end_date + ' 23:59:59');
    }

    query += ` ORDER BY t.date DESC`;

    const result = await request.query(query);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching transactions:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب المعاملات' });
  }
});
// 6. POST /api/transactions (Add deposit with denominations check or withdrawal)
app.post('/api/transactions', async (req, res) => {
  const { rep_id, bank_id, to_bank_id, agency_id, company_id, type, amount, notes, denominations, payment_method, cash_amount, bank_transfer_amount, receipt_image_bank, withdrawal_sub_type, incomingDenominations, outgoingDenominations, car_id } = req.body;
  const userRole = req.headers['x-user-role'];
  const userId = parseInt(req.headers['x-user-id']);
  const userAgencyId = parseInt(req.headers['x-user-agency-id']);

  if (!type) {
    return res.status(400).json({ error: 'نوع العملية مطلوب' });
  }

  if (type !== 'deposit' && type !== 'withdrawal' && type !== 'exchange' && type !== 'company_transfer' && type !== 'bank_transfer') {
    return res.status(400).json({ error: 'نوع العملية غير صالح. يجب أن يكون توريد، صرف، تسوية، تحويل لشركة، أو تحويل بين البنوك' });
  }

  try {
    const pool = getPool();
    const date = new Date().toISOString().slice(0, 19).replace('T', ' ');

    const targetRepId = (userRole === 'representative') ? userId : (rep_id || null);

    // Debounce / duplicate request protection: check if identical request was processed within last 4 seconds
    const checkAmount = parseFloat(amount || (cash_amount ? (Number(cash_amount) + Number(bank_transfer_amount || 0)) : 0)) || 0;
    if (checkAmount > 0) {
      const dupQuery = await pool.request()
        .input('dupType', sql.VarChar, type)
        .input('dupRepId', sql.Int, targetRepId)
        .input('dupCreatedBy', sql.Int, isNaN(userId) ? null : userId)
        .input('dupAmount', sql.Decimal(18, 2), checkAmount)
        .query(`
          SELECT TOP 1 id FROM transactions WITH (NOLOCK)
          WHERE type = @dupType
            AND (rep_id = @dupRepId OR (@dupRepId IS NULL AND rep_id IS NULL))
            AND (created_by = @dupCreatedBy OR (@dupCreatedBy IS NULL AND created_by IS NULL))
            AND amount = @dupAmount
            AND date >= DATEADD(second, -4, GETDATE())
          ORDER BY id DESC
        `);

      if (dupQuery.recordset.length > 0) {
        const existingTxId = dupQuery.recordset[0].id;
        const txDetailsResult = await pool.request()
          .input('id', sql.Int, existingTxId)
          .query(`
            SELECT t.id, t.type, t.payment_method, t.amount, t.date, t.notes, t.status,
                   t.rep_id, t.bank_id,
                   r.name AS rep_name, r.code AS rep_code
            FROM transactions t
            LEFT JOIN representatives r ON t.rep_id = r.id
            WHERE t.id = @id
          `);

        return res.status(200).json({
          message: 'تم تسجيل المعاملة بنجاح',
          transaction: txDetailsResult.recordset[0]
        });
      }
    }

    // 1. If targetRepId is provided, verify representative exists
    // Additional validation: if withdrawal is car-related, ensure car_id is provided
    if (type === 'withdrawal' && withdrawal_sub_type && withdrawal_sub_type.startsWith('car')) {
      if (!car_id) {
        return res.status(400).json({ error: 'يجب تحديد السيارة للمعاملات المتعلقة بالسيارة' });
      }
    }
    if (targetRepId) {
      const repCheck = await pool.request()
        .input('repId', sql.Int, targetRepId)
        .query('SELECT id FROM representatives WHERE id = @repId');

      if (repCheck.recordset.length === 0) {
        return res.status(404).json({ error: 'المندوب المحدد غير موجود' });
      }
    }

    // Resolve agency
    let resolvedAgencyId = agency_id || null;
    if (targetRepId) {
      const repCheck = await pool.request()
        .input('repId', sql.Int, targetRepId)
        .query('SELECT agency_id FROM representatives WHERE id = @repId');
      if (repCheck.recordset.length > 0) {
        resolvedAgencyId = repCheck.recordset[0].agency_id;
      }
    }

    // Determine status
    let statusVal = 'approved';
    if (type === 'withdrawal') {
      statusVal = 'pending';
    } else if (type === 'deposit') {
      statusVal = (userRole === 'representative' ? 'pending_receipt' : 'approved');
    } else if (type === 'exchange') {
      statusVal = (userRole === 'manager' ? 'approved' : 'pending');
    } else if (type === 'company_transfer') {
      statusVal = (userRole === 'manager' ? 'approved' : 'pending');
    } else if (type === 'bank_transfer') {
      statusVal = (userRole === 'manager' ? 'approved' : 'pending');
    }

    // CHECK FOR BANK TRANSFER MODE (Inter-Bank Transfer)
    if (type === 'bank_transfer') {
      const amountNum = parseFloat(amount);
      if (!amount || isNaN(amountNum) || amountNum <= 0) {
        return res.status(400).json({ error: 'يرجى إدخال مبلغ صحيح أكبر من الصفر' });
      }

      if (!bank_id || !to_bank_id) {
        return res.status(400).json({ error: 'يرجى اختيار البنك المصدر والبنك المحول إليه' });
      }

      if (Number(bank_id) === Number(to_bank_id)) {
        return res.status(400).json({ error: 'لا يمكن التحويل من وإلى نفس الحساب البنكي' });
      }

      // Verify source bank exists
      const srcBankCheck = await pool.request()
        .input('bankId', sql.Int, bank_id)
        .query('SELECT id, name FROM banks WHERE id = @bankId');

      if (srcBankCheck.recordset.length === 0) {
        return res.status(404).json({ error: 'الحساب البنكي المصدر غير موجود' });
      }

      // Verify target bank exists
      const tgtBankCheck = await pool.request()
        .input('toBankId', sql.Int, to_bank_id)
        .query('SELECT id, name FROM banks WHERE id = @toBankId');

      if (tgtBankCheck.recordset.length === 0) {
        return res.status(404).json({ error: 'الحساب البنكي المحول إليه غير موجود' });
      }

      // Check source bank balance
      const banksRes = await pool.request().query(`
        SELECT 
          b.id, b.initial_balance,
          ISNULL(SUM(CASE
            WHEN t.type = 'withdrawal' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND ISNULL(t.withdrawal_sub_type, '') <> 'owner_repayment' AND t.bank_id = b.id THEN t.amount
            WHEN t.type = 'deposit' AND (t.payment_method = 'bank_transfer' OR t.withdrawal_sub_type = 'owner_funding') AND t.bank_id = b.id THEN t.amount
            WHEN t.type = 'bank_transfer' AND t.to_bank_id = b.id THEN t.amount
            ELSE 0 END), 0) AS total_deposits,
          ISNULL(SUM(CASE 
            WHEN t.type = 'deposit' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND ISNULL(t.withdrawal_sub_type, '') <> 'owner_funding' AND t.bank_id = b.id THEN t.amount 
            WHEN t.type = 'company_transfer' AND t.bank_id = b.id THEN t.amount
            WHEN t.type = 'withdrawal' AND (t.payment_method = 'bank_transfer' OR t.withdrawal_sub_type = 'owner_repayment') AND t.bank_id = b.id THEN t.amount
            WHEN t.type = 'bank_transfer' AND t.bank_id = b.id THEN t.amount
            ELSE 0 END), 0) AS total_withdrawals
        FROM banks b
        LEFT JOIN transactions t ON (b.id = t.bank_id OR b.id = t.to_bank_id) AND (
           (t.type = 'deposit' AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
           OR (t.type = 'withdrawal' AND (t.status = 'disbursed' OR t.status IS NULL))
           OR (t.type = 'company_transfer' AND (t.status = 'approved' OR t.status IS NULL))
           OR (t.type = 'bank_transfer' AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
        )
        WHERE b.id = ${Number(bank_id)}
        GROUP BY b.id, b.initial_balance
      `);

      if (banksRes.recordset.length > 0) {
        const bInfo = banksRes.recordset[0];
        const currentSrcBalance = Number(bInfo.initial_balance) + Number(bInfo.total_deposits) - Number(bInfo.total_withdrawals);
        if (amountNum > currentSrcBalance) {
          return res.status(400).json({ error: `رصيد البنك المصدر (${currentSrcBalance.toLocaleString('en-US')} ج.م) غير كافٍ لإتمام التحويل!` });
        }
      }

      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        const insertBt = await transaction.request()
          .input('bank_id', sql.Int, bank_id)
          .input('to_bank_id', sql.Int, to_bank_id)
          .input('type', sql.VarChar, 'bank_transfer')
          .input('payment_method', sql.VarChar, 'bank_transfer')
          .input('amount', sql.Decimal(18, 2), amountNum)
          .input('date', sql.DateTime, date)
          .input('notes', sql.NVarChar, notes || 'تحويل مباشر بين الحسابات البنكية')
          .input('created_by', sql.Int, isNaN(userId) ? null : userId)
          .input('car_id', sql.Int, null)
          .input('status', sql.VarChar, statusVal)
          .query(`
            INSERT INTO transactions (bank_id, to_bank_id, type, payment_method, amount, date, notes, status, created_by)
            OUTPUT INSERTED.id
            VALUES (@bank_id, @to_bank_id, @type, @payment_method, @amount, @date, @notes, @status, @created_by)
          `);

        const btId = insertBt.recordset[0].id;
        await transaction.commit();

        const txDetailsResult = await pool.request()
          .input('id', sql.Int, btId)
          .query(`
            SELECT t.id, t.type, t.payment_method, t.amount, t.date, t.notes, t.status,
                   t.bank_id, t.to_bank_id,
                   b.name AS bank_name, b.code AS bank_code,
                   b2.name AS to_bank_name, b2.code AS to_bank_code,
                   u.username AS creator_name, u2.username AS approver_name
            FROM transactions t
            LEFT JOIN banks b ON t.bank_id = b.id
            LEFT JOIN banks b2 ON t.to_bank_id = b2.id
            LEFT JOIN users u ON t.created_by = u.id
            LEFT JOIN users u2 ON t.approved_by = u2.id
            WHERE t.id = @id
          `);

        return res.status(201).json({
          message: statusVal === 'approved' ? 'تم تسجيل التحويل البنكي بنجاح' : 'تم تقديم طلب التحويل البنكي بنجاح وبانتظار موافقة المدير',
          transaction: txDetailsResult.recordset[0]
        });
      } catch (err) {
        await transaction.rollback();
        throw err;
      }
    }

    // CHECK FOR EXCHANGE MODE
    if (type === 'exchange') {
      if (!incomingDenominations || !outgoingDenominations) {
        return res.status(400).json({ error: 'الفئات النقدية المستلمة والمسلمة مطلوبة لعملية التسوية' });
      }

      const i200 = Number(incomingDenominations.denom_200) || 0;
      const i100 = Number(incomingDenominations.denom_100) || 0;
      const i50 = Number(incomingDenominations.denom_50) || 0;
      const i20 = Number(incomingDenominations.denom_20) || 0;
      const i10 = Number(incomingDenominations.denom_10) || 0;
      const i5 = Number(incomingDenominations.denom_5) || 0;
      const i1 = Number(incomingDenominations.denom_1) || 0;

      const o200 = Number(outgoingDenominations.denom_200) || 0;
      const o100 = Number(outgoingDenominations.denom_100) || 0;
      const o50 = Number(outgoingDenominations.denom_50) || 0;
      const o20 = Number(outgoingDenominations.denom_20) || 0;
      const o10 = Number(outgoingDenominations.denom_10) || 0;
      const o5 = Number(outgoingDenominations.denom_5) || 0;
      const o1 = Number(outgoingDenominations.denom_1) || 0;

      if (i200 < 0 || i100 < 0 || i50 < 0 || i20 < 0 || i10 < 0 || i5 < 0 || i1 < 0 ||
        o200 < 0 || o100 < 0 || o50 < 0 || o20 < 0 || o10 < 0 || o5 < 0 || o1 < 0) {
        return res.status(400).json({ error: 'لا يمكن إدخال قيم سالبة لفئات العملات' });
      }

      const incomingTotal = (i200 * 200) + (i100 * 100) + (i50 * 50) + (i20 * 20) + (i10 * 10) + (i5 * 5) + (i1 * 1);
      const outgoingTotal = (o200 * 200) + (o100 * 100) + (o50 * 50) + (o20 * 20) + (o10 * 10) + (o5 * 5) + (o1 * 1);

      if (incomingTotal === 0) {
        return res.status(400).json({ error: 'يجب تحديد فئات نقدية صحيحة للتسوية' });
      }

      if (incomingTotal !== outgoingTotal) {
        return res.status(400).json({
          error: `قيمة الفئات المستلمة (${incomingTotal.toLocaleString('ar-EG')} ج.م) لا تطابق قيمة الفئات المسلمة (${outgoingTotal.toLocaleString('ar-EG')} ج.م).`
        });
      }

      // Calculate net change for denominations
      const net200 = i200 - o200;
      const net100 = i100 - o100;
      const net50 = i50 - o50;
      const net20 = i20 - o20;
      const net10 = i10 - o10;
      const net5 = i5 - o5;
      const net1 = i1 - o1;

      // Start transaction block to insert and check denominations
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        // If status is 'approved' (i.e. manager created it directly), we must check available denominations in safe
        if (statusVal === 'approved') {
          // Fetch safe initial balance settings
          const initialBalanceResult = await transaction.request()
            .query("SELECT key_name, val FROM settings WHERE key_name LIKE 'safe_initial_%'");

          const initialDenoms = {
            denom_200: 0, denom_100: 0, denom_50: 0, denom_20: 0, denom_10: 0, denom_5: 0, denom_1: 0
          };

          initialBalanceResult.recordset.forEach(row => {
            const match = row.key_name.match(/^safe_initial_denom_(\d+)$/);
            if (match) {
              const denom = parseInt(match[1]);
              initialDenoms[`denom_${denom}`] = parseInt(row.val) || 0;
            }
          });

          // Fetch sum of all approved denominations
          const denomsResult = await transaction.request().query(`
            SELECT 
              ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_200 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_200 ELSE t.denom_200 END), 0) AS denom_200,
              ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_100 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_100 ELSE t.denom_100 END), 0) AS denom_100,
              ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_50 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_50 ELSE t.denom_50 END), 0) AS denom_50,
              ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_20 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_20 ELSE t.denom_20 END), 0) AS denom_20,
              ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_10 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_10 ELSE t.denom_10 END), 0) AS denom_10,
              ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_5 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_5 ELSE t.denom_5 END), 0) AS denom_5,
              ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_1 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_1 ELSE t.denom_1 END), 0) AS denom_1
            FROM transactions t WITH (UPDLOCK, TABLOCKX)
            WHERE (
              (t.type = 'deposit' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
              OR 
              (t.type = 'withdrawal' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND (t.status = 'disbursed' OR t.status IS NULL))
              OR
              (t.type = 'company_transfer' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
              OR
              (t.type = 'exchange' AND (t.status = 'approved' OR t.status IS NULL))
            )
          `);

          const denoms = [200, 100, 50, 20, 10, 5, 1];
          for (const denom of denoms) {
            const reqCount = outgoingDenominations[`denom_${denom}`] || 0;
            if (reqCount > 0) {
              const currentInDb = Number(denomsResult.recordset[0][`denom_${denom}`]) || 0;
              const currentInitial = initialDenoms[`denom_${denom}`] || 0;
              const totalAvailable = currentInDb + currentInitial;
              if (totalAvailable < reqCount) {
                await transaction.rollback();
                return res.status(400).json({
                  error: `رصيد فئة ${denom} ج.م بالخزينة الحالي هو ${totalAvailable} ورقة، وهو غير كافٍ لتسليم ${reqCount} ورقة المطلوب صرفها.`
                });
              }
            }
          }
        }

        // Insert exchange transaction
        const insertEx = await transaction.request()
          .input('rep_id', sql.Int, targetRepId)
          .input('bank_id', sql.Int, null)
          .input('agency_id', sql.Int, resolvedAgencyId)
          .input('type', sql.VarChar, 'exchange')
          .input('payment_method', sql.VarChar, 'cash')
          .input('amount', sql.Decimal(18, 2), incomingTotal)
          .input('date', sql.DateTime, date)
          .input('notes', sql.NVarChar, notes || 'تسوية فئات الخزينة')
          .input('denom_200', sql.Int, net200)
          .input('denom_100', sql.Int, net100)
          .input('denom_50', sql.Int, net50)
          .input('denom_20', sql.Int, net20)
          .input('denom_10', sql.Int, net10)
          .input('denom_5', sql.Int, net5)
          .input('denom_1', sql.Int, net1)
          .input('created_by', sql.Int, isNaN(userId) ? null : userId)
          .input('car_id', sql.Int, null)
          .input('status', sql.VarChar, statusVal)
          .query(`
            INSERT INTO transactions (rep_id, bank_id, agency_id, type, payment_method, amount, date, notes, status, created_by, car_id, denom_200, denom_100, denom_50, denom_20, denom_10, denom_5, denom_1)
            OUTPUT INSERTED.id
            VALUES (@rep_id, @bank_id, @agency_id, @type, @payment_method, @amount, @date, @notes, @status, @created_by, @car_id, @denom_200, @denom_100, @denom_50, @denom_20, @denom_10, @denom_5, @denom_1)
          `);

        const exchangeId = insertEx.recordset[0].id;
        await transaction.commit();

        const txDetailsResult = await pool.request()
          .input('id', sql.Int, exchangeId)
          .query(`
            SELECT t.id, t.rep_id, t.bank_id, t.type, t.payment_method, t.amount, t.date, t.notes, t.receipt_image, t.withdrawal_sub_type, t.status,
                   t.denom_200, t.denom_100, t.denom_50, t.denom_20, t.denom_10, t.denom_5, t.denom_1,
                   r.name AS rep_name, r.code AS rep_code,
                   b.name AS bank_name, b.code AS bank_code,
                   a.name AS agency_name, a.code AS agency_code,
                   s.name AS supervisor_name, s.code AS supervisor_code,
                   u.username AS creator_name, u2.username AS approver_name
            FROM transactions t
            LEFT JOIN representatives r ON t.rep_id = r.id
            LEFT JOIN banks b ON t.bank_id = b.id
            LEFT JOIN agencies a ON (r.agency_id = a.id OR t.agency_id = a.id)
            LEFT JOIN supervisors s ON r.supervisor_id = s.id
            LEFT JOIN users u ON t.created_by = u.id
            LEFT JOIN users u2 ON t.approved_by = u2.id
            WHERE t.id = @id
          `);

        return res.status(201).json({
          message: statusVal === 'approved' ? 'تم تسجيل التسوية بنجاح' : 'تم تقديم طلب التسوية بنجاح وبانتظار موافقة المدير',
          transaction: txDetailsResult.recordset[0]
        });
      } catch (err) {
        await transaction.rollback();
        throw err;
      }
    }

    // CHECK FOR SPLIT DEPOSIT MODE
    if (type === 'deposit' && (cash_amount !== undefined || bank_transfer_amount !== undefined)) {
      const cashAmt = Number(cash_amount) || 0;
      const bankAmt = Number(bank_transfer_amount) || 0;

      if (cashAmt < 0 || bankAmt < 0) {
        return res.status(400).json({ error: 'لا يمكن أن تكون قيمة المبالغ سالبة' });
      }

      if (cashAmt <= 0 && bankAmt <= 0) {
        return res.status(400).json({ error: 'يجب إدخال مبلغ صحيح للتوريد النقدي أو التحويل البنكي' });
      }

      // Validate bank account if there is a transfer portion
      if (bankAmt > 0) {
        if (!bank_id) {
          return res.status(400).json({ error: 'يجب تحديد الحساب البنكي للتوريد بالتحويل' });
        }
        const bankCheck = await pool.request()
          .input('bankId', sql.Int, bank_id)
          .query('SELECT id FROM banks WHERE id = @bankId');

        if (bankCheck.recordset.length === 0) {
          return res.status(404).json({ error: 'الحساب البنكي المحدد غير موجود' });
        }
      }

      // Validate cash denominations if there is a cash portion
      let d200 = 0, d100 = 0, d50 = 0, d20 = 0, d10 = 0, d5 = 0, d1 = 0;
      if (cashAmt > 0) {
        if (!denominations) {
          return res.status(400).json({ error: 'يجب تحديد الفئات النقدية للتوريد النقدي' });
        }
        d200 = Number(denominations.denom_200) || 0;
        d100 = Number(denominations.denom_100) || 0;
        d50 = Number(denominations.denom_50) || 0;
        d20 = Number(denominations.denom_20) || 0;
        d10 = Number(denominations.denom_10) || 0;
        d5 = Number(denominations.denom_5) || 0;
        d1 = Number(denominations.denom_1) || 0;

        if (d200 < 0 || d100 < 0 || d50 < 0 || d20 < 0 || d10 < 0 || d5 < 0 || d1 < 0) {
          return res.status(400).json({ error: 'لا يمكن إدخال قيم سالبة لفئات النقود' });
        }

        const calculatedTotal = (d200 * 200) + (d100 * 100) + (d50 * 50) + (d20 * 20) + (d10 * 10) + (d5 * 5) + (d1 * 1);
        if (Math.abs(calculatedTotal - cashAmt) > 0.01) {
          return res.status(400).json({
            error: `مجموع الفئات النقدية (${calculatedTotal.toLocaleString('ar-EG')} ج.م) لا يطابق قيمة المبلغ النقدي المراد توريده (${cashAmt.toLocaleString('ar-EG')} ج.م).`
          });
        }
      }

      // Execute Split Deposit within a Transaction
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        let cashId = null;
        let bankId = null;

        // Insert Cash portion if any
        if (cashAmt > 0) {
          const cashNotes = notes ? `${notes} (نقدي)` : 'توريد نقدي بالخزينة';
          const insertCash = await transaction.request()
            .input('rep_id', sql.Int, targetRepId)
            .input('bank_id', sql.Int, null)
            .input('agency_id', sql.Int, resolvedAgencyId)
            .input('type', sql.VarChar, 'deposit')
            .input('payment_method', sql.VarChar, 'cash')
            .input('amount', sql.Decimal(18, 2), cashAmt)
            .input('date', sql.DateTime, date)
            .input('notes', sql.NVarChar, cashNotes)
            .input('denom_200', sql.Int, d200)
            .input('denom_100', sql.Int, d100)
            .input('denom_50', sql.Int, d50)
            .input('denom_20', sql.Int, d20)
            .input('denom_10', sql.Int, d10)
            .input('denom_5', sql.Int, d5)
            .input('denom_1', sql.Int, d1)
            .input('created_by', sql.Int, (userRole === 'representative' || isNaN(userId)) ? null : userId)
            .input('status', sql.VarChar, statusVal)
            .query(`
              INSERT INTO transactions (rep_id, bank_id, agency_id, type, payment_method, amount, date, notes, status, created_by, denom_200, denom_100, denom_50, denom_20, denom_10, denom_5, denom_1)
              OUTPUT INSERTED.id
              VALUES (@rep_id, @bank_id, @agency_id, @type, @payment_method, @amount, @date, @notes, @status, @created_by, @denom_200, @denom_100, @denom_50, @denom_20, @denom_10, @denom_5, @denom_1)
            `);
          cashId = insertCash.recordset[0].id;
        }

        // Insert Bank Transfer portion if any
        if (bankAmt > 0) {
          let bankCommRate = 0;
          let bankCommAmt = 0;
          let bankNetAmt = bankAmt;

          if (bank_id) {
            const bankCommCheck = await transaction.request()
              .input('bId', sql.Int, bank_id)
              .query('SELECT commission_percent FROM banks WHERE id = @bId');
            if (bankCommCheck.recordset.length > 0) {
              bankCommRate = Number(bankCommCheck.recordset[0].commission_percent) || 0;
              if (bankCommRate > 0) {
                bankCommAmt = Math.round((bankAmt * (bankCommRate / 100)) * 100) / 100;
                bankNetAmt = Math.round((bankAmt - bankCommAmt) * 100) / 100;
              }
            }
          }

          const bankNotes = notes ? `${notes} (تحويل كاش)` : 'تحويل كاش / بنكي مباشر';
          const insertBank = await transaction.request()
            .input('rep_id', sql.Int, targetRepId)
            .input('bank_id', sql.Int, bank_id)
            .input('agency_id', sql.Int, resolvedAgencyId)
            .input('type', sql.VarChar, 'deposit')
            .input('payment_method', sql.VarChar, 'bank_transfer')
            .input('amount', sql.Decimal(18, 2), bankAmt)
            .input('commission_rate', sql.Decimal(5, 2), bankCommRate)
            .input('commission_amount', sql.Decimal(18, 2), bankCommAmt)
            .input('net_amount', sql.Decimal(18, 2), bankNetAmt)
            .input('date', sql.DateTime, date)
            .input('notes', sql.NVarChar, bankNotes)
            .input('receipt_image', sql.NVarChar, receipt_image_bank || null)
            .input('denom_200', sql.Int, 0)
            .input('denom_100', sql.Int, 0)
            .input('denom_50', sql.Int, 0)
            .input('denom_20', sql.Int, 0)
            .input('denom_10', sql.Int, 0)
            .input('denom_5', sql.Int, 0)
            .input('denom_1', sql.Int, 0)
            .input('created_by', sql.Int, (userRole === 'representative' || isNaN(userId)) ? null : userId)
            .input('status', sql.VarChar, statusVal)
            .query(`
              INSERT INTO transactions (rep_id, bank_id, agency_id, type, payment_method, amount, commission_rate, commission_amount, net_amount, date, notes, status, created_by, receipt_image, denom_200, denom_100, denom_50, denom_20, denom_10, denom_5, denom_1)
              OUTPUT INSERTED.id
              VALUES (@rep_id, @bank_id, @agency_id, @type, @payment_method, @amount, @commission_rate, @commission_amount, @net_amount, @date, @notes, @status, @created_by, @receipt_image, @denom_200, @denom_100, @denom_50, @denom_20, @denom_10, @denom_5, @denom_1)
            `);
          bankId = insertBank.recordset[0].id;
        }

        await transaction.commit();

        const createdTxs = [];
        const queryTxDetails = `
          SELECT t.id, t.rep_id, t.bank_id, t.type, t.payment_method, t.amount, t.commission_rate, t.commission_amount, t.net_amount, t.date, t.notes, t.withdrawal_sub_type, t.status,
                 t.denom_200, t.denom_100, t.denom_50, t.denom_20, t.denom_10, t.denom_5, t.denom_1,
                 r.name AS rep_name, r.code AS rep_code,
                 b.name AS bank_name, b.code AS bank_code,
                 a.name AS agency_name, a.code AS agency_code,
                 s.name AS supervisor_name, s.code AS supervisor_code,
                 u.username AS creator_name, u2.username AS approver_name
          FROM transactions t
          LEFT JOIN representatives r ON t.rep_id = r.id
          LEFT JOIN banks b ON t.bank_id = b.id
          LEFT JOIN agencies a ON (r.agency_id = a.id OR t.agency_id = a.id)
          LEFT JOIN supervisors s ON r.supervisor_id = s.id
          LEFT JOIN users u ON t.created_by = u.id
          LEFT JOIN users u2 ON t.approved_by = u2.id
          WHERE t.id = @id
        `;

        if (cashId) {
          const cashTxResult = await pool.request()
            .input('id', sql.Int, cashId)
            .query(queryTxDetails);
          if (cashTxResult.recordset.length > 0) {
            createdTxs.push(cashTxResult.recordset[0]);
          }
        }
        if (bankId) {
          const bankTxResult = await pool.request()
            .input('id', sql.Int, bankId)
            .query(queryTxDetails);
          if (bankTxResult.recordset.length > 0) {
            createdTxs.push(bankTxResult.recordset[0]);
          }
        }

        return res.status(201).json({
          message: 'تم تسجيل التوريد بنجاح',
          transactions: createdTxs
        });
      } catch (err) {
        await transaction.rollback();
        throw err;
      }
    }

    // FALLBACK TO SINGLE TRANSACTION MODE
    if (!amount || isNaN(amount) || Number(amount) <= 0) {
      return res.status(400).json({ error: 'المبلغ مطلوب وقيمة موجبة' });
    }

    const transactionAmount = Number(amount);
    const txPaymentMethod = (type === 'company_transfer' || type === 'withdrawal')
      ? (payment_method === 'bank_transfer' ? 'bank_transfer' : 'cash')
      : ((type === 'deposit' && payment_method === 'bank_transfer') ? 'bank_transfer' : 'cash');
    let d200 = 0, d100 = 0, d50 = 0, d20 = 0, d10 = 0, d5 = 0, d1 = 0;
    if (txPaymentMethod === 'cash') {
      const skipDenoms = (type === 'withdrawal') || (type === 'company_transfer');

      if (!skipDenoms) {
        if (!denominations) {
          return res.status(400).json({ error: 'يجب تحديد الفئات النقدية لهذه المعاملة' });
        }
        d200 = Number(denominations.denom_200) || 0;
        d100 = Number(denominations.denom_100) || 0;
        d50 = Number(denominations.denom_50) || 0;
        d20 = Number(denominations.denom_20) || 0;
        d10 = Number(denominations.denom_10) || 0;
        d5 = Number(denominations.denom_5) || 0;
        d1 = Number(denominations.denom_1) || 0;

        if (d200 < 0 || d100 < 0 || d50 < 0 || d20 < 0 || d10 < 0 || d5 < 0 || d1 < 0) {
          return res.status(400).json({ error: 'لا يمكن إدخال قيم سالبة لفئات النقود' });
        }

        const calculatedTotal = (d200 * 200) + (d100 * 100) + (d50 * 50) + (d20 * 20) + (d10 * 10) + (d5 * 5) + (d1 * 1);
        if (Math.abs(calculatedTotal - transactionAmount) > 0.01) {
          return res.status(400).json({
            error: `مجموع الفئات النقدية (${calculatedTotal.toLocaleString('ar-EG')} ج.م) لا يطابق قيمة المعاملة (${transactionAmount.toLocaleString('ar-EG')} ج.م).`
          });
        }
      }
    }

    // Execute single withdrawal or direct transaction inside a locked transaction block
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
      // 1.2. If bank_id is provided, verify bank exists inside transaction context
      if (bank_id) {
        const bankCheck = await transaction.request()
          .input('bankId', sql.Int, bank_id)
          .query('SELECT id FROM banks WHERE id = @bankId');

        if (bankCheck.recordset.length === 0) {
          await transaction.rollback();
          return res.status(404).json({ error: 'الحساب البنكي المحدد غير موجود' });
        }
      }

      // Check bank balance for bank transfer withdrawals
      if (type === 'withdrawal' && txPaymentMethod === 'bank_transfer') {
        if (!bank_id) {
          await transaction.rollback();
          return res.status(400).json({ error: 'يجب تحديد الحساب البنكي المصدر للصرف البنكي' });
        }

        const currentBankBalance = await getCalculatedBankBalance(transaction, bank_id);

        if (currentBankBalance < transactionAmount) {
          await transaction.rollback();
          return res.status(400).json({
            error: `رصيد الحساب البنكي المتاح هو ${currentBankBalance.toLocaleString('ar-EG', { minimumFractionDigits: 2 })} جنيه مصري، وهو غير كافٍ لإتمام عملية الصرف البنكي بقيمة ${transactionAmount.toLocaleString('ar-EG', { minimumFractionDigits: 2 })} جنيه مصري.`
          });
        }
      }

      // 1.3 If company_transfer, verify company exists and check bank balance if approved
      if (type === 'company_transfer') {
        if (!company_id) {
          await transaction.rollback();
          return res.status(400).json({ error: 'يجب تحديد الشركة المستلمة' });
        }
        // For company transfers, bank_id is required only for bank transfers
        if (txPaymentMethod !== 'cash' && !bank_id) {
          await transaction.rollback();
          return res.status(400).json({ error: 'يجب تحديد الحساب البنكي المصدر للتحويل' });
        }

        const companyCheck = await transaction.request()
          .input('companyId', sql.Int, company_id)
          .query('SELECT id FROM companies WHERE id = @companyId');

        if (companyCheck.recordset.length === 0) {
          await transaction.rollback();
          return res.status(404).json({ error: 'الشركة المحددة غير موجودة' });
        }

        if (txPaymentMethod !== 'cash') {
          const currentBankBalance = await getCalculatedBankBalance(transaction, bank_id);

          if (currentBankBalance < transactionAmount) {
            await transaction.rollback();
            return res.status(400).json({
              error: `رصيد الحساب البنكي المتاح هو ${currentBankBalance.toLocaleString('ar-EG', { minimumFractionDigits: 2 })} جنيه مصري، وهو غير كافٍ لإتمام عملية التحويل للشركة بقيمة ${transactionAmount.toLocaleString('ar-EG', { minimumFractionDigits: 2 })} جنيه مصري.`
            });
          }
        }
      }

      // 2. Verify CASH safe balance if it is a cash withdrawal or a cash company transfer that is approved
      const isCashOut = (type === 'withdrawal' && (txPaymentMethod === 'cash' || withdrawal_sub_type === 'bank_deposit') && (statusVal === 'approved' || statusVal === 'disbursed')) ||
        (type === 'company_transfer' && txPaymentMethod === 'cash' && (statusVal === 'approved' || statusVal === null));
      if (isCashOut) {
        const currentCashBalance = await getSafeCashBalance(transaction);

        if (currentCashBalance < transactionAmount) {
          await transaction.rollback();
          return res.status(400).json({
            error: `رصيد الخزينة النقدية الحالي هو ${currentCashBalance.toLocaleString('ar-EG', { minimumFractionDigits: 2 })} جنيه. الرصيد غير كافٍ لإتمام عملية الصرف بقيمة ${transactionAmount.toLocaleString('ar-EG', { minimumFractionDigits: 2 })} جنيه.`
          });
        }
      }

      // 3. Insert transaction
      let singleCommRate = 0;
      let singleCommAmt = 0;
      let singleNetAmt = transactionAmount;

      if (type === 'deposit' && txPaymentMethod === 'bank_transfer' && bank_id) {
        const bankCommCheck = await transaction.request()
          .input('bId', sql.Int, bank_id)
          .query('SELECT commission_percent FROM banks WHERE id = @bId');
        if (bankCommCheck.recordset.length > 0) {
          singleCommRate = Number(bankCommCheck.recordset[0].commission_percent) || 0;
          if (singleCommRate > 0) {
            singleCommAmt = Math.round((transactionAmount * (singleCommRate / 100)) * 100) / 100;
            singleNetAmt = Math.round((transactionAmount - singleCommAmt) * 100) / 100;
          }
        }
      }

      const insertSingle = await transaction.request()
        .input('rep_id', sql.Int, targetRepId)
        .input('bank_id', sql.Int, bank_id || null)
        .input('company_id', sql.Int, company_id || null)
        .input('agency_id', sql.Int, resolvedAgencyId)
        .input('type', sql.VarChar, type)
        .input('payment_method', sql.VarChar, txPaymentMethod)
        .input('amount', sql.Decimal(18, 2), transactionAmount)
        .input('commission_rate', sql.Decimal(5, 2), singleCommRate)
        .input('commission_amount', sql.Decimal(18, 2), singleCommAmt)
        .input('net_amount', sql.Decimal(18, 2), singleNetAmt)
        .input('date', sql.DateTime, date)
        .input('notes', sql.NVarChar, notes || null)
        .input('withdrawal_sub_type', sql.NVarChar, withdrawal_sub_type || null)
        .input('denom_200', sql.Int, d200)
        .input('denom_100', sql.Int, d100)
        .input('denom_50', sql.Int, d50)
        .input('denom_20', sql.Int, d20)
        .input('denom_10', sql.Int, d10)
        .input('denom_5', sql.Int, d5)
        .input('denom_1', sql.Int, d1)
        .input('status', sql.VarChar, statusVal)
        .input('created_by', sql.Int, (userRole === 'representative' || isNaN(userId)) ? null : userId)
        .input('car_id', sql.Int, car_id || null)
        .query(`
          INSERT INTO transactions (rep_id, bank_id, company_id, agency_id, type, payment_method, amount, commission_rate, commission_amount, net_amount, date, notes, withdrawal_sub_type, denom_200, denom_100, denom_50, denom_20, denom_10, denom_5, denom_1, status, created_by, car_id)
          OUTPUT INSERTED.id
          VALUES (@rep_id, @bank_id, @company_id, @agency_id, @type, @payment_method, @amount, @commission_rate, @commission_amount, @net_amount, @date, @notes, @withdrawal_sub_type, @denom_200, @denom_100, @denom_50, @denom_20, @denom_10, @denom_5, @denom_1, @status, @created_by, @car_id)
        `);

      const singleId = insertSingle.recordset[0].id;
      await transaction.commit();

      const txResult = await pool.request()
        .input('id', sql.Int, singleId)
        .query(`
          SELECT t.id, t.rep_id, t.bank_id, t.company_id, t.type, t.payment_method, t.amount, t.commission_rate, t.commission_amount, t.net_amount, t.date, t.notes, t.receipt_image, t.withdrawal_sub_type, t.status,
                 t.denom_200, t.denom_100, t.denom_50, t.denom_20, t.denom_10, t.denom_5, t.denom_1,
                 r.name AS rep_name, r.code AS rep_code,
                 b.name AS bank_name, b.code AS bank_code,
                 c.name AS company_name, c.code AS company_code,
                 a.name AS agency_name, a.code AS agency_code,
                 s.name AS supervisor_name, s.code AS supervisor_code,
                 u.username AS creator_name, u2.username AS approver_name
          FROM transactions t
          LEFT JOIN representatives r ON t.rep_id = r.id
          LEFT JOIN banks b ON t.bank_id = b.id
          LEFT JOIN companies c ON t.company_id = c.id
          LEFT JOIN agencies a ON (r.agency_id = a.id OR t.agency_id = a.id)
          LEFT JOIN supervisors s ON r.supervisor_id = s.id
          LEFT JOIN users u ON t.created_by = u.id
          LEFT JOIN users u2 ON t.approved_by = u2.id
          WHERE t.id = @id
        `);

      res.status(201).json({
        message: statusVal === 'pending'
          ? (type === 'company_transfer' ? 'تم تسجيل طلب التحويل للشركة وبانتظار موافقة المدير' : 'تم تسجيل طلب الصرف وبانتظار موافقة المدير')
          : statusVal === 'pending_receipt'
            ? 'تم تقديم طلب التوريد بنجاح وبانتظار استلام الحسابات'
            : 'تم تسجيل العملية بنجاح',
        status: statusVal,
        transaction: txResult.recordset[0]
      });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error creating transaction:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حفظ المعاملة' });
  }
});

// GET /api/transactions/pending (List all transactions with status 'pending') - Manager only
app.get('/api/transactions/pending', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query(`
      SELECT t.id, t.rep_id, t.bank_id, t.company_id, t.agency_id, t.car_id, t.type, t.payment_method, t.amount, t.date, t.notes, t.receipt_image, t.withdrawal_sub_type, t.status,
             t.denom_200, t.denom_100, t.denom_50, t.denom_20, t.denom_10, t.denom_5, t.denom_1,
             r.name AS rep_name, r.code AS rep_code,
             b.name AS bank_name, b.code AS bank_code, b.account_number AS bank_account_number,
             c.name AS company_name, c.code AS company_code,
             a.name AS agency_name, a.code AS agency_code,
             s.name AS supervisor_name, s.code AS supervisor_code,
             car.plate_number AS car_plate_number, car.driver_name AS car_driver_name, car.odometer_km AS car_odometer_km,
             u.username AS creator_name, u2.username AS approver_name
      FROM transactions t
      LEFT JOIN representatives r ON t.rep_id = r.id
      LEFT JOIN banks b ON t.bank_id = b.id
      LEFT JOIN companies c ON t.company_id = c.id
      LEFT JOIN agencies a ON (r.agency_id = a.id OR t.agency_id = a.id)
      LEFT JOIN supervisors s ON r.supervisor_id = s.id
      LEFT JOIN cars car ON t.car_id = car.id
      LEFT JOIN users u ON t.created_by = u.id
      LEFT JOIN users u2 ON t.approved_by = u2.id
      WHERE t.status = 'pending'
      ORDER BY t.date DESC
    `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching pending transactions:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب الطلبات المعلقة' });
  }
});

// GET /api/transactions/rejected (List all transactions with status 'rejected')
app.get('/api/transactions/rejected', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query(`
      SELECT t.id, t.rep_id, t.bank_id, t.company_id, t.agency_id, t.car_id, t.type, t.payment_method, t.amount, t.date, t.notes, t.receipt_image, t.withdrawal_sub_type, t.status,
             t.denom_200, t.denom_100, t.denom_50, t.denom_20, t.denom_10, t.denom_5, t.denom_1,
             r.name AS rep_name, r.code AS rep_code,
             b.name AS bank_name, b.code AS bank_code, b.account_number AS bank_account_number,
             c.name AS company_name, c.code AS company_code,
             a.name AS agency_name, a.code AS agency_code,
             s.name AS supervisor_name, s.code AS supervisor_code,
             car.plate_number AS car_plate_number, car.driver_name AS car_driver_name, car.odometer_km AS car_odometer_km,
             u.username AS creator_name, u2.username AS approver_name
      FROM transactions t
      LEFT JOIN representatives r ON t.rep_id = r.id
      LEFT JOIN banks b ON t.bank_id = b.id
      LEFT JOIN companies c ON t.company_id = c.id
      LEFT JOIN agencies a ON (r.agency_id = a.id OR t.agency_id = a.id)
      LEFT JOIN supervisors s ON r.supervisor_id = s.id
      LEFT JOIN cars car ON t.car_id = car.id
      LEFT JOIN users u ON t.created_by = u.id
      LEFT JOIN users u2 ON t.approved_by = u2.id
      WHERE t.status = 'rejected'
      ORDER BY t.date DESC
    `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching rejected transactions:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب الطلبات المرفوضة' });
  }
});


// POST /api/transactions/:id/approve - Approve a pending withdrawal - Manager only
app.post('/api/transactions/:id/approve', async (req, res) => {
  const txId = req.params.id;
  const userId = parseInt(req.headers['x-user-id']);

  try {
    const pool = getPool();

    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
      // Find transaction
      const txResult = await transaction.request()
        .input('txId', sql.Int, txId)
        .query('SELECT * FROM transactions WITH (UPDLOCK) WHERE id = @txId');

      if (txResult.recordset.length === 0) {
        await transaction.rollback();
        return res.status(404).json({ error: 'العملية غير موجودة' });
      }

      const tx = txResult.recordset[0];
      if (tx.status !== 'pending' && tx.status !== 'rejected') {
        await transaction.rollback();
        return res.status(400).json({ error: 'هذه العملية تم البت فيها بالفعل' });
      }

      // Balance check for withdrawals
      if (tx.type === 'withdrawal') {
        const isBankOut = tx.payment_method === 'bank_transfer' && tx.withdrawal_sub_type !== 'bank_deposit';
        if (isBankOut) {
          if (!tx.bank_id) {
            await transaction.rollback();
            return res.status(400).json({ error: 'الحساب البنكي غير محدد للعملية' });
          }
          const currentBankBalance = await getCalculatedBankBalance(transaction, tx.bank_id);

          if (currentBankBalance < Number(tx.amount)) {
            await transaction.rollback();
            return res.status(400).json({
              error: `لا يمكن الموافقة. رصيد الحساب البنكي الحالي (${currentBankBalance.toLocaleString('ar-EG')} ج.م) أقل من مبلغ الصرف (${Number(tx.amount).toLocaleString('ar-EG')} ج.م).`
            });
          }
        } else {
          const currentCashBalance = await getSafeCashBalance(transaction);

          if (currentCashBalance < Number(tx.amount)) {
            await transaction.rollback();
            return res.status(400).json({
              error: `لا يمكن الموافقة. رصيد الخزينة الحالي (${currentCashBalance.toLocaleString('ar-EG')} ج.م) أقل من مبلغ الصرف (${Number(tx.amount).toLocaleString('ar-EG')} ج.م).`
            });
          }
        }
      }
      // Balance check for cash safe exchanges
      if (tx.type === 'exchange') {
        // Fetch safe initial balance settings
        const initialBalanceResult = await transaction.request()
          .query("SELECT key_name, val FROM settings WHERE key_name LIKE 'safe_initial_%'");

        const initialDenoms = {
          denom_200: 0, denom_100: 0, denom_50: 0, denom_20: 0, denom_10: 0, denom_5: 0, denom_1: 0
        };

        initialBalanceResult.recordset.forEach(row => {
          const match = row.key_name.match(/^safe_initial_denom_(\d+)$/);
          if (match) {
            const denom = parseInt(match[1]);
            initialDenoms[`denom_${denom}`] = parseInt(row.val) || 0;
          }
        });

        // Fetch sum of all approved denominations
        const denomsResult = await transaction.request().query(`
          SELECT 
            ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_200 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_200 ELSE t.denom_200 END), 0) AS denom_200,
            ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_100 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_100 ELSE t.denom_100 END), 0) AS denom_100,
            ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_50 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_50 ELSE t.denom_50 END), 0) AS denom_50,
            ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_20 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_20 ELSE t.denom_20 END), 0) AS denom_20,
            ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_10 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_10 ELSE t.denom_10 END), 0) AS denom_10,
            ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_5 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_5 ELSE t.denom_5 END), 0) AS denom_5,
            ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_1 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_1 ELSE t.denom_1 END), 0) AS denom_1
          FROM transactions t WITH (UPDLOCK, TABLOCKX)
          WHERE (
            (t.type = 'deposit' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
            OR 
            (t.type = 'withdrawal' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND (t.status = 'disbursed' OR t.status IS NULL))
            OR
            (t.type = 'company_transfer' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
            OR
            (t.type = 'exchange' AND (t.status = 'approved' OR t.status IS NULL))
          )
        `);

        // Outgoing denominations are negative values in tx
        const outgoingDenoms = {
          200: tx.denom_200 < 0 ? Math.abs(tx.denom_200) : 0,
          100: tx.denom_100 < 0 ? Math.abs(tx.denom_100) : 0,
          50: tx.denom_50 < 0 ? Math.abs(tx.denom_50) : 0,
          20: tx.denom_20 < 0 ? Math.abs(tx.denom_20) : 0,
          10: tx.denom_10 < 0 ? Math.abs(tx.denom_10) : 0,
          5: tx.denom_5 < 0 ? Math.abs(tx.denom_5) : 0,
          1: tx.denom_1 < 0 ? Math.abs(tx.denom_1) : 0,
        };

        const denoms = [200, 100, 50, 20, 10, 5, 1];
        for (const denom of denoms) {
          const reqCount = outgoingDenoms[denom];
          if (reqCount > 0) {
            const currentInDb = Number(denomsResult.recordset[0][`denom_${denom}`]) || 0;
            const currentInitial = initialDenoms[`denom_${denom}`] || 0;
            const totalAvailable = currentInDb + currentInitial;
            if (totalAvailable < reqCount) {
              await transaction.rollback();
              return res.status(400).json({
                error: `لا يمكن الموافقة على طلب الفك. رصيد فئة ${denom} ج.م بالخزينة الحالي هو ${totalAvailable} ورقة، وهو غير كافٍ لتسليم ${reqCount} ورقة المطلوب صرفها.`
              });
            }
          }
        }
      }

      // Balance check for company transfers
      if (tx.type === 'company_transfer') {
        if (tx.payment_method === 'cash' || tx.payment_method === null) {
          // Cash safe transfer: verify cash safe balance similar to withdrawal
          const currentCashBalance = await getSafeCashBalance(transaction);
          if (currentCashBalance < Number(tx.amount)) {
            await transaction.rollback();
            return res.status(400).json({
              error: `لا يمكن الموافقة. رصيد الخزينة الحالي (${currentCashBalance.toLocaleString('ar-EG')} ج.م) أقل من مبلغ التحويل إلى الشركة (${Number(tx.amount).toLocaleString('ar-EG')} ج.م).`
            });
          }
        } else {
          const bankId = tx.bank_id;
          if (!bankId) {
            await transaction.rollback();
            return res.status(400).json({ error: 'الحساب البنكي غير محدد لهذه المعاملة' });
          }

          const currentBankBalance = await getCalculatedBankBalance(transaction, bankId);

          if (currentBankBalance < Number(tx.amount)) {
            await transaction.rollback();
            return res.status(400).json({
              error: `لا يمكن الموافقة. رصيد الحساب البنكي الحالي هو ${currentBankBalance.toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م وهو غير كافٍ لإتمام عملية التحويل للشركة بقيمة ${Number(tx.amount).toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م.`
            });
          }
        }
      }

      // Update status to approved
      await transaction.request()
        .input('txId', sql.Int, txId)
        .input('approvedBy', sql.Int, isNaN(userId) ? null : userId)
        .query(`
          UPDATE transactions 
          SET status = 'approved', approved_by = @approvedBy 
          WHERE id = @txId
        `);

      await transaction.commit();
      logAuditLog(req, 'موافقة المدير على العملية', 'transaction', parseInt(txId), { status: 'approved' });
      res.json({ message: 'تمت الموافقة على العملية بنجاح' });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error approving transaction:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء الموافقة على العملية' });
  }
});

// POST /api/transactions/:id/reject - Reject a pending withdrawal - Manager only
app.post('/api/transactions/:id/reject', async (req, res) => {
  const txId = req.params.id;
  try {
    const pool = getPool();
    const checkTx = await pool.request()
      .input('txId', sql.Int, txId)
      .query('SELECT status FROM transactions WHERE id = @txId');

    if (checkTx.recordset.length === 0) {
      return res.status(404).json({ error: 'العملية غير موجودة' });
    }

    if (checkTx.recordset[0].status !== 'pending') {
      return res.status(400).json({ error: 'هذه العملية تم البت فيها بالفعل' });
    }

    await pool.request()
      .input('txId', sql.Int, txId)
      .query("UPDATE transactions SET status = 'rejected' WHERE id = @txId");

    logAuditLog(req, 'رفض طلب العملية', 'transaction', parseInt(txId), { status: 'rejected' });
    res.json({ message: 'تم رفض العملية بنجاح' });
  } catch (error) {
    console.error('Error rejecting transaction:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء رفض العملية' });
  }
});

// POST /api/transactions/bulk-approve - Bulk approve pending transactions - Manager only
app.post('/api/transactions/bulk-approve', async (req, res) => {
  const { ids } = req.body;
  const userId = parseInt(req.headers['x-user-id']);

  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'لم يتم تحديد أي عمليات للاعتماد' });
  }

  try {
    const pool = getPool();
    let approvedCount = 0;
    const errors = [];

    for (const txId of ids) {
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        const txResult = await transaction.request()
          .input('txId', sql.Int, txId)
          .query('SELECT * FROM transactions WITH (UPDLOCK) WHERE id = @txId');

        if (txResult.recordset.length === 0) {
          await transaction.rollback();
          errors.push(`العملية رقم TX-${String(txId).padStart(6, '0')} غير موجودة`);
          continue;
        }

        const tx = txResult.recordset[0];
        if (tx.status !== 'pending' && tx.status !== 'rejected') {
          await transaction.rollback();
          errors.push(`العملية رقم TX-${String(txId).padStart(6, '0')} تم البت فيها مسبقاً`);
          continue;
        }

        // Balance check for withdrawals
        if (tx.type === 'withdrawal') {
          const isBankOut = tx.payment_method === 'bank_transfer' && tx.withdrawal_sub_type !== 'bank_deposit';
          if (isBankOut) {
            if (!tx.bank_id) {
              await transaction.rollback();
              errors.push(`العملية TX-${String(txId).padStart(6, '0')}: الحساب البنكي غير محدد`);
              continue;
            }
            const currentBankBalance = await getCalculatedBankBalance(transaction, tx.bank_id);
            if (currentBankBalance < Number(tx.amount)) {
              await transaction.rollback();
              errors.push(`العملية TX-${String(txId).padStart(6, '0')}: رصيد الحساب البنكي غير كافٍ`);
              continue;
            }
          } else {
            const currentCashBalance = await getSafeCashBalance(transaction);
            if (currentCashBalance < Number(tx.amount)) {
              await transaction.rollback();
              errors.push(`العملية TX-${String(txId).padStart(6, '0')}: رصيد الخزينة غير كافٍ`);
              continue;
            }
          }
        }

        // Balance check for company transfers
        if (tx.type === 'company_transfer') {
          if (tx.payment_method === 'cash' || tx.payment_method === null) {
            const currentCashBalance = await getSafeCashBalance(transaction);
            if (currentCashBalance < Number(tx.amount)) {
              await transaction.rollback();
              errors.push(`العملية TX-${String(txId).padStart(6, '0')}: رصيد الخزينة غير كافٍ للتحويل للشركة`);
              continue;
            }
          } else {
            if (!tx.bank_id) {
              await transaction.rollback();
              errors.push(`العملية TX-${String(txId).padStart(6, '0')}: الحساب البنكي غير محدد للتحويل`);
              continue;
            }
            const currentBankBalance = await getCalculatedBankBalance(transaction, tx.bank_id);
            if (currentBankBalance < Number(tx.amount)) {
              await transaction.rollback();
              errors.push(`العملية TX-${String(txId).padStart(6, '0')}: رصيد الحساب البنكي غير كافٍ للتحويل`);
              continue;
            }
          }
        }

        // Owner Account transactions approval handling if applicable
        if (tx.withdrawal_sub_type === 'owner_repayment') {
          const depRes = await transaction.request().query(`
            SELECT ISNULL(SUM(amount), 0) AS total_deposited
            FROM transactions WHERE withdrawal_sub_type = 'owner_funding' AND (status IN ('approved', 'disbursed') OR status IS NULL)
          `);
          const repRes = await transaction.request().query(`
            SELECT ISNULL(SUM(amount), 0) AS total_repaid
            FROM transactions WHERE withdrawal_sub_type = 'owner_repayment' AND (status IN ('approved', 'disbursed') OR status IS NULL)
          `);
          const netOwed = (Number(depRes.recordset[0]?.total_deposited) || 0) - (Number(repRes.recordset[0]?.total_repaid) || 0);

          if (Number(tx.amount) > netOwed) {
            await transaction.rollback();
            errors.push(`العملية TX-${String(txId).padStart(6, '0')}: المبلغ يتجاوز صافي مستحقات المالك الحالية`);
            continue;
          }
        }

        await transaction.request()
          .input('txId', sql.Int, txId)
          .input('approvedBy', sql.Int, isNaN(userId) ? null : userId)
          .query("UPDATE transactions SET status = 'approved', approved_by = @approvedBy WHERE id = @txId");

        await transaction.commit();
        approvedCount++;
        try {
          logAuditLog(req, 'موافقة جماعية على عملية', 'transaction', parseInt(txId), { status: 'approved' });
        } catch (aErr) { }
      } catch (err) {
        await transaction.rollback();
        errors.push(`العملية TX-${String(txId).padStart(6, '0')}: حدث خطأ غير متوقع`);
      }
    }

    res.json({
      message: `تمت الموافقة الجماعية على ${approvedCount} من أصل ${ids.length} طلب بنجاح!`,
      approvedCount,
      errors
    });
  } catch (error) {
    console.error('Error in bulk-approve transactions:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء الاعتماد الجماعي للطلبات' });
  }
});

// POST /api/transactions/bulk-reject - Bulk reject pending transactions - Manager only
app.post('/api/transactions/bulk-reject', async (req, res) => {
  const { ids } = req.body;
  const userId = parseInt(req.headers['x-user-id']);

  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'لم يتم تحديد أي عمليات للرفض' });
  }

  try {
    const pool = getPool();
    let rejectedCount = 0;

    for (const txId of ids) {
      const result = await pool.request()
        .input('txId', sql.Int, txId)
        .input('approvedBy', sql.Int, isNaN(userId) ? null : userId)
        .query("UPDATE transactions SET status = 'rejected', approved_by = @approvedBy WHERE id = @txId AND status = 'pending'");

      if (result.rowsAffected[0] > 0) {
        rejectedCount++;
        try {
          logAuditLog(req, 'رفض جماعي لطلب عملية', 'transaction', parseInt(txId), { status: 'rejected' });
        } catch (aErr) { }
      }
    }

    res.json({
      message: `تم رفض ${rejectedCount} طلب بنجاح ونقلها لأرشيف المرفوضات!`,
      rejectedCount
    });
  } catch (error) {
    console.error('Error in bulk-reject transactions:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء الرفض الجماعي للطلبات' });
  }
});

// POST /api/transactions/:id/receive - Confirm receipt of a pending deposit - Accountant/Manager only
app.post('/api/transactions/:id/receive', async (req, res) => {
  const txId = req.params.id;
  const userId = parseInt(req.headers['x-user-id']);
  const userRole = req.headers['x-user-role'];

  if (userRole !== 'accountant' && userRole !== 'manager') {
    return res.status(403).json({ error: 'غير مسموح لغير المحاسبين والمديرين بتأكيد استلام التوريدات' });
  }

  try {
    const pool = getPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
      // Find transaction
      const txResult = await transaction.request()
        .input('txId', sql.Int, txId)
        .query('SELECT * FROM transactions WITH (UPDLOCK) WHERE id = @txId');

      if (txResult.recordset.length === 0) {
        await transaction.rollback();
        return res.status(404).json({ error: 'العملية غير موجودة' });
      }

      const tx = txResult.recordset[0];
      if (tx.type !== 'deposit') {
        await transaction.rollback();
        return res.status(400).json({ error: 'تأكيد الاستلام متاح لعمليات الإيداع والتوريد فقط' });
      }

      if (tx.status !== 'pending_receipt') {
        await transaction.rollback();
        return res.status(400).json({ error: 'هذه العملية تم استلامها أو البت فيها بالفعل' });
      }

      // Update status to approved
      await transaction.request()
        .input('txId', sql.Int, txId)
        .input('approvedBy', sql.Int, isNaN(userId) ? null : userId)
        .query(`
          UPDATE transactions 
          SET status = 'approved', approved_by = @approvedBy 
          WHERE id = @txId
        `);

      await transaction.commit();
      res.json({ message: 'تم تأكيد استلام المبلغ بنجاح وإضافته إلى رصيد المندوب والخزينة' });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error receiving transaction:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تأكيد استلام العملية' });
  }
});

// POST /api/transactions/:id/disburse - Finalize a withdrawal - Manager/Accountant
app.post('/api/transactions/:id/disburse', async (req, res) => {
  const txId = req.params.id;
  const { denominations } = req.body;
  try {
    const pool = getPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
      const txResult = await transaction.request()
        .input('txId', sql.Int, txId)
        .query('SELECT * FROM transactions WITH (UPDLOCK) WHERE id = @txId');

      if (txResult.recordset.length === 0) {
        await transaction.rollback();
        return res.status(404).json({ error: 'العملية غير موجودة' });
      }

      const tx = txResult.recordset[0];
      if (tx.type !== 'withdrawal') {
        await transaction.rollback();
        return res.status(400).json({ error: 'تأكيد التسليم متاح لحركات الصرف فقط' });
      }

      if (tx.status !== 'approved') {
        await transaction.rollback();
        return res.status(400).json({ error: 'يجب أن تكون العملية معتمدة من المدير أولاً لإتمام صرفها' });
      }

      const txAmount = Number(tx.amount);
      const isBankOut = tx.payment_method === 'bank_transfer' && tx.withdrawal_sub_type !== 'bank_deposit';
      let d200 = 0, d100 = 0, d50 = 0, d20 = 0, d10 = 0, d5 = 0, d1 = 0;

      if (!isBankOut) {
        if (!denominations) {
          await transaction.rollback();
          return res.status(400).json({ error: 'يجب تحديد الفئات النقدية لإتمام عملية الصرف النقدي' });
        }

        d200 = Number(denominations.denom_200) || 0;
        d100 = Number(denominations.denom_100) || 0;
        d50 = Number(denominations.denom_50) || 0;
        d20 = Number(denominations.denom_20) || 0;
        d10 = Number(denominations.denom_10) || 0;
        d5 = Number(denominations.denom_5) || 0;
        d1 = Number(denominations.denom_1) || 0;

        if (d200 < 0 || d100 < 0 || d50 < 0 || d20 < 0 || d10 < 0 || d5 < 0 || d1 < 0) {
          await transaction.rollback();
          return res.status(400).json({ error: 'لا يمكن إدخال قيم سالبة لفئات النقود' });
        }

        const calculatedTotal = (d200 * 200) + (d100 * 100) + (d50 * 50) + (d20 * 20) + (d10 * 10) + (d5 * 5) + (d1 * 1);
        if (Math.abs(calculatedTotal - txAmount) > 0.01) {
          await transaction.rollback();
          return res.status(400).json({
            error: `مجموع الفئات النقدية (${calculatedTotal.toLocaleString('ar-EG')} ج.م) لا يطابق قيمة المبلغ المراد صرفه (${txAmount.toLocaleString('ar-EG')} ج.م).`
          });
        }

        const currentCashBalance = await getSafeCashBalance(transaction);

        if (currentCashBalance < txAmount) {
          await transaction.rollback();
          return res.status(400).json({
            error: `تعذر إتمام الصرف. رصيد الخزينة الحالي (${currentCashBalance.toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م) أقل من قيمة المبلغ المطلوب تسليمه (${txAmount.toLocaleString('ar-EG', { minimumFractionDigits: 2 })} ج.م).`
          });
        }
      } else {
        if (denominations) {
          d200 = Number(denominations.denom_200) || 0;
          d100 = Number(denominations.denom_100) || 0;
          d50 = Number(denominations.denom_50) || 0;
          d20 = Number(denominations.denom_20) || 0;
          d10 = Number(denominations.denom_10) || 0;
          d5 = Number(denominations.denom_5) || 0;
          d1 = Number(denominations.denom_1) || 0;
        }
        if (!tx.bank_id) {
          await transaction.rollback();
          return res.status(400).json({ error: 'الحساب البنكي غير محدد للعملية' });
        }
        const currentBankBalance = await getCalculatedBankBalance(transaction, tx.bank_id);

        if (currentBankBalance < txAmount) {
          await transaction.rollback();
          return res.status(400).json({
            error: `لا يمكن الصرف. رصيد الحساب البنكي الحالي (${currentBankBalance.toLocaleString('ar-EG')} ج.م) أقل من مبلغ الصرف (${txAmount.toLocaleString('ar-EG')} ج.م).`
          });
        }
      }

      // Update status to disbursed and save the denominations
      await transaction.request()
        .input('txId', sql.Int, txId)
        .input('denom_200', sql.Int, d200)
        .input('denom_100', sql.Int, d100)
        .input('denom_50', sql.Int, d50)
        .input('denom_20', sql.Int, d20)
        .input('denom_10', sql.Int, d10)
        .input('denom_5', sql.Int, d5)
        .input('denom_1', sql.Int, d1)
        .query(`
          UPDATE transactions 
          SET status = 'disbursed',
              denom_200 = @denom_200,
              denom_100 = @denom_100,
              denom_50 = @denom_50,
              denom_20 = @denom_20,
              denom_10 = @denom_10,
              denom_5 = @denom_5,
              denom_1 = @denom_1
          WHERE id = @txId
        `);

      await transaction.commit();
      res.json({ message: 'تم إتمام عملية الصرف الفعلي وتسليم المبالغ بنجاح' });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error disbursing transaction:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء إتمام عملية الصرف' });
  }
});

// PUT /api/transactions/:id - Edit transaction details - Manager only
app.put('/api/transactions/:id', async (req, res) => {
  const txId = req.params.id;
  const { amount, notes, denominations, rep_id, bank_id, agency_id, withdrawal_sub_type, car_id } = req.body;

  if (!amount || isNaN(amount) || Number(amount) <= 0) {
    return res.status(400).json({ error: 'المبلغ يجب أن يكون قيمة موجبة' });
  }

  try {
    const pool = getPool();

    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
      // Fetch current transaction
      const txResult = await transaction.request()
        .input('txId', sql.Int, txId)
        .query('SELECT * FROM transactions WITH (UPDLOCK) WHERE id = @txId');

      if (txResult.recordset.length === 0) {
        await transaction.rollback();
        return res.status(404).json({ error: 'العملية غير موجودة' });
      }

      const tx = txResult.recordset[0];

      if (tx.type === 'exchange') {
        if (Number(amount) !== Number(tx.amount)) {
          await transaction.rollback();
          return res.status(400).json({ error: 'لا يمكن تعديل قيمة مبلغ عملية تسوية الخزينة' });
        }
      }

      // Additional validation: if withdrawal is car-related, ensure car_id is provided
      if (tx.type === 'withdrawal' && withdrawal_sub_type && withdrawal_sub_type.startsWith('car')) {
        if (!car_id) {
          await transaction.rollback();
          return res.status(400).json({ error: 'يجب تحديد السيارة للمعاملات المتعلقة بالسيارة' });
        }
      }

      // Resolve agency
      let resolvedAgencyId = agency_id || tx.agency_id;
      if (rep_id) {
        const repCheck = await transaction.request()
          .input('repId', sql.Int, rep_id)
          .query('SELECT agency_id FROM representatives WHERE id = @repId');
        if (repCheck.recordset.length > 0) {
          resolvedAgencyId = repCheck.recordset[0].agency_id;
        }
      }

      // Validate denominations if it's a cash deposit
      let d200 = tx.denom_200, d100 = tx.denom_100, d50 = tx.denom_50, d20 = tx.denom_20, d10 = tx.denom_10, d5 = tx.denom_5, d1 = tx.denom_1;
      if (tx.type === 'deposit' && (tx.payment_method === 'cash' || !tx.payment_method)) {
        if (denominations) {
          d200 = Number(denominations.denom_200) || 0;
          d100 = Number(denominations.denom_100) || 0;
          d50 = Number(denominations.denom_50) || 0;
          d20 = Number(denominations.denom_20) || 0;
          d10 = Number(denominations.denom_10) || 0;
          d5 = Number(denominations.denom_5) || 0;
          d1 = Number(denominations.denom_1) || 0;

          if (d200 < 0 || d100 < 0 || d50 < 0 || d20 < 0 || d10 < 0 || d5 < 0 || d1 < 0) {
            await transaction.rollback();
            return res.status(400).json({ error: 'لا يمكن إدخال قيم سالبة لفئات النقود' });
          }

          const calculatedTotal = (d200 * 200) + (d100 * 100) + (d50 * 50) + (d20 * 20) + (d10 * 10) + (d5 * 5) + (d1 * 1);
          if (Math.abs(calculatedTotal - Number(amount)) > 0.01) {
            await transaction.rollback();
            return res.status(400).json({
              error: `مجموع الفئات النقدية (${calculatedTotal.toLocaleString('ar-EG')} ج.م) لا يطابق قيمة المبلغ المعدل (${Number(amount).toLocaleString('ar-EG')} ج.م).`
            });
          }
        }
      }

      // If it's an approved withdrawal or cash company transfer, and amount changes, verify balance
      const isCashOut = (tx.type === 'withdrawal' && (tx.payment_method === 'cash' || tx.withdrawal_sub_type === 'bank_deposit') && (tx.status === 'approved' || tx.status === 'disbursed')) ||
        (tx.type === 'company_transfer' && (tx.payment_method === 'cash' || tx.payment_method === null) && (tx.status === 'approved' || tx.status === null));
      if (isCashOut) {
        const currentCashBalance = await getSafeCashBalance(transaction, txId);

        if (currentCashBalance < Number(amount)) {
          await transaction.rollback();
          return res.status(400).json({
            error: `رصيد الخزينة الحالي (${currentCashBalance.toLocaleString('ar-EG')} ج.م) غير كافٍ لتعديل مبلغ الصرف إلى (${Number(amount).toLocaleString('ar-EG')} ج.م).`
          });
        }
      }

      // Update transaction
      await transaction.request()
        .input('txId', sql.Int, txId)
        .input('amount', sql.Decimal(18, 2), Number(amount))
        .input('notes', sql.NVarChar, notes || null)
        .input('rep_id', sql.Int, rep_id || null)
        .input('bank_id', sql.Int, bank_id || null)
        .input('agency_id', sql.Int, resolvedAgencyId)
        .input('withdrawal_sub_type', sql.NVarChar, withdrawal_sub_type || null)
        .input('car_id', sql.Int, car_id || null)
        .input('denom_200', sql.Int, d200)
        .input('denom_100', sql.Int, d100)
        .input('denom_50', sql.Int, d50)
        .input('denom_20', sql.Int, d20)
        .input('denom_10', sql.Int, d10)
        .input('denom_5', sql.Int, d5)
        .input('denom_1', sql.Int, d1)
        .query(`
          UPDATE transactions
          SET amount = @amount,
              notes = @notes,
              rep_id = @rep_id,
              bank_id = @bank_id,
              agency_id = @agency_id,
              withdrawal_sub_type = @withdrawal_sub_type,
              car_id = @car_id,
              denom_200 = @denom_200,
              denom_100 = @denom_100,
              denom_50 = @denom_50,
              denom_20 = @denom_20,
              denom_10 = @denom_10,
              denom_5 = @denom_5,
              denom_1 = @denom_1
          WHERE id = @txId
        `);

      await transaction.commit();
      res.json({ message: 'تم تعديل العملية بنجاح' });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error updating transaction:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تعديل العملية' });
  }
});

// POST /api/settings - Save or update settings - Manager only
app.post('/api/settings', async (req, res) => {
  const { settings } = req.body;
  const userRole = req.headers['x-user-role'];

  if (userRole !== 'manager') {
    return res.status(403).json({ error: 'غير مسموح لغير المدراء بتعديل الإعدادات العامة' });
  }

  if (!settings || !Array.isArray(settings)) {
    return res.status(400).json({ error: 'بيانات الإعدادات غير صالحة' });
  }

  try {
    const pool = getPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      for (const s of settings) {
        const { key, value } = s;
        if (!key || value === undefined) {
          throw new Error('مفتاح الإعداد أو القيمة مفقودة');
        }

        // Check if key exists
        const checkKey = await transaction.request()
          .input('key', sql.VarChar, key)
          .query('SELECT key_name FROM settings WHERE key_name = @key');

        if (checkKey.recordset.length > 0) {
          await transaction.request()
            .input('key', sql.VarChar, key)
            .input('val', sql.NVarChar, String(value))
            .query('UPDATE settings SET val = @val, updated_at = GETDATE() WHERE key_name = @key');
        } else {
          await transaction.request()
            .input('key', sql.VarChar, key)
            .input('val', sql.NVarChar, String(value))
            .query('INSERT INTO settings (key_name, val) VALUES (@key, @val)');
        }
      }

      await transaction.commit();
      res.json({ message: 'تم حفظ الإعدادات بنجاح' });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error saving settings:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حفظ الإعدادات' });
  }
});

// DELETE /api/transactions/:id - Delete transaction - Manager only
app.delete('/api/transactions/:id', async (req, res) => {
  const txId = req.params.id;
  const userRole = req.headers['x-user-role'];

  if (userRole !== 'manager') {
    return res.status(403).json({ error: 'غير مسموح لغير المدراء بحذف العمليات' });
  }

  try {
    const pool = getPool();

    // Check if transaction exists
    const checkTx = await pool.request()
      .input('txId', sql.Int, txId)
      .query('SELECT id FROM transactions WHERE id = @txId');

    if (checkTx.recordset.length === 0) {
      return res.status(404).json({ error: 'العملية غير موجودة' });
    }

    // Delete transaction
    await pool.request()
      .input('txId', sql.Int, txId)
      .query('DELETE FROM transactions WHERE id = @txId');

    res.json({ message: 'تم حذف العملية بنجاح' });
  } catch (error) {
    console.error('Error deleting transaction:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حذف العملية' });
  }
});


// Helper function to adjust initial safe settings so that current total denominations match target exact counts
async function setExactSafeDenominations(pool, targets) {
  const denomsResult = await pool.request().query(`
    SELECT 
      ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_200 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_200 ELSE t.denom_200 END), 0) AS denom_200,
      ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_100 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_100 ELSE t.denom_100 END), 0) AS denom_100,
      ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_50 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_50 ELSE t.denom_50 END), 0) AS denom_50,
      ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_20 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_20 ELSE t.denom_20 END), 0) AS denom_20,
      ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_10 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_10 ELSE t.denom_10 END), 0) AS denom_10,
      ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_5 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_5 ELSE t.denom_5 END), 0) AS denom_5,
      ISNULL(SUM(CASE WHEN t.type = 'deposit' THEN t.denom_1 WHEN t.type IN ('withdrawal', 'company_transfer') THEN -t.denom_1 ELSE t.denom_1 END), 0) AS denom_1
    FROM transactions t
    WHERE (
      (t.type = 'deposit' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
      OR 
      (t.type = 'withdrawal' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND (t.status = 'disbursed' OR t.status IS NULL))
      OR
      (t.type = 'company_transfer' AND (t.payment_method = 'cash' OR t.payment_method IS NULL) AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL))
      OR
      (t.type = 'exchange' AND (t.status = 'approved' OR t.status IS NULL))
    )
  `);

  const netDenoms = denomsResult.recordset[0];
  const denoms = [200, 100, 50, 20, 10, 5, 1];

  // Calculate total initial balance required to achieve exact physical counts
  let reqInitialBalance = 0;
  for (const d of denoms) {
    const desired = targets[`denom_${d}`] !== undefined ? targets[`denom_${d}`] : targets[d];
    if (desired !== undefined) {
      const netVal = Number(netDenoms[`denom_${d}`]) || 0;
      const initialNeeded = Math.max(0, desired - netVal);
      reqInitialBalance += (initialNeeded * d);

      const checkKey = await pool.request()
        .input('key', sql.VarChar, `safe_initial_denom_${d}`)
        .query('SELECT key_name FROM settings WHERE key_name = @key');

      if (checkKey.recordset.length > 0) {
        await pool.request()
          .input('key', sql.VarChar, `safe_initial_denom_${d}`)
          .input('val', sql.NVarChar, String(initialNeeded))
          .query('UPDATE settings SET val = @val, updated_at = GETDATE() WHERE key_name = @key');
      } else {
        await pool.request()
          .input('key', sql.VarChar, `safe_initial_denom_${d}`)
          .input('val', sql.NVarChar, String(initialNeeded))
          .query('INSERT INTO settings (key_name, val) VALUES (@key, @val)');
      }
    }
  }

  const initBalKey = await pool.request()
    .input('key', sql.VarChar, 'safe_initial_balance')
    .query('SELECT key_name FROM settings WHERE key_name = @key');

  if (initBalKey.recordset.length > 0) {
    await pool.request()
      .input('key', sql.VarChar, 'safe_initial_balance')
      .input('val', sql.NVarChar, String(reqInitialBalance))
      .query('UPDATE settings SET val = @val, updated_at = GETDATE() WHERE key_name = @key');
  } else {
    await pool.request()
      .input('key', sql.VarChar, 'safe_initial_balance')
      .input('val', sql.NVarChar, String(reqInitialBalance))
      .query('INSERT INTO settings (key_name, val) VALUES (@key, @val)');
  }
}

// POST /api/settings/rebalance-denominations - Adjust safe denominations to exact count
app.post('/api/settings/rebalance-denominations', async (req, res) => {
  const { denoms } = req.body;
  const userRole = req.headers['x-user-role'];

  if (userRole !== 'manager') {
    return res.status(403).json({ error: 'غير مسموح لغير المدراء بإعادة تعيين فئات الخزينة' });
  }

  if (!denoms) {
    return res.status(400).json({ error: 'الفئات النقدية المطلوبة غير صالحة' });
  }

  try {
    const pool = getPool();
    await setExactSafeDenominations(pool, denoms);
    res.json({ message: 'تم تحديث فئات الخزينة بنجاح' });
  } catch (error) {
    console.error('Error rebalancing denominations:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تعديل فئات الخزينة' });
  }
});

// POST /api/settings/reset-safe-initial - Reset safe initial balance and denoms to zero
app.post('/api/settings/reset-safe-initial', async (req, res) => {
  const userRole = req.headers['x-user-role'];
  if (userRole !== 'manager') {
    return res.status(403).json({ error: 'غير مسموح لغير المدراء بإعادة ضبط رصيد الخزنة' });
  }

  try {
    const pool = getPool();
    await pool.request().query("DELETE FROM settings WHERE key_name LIKE 'safe_initial_%'");
    res.json({ message: 'تم تصفير الرصيد الافتتاحي للخزنة بنجاح' });
  } catch (error) {
    console.error('Error resetting safe initial balance:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء إعادة ضبط الرصيد الافتتاحي' });
  }
});

// ==================== PAYROLL MANAGEMENT API ENDPOINTS ====================

// GET /api/payroll/profiles - Get salary profiles for all representatives
app.get('/api/payroll/profiles', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query(`
      SELECT 
        r.id AS rep_id, r.code AS rep_code, r.name AS rep_name, r.phone AS rep_phone, r.classification, r.zk_user_id,
        ISNULL(p.basic_salary, 0) AS basic_salary,
        ISNULL(p.transport_allowance, 0) AS transport_allowance,
        ISNULL(p.housing_allowance, 0) AS housing_allowance,
        ISNULL(p.other_allowance, 0) AS other_allowance,
        ISNULL(p.commission_rate, 0) AS commission_rate,
        ISNULL(p.overtime_hourly_rate, 0) AS overtime_hourly_rate,
        ISNULL(p.absence_day_rate, 0) AS absence_day_rate,
        ISNULL(p.policy_day_rate, 0) AS policy_day_rate,
        p.notes, p.updated_at
      FROM representatives r
      LEFT JOIN employee_salary_profiles p ON r.id = p.rep_id
      ORDER BY r.code ASC
    `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching salary profiles:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب ملفات رواتب الموظفين' });
  }
});

// POST /api/payroll/profiles - Create/Update salary profile for a representative
app.post('/api/payroll/profiles', async (req, res) => {
  const {
    rep_id, basic_salary, transport_allowance, housing_allowance,
    other_allowance, commission_rate, overtime_hourly_rate, absence_day_rate, policy_day_rate, notes
  } = req.body;

  if (!rep_id) {
    return res.status(400).json({ error: 'الموظف/المندوب مطلوب' });
  }

  try {
    const pool = getPool();
    const check = await pool.request()
      .input('repId', sql.Int, rep_id)
      .query('SELECT id FROM employee_salary_profiles WHERE rep_id = @repId');

    if (check.recordset.length > 0) {
      await pool.request()
        .input('repId', sql.Int, rep_id)
        .input('basicSalary', sql.Decimal(18, 2), Number(basic_salary) || 0)
        .input('transportAllowance', sql.Decimal(18, 2), Number(transport_allowance) || 0)
        .input('housingAllowance', sql.Decimal(18, 2), Number(housing_allowance) || 0)
        .input('otherAllowance', sql.Decimal(18, 2), Number(other_allowance) || 0)
        .input('commissionRate', sql.Decimal(5, 2), Number(commission_rate) || 0)
        .input('overtimeRate', sql.Decimal(18, 2), Number(overtime_hourly_rate) || 0)
        .input('absenceRate', sql.Decimal(18, 2), Number(absence_day_rate) || 0)
        .input('policyRate', sql.Decimal(18, 2), Number(policy_day_rate) || 0)
        .input('notes', sql.NVarChar, notes || null)
        .query(`
          UPDATE employee_salary_profiles
          SET basic_salary = @basicSalary,
              transport_allowance = @transportAllowance,
              housing_allowance = @housingAllowance,
              other_allowance = @otherAllowance,
              commission_rate = @commissionRate,
              overtime_hourly_rate = @overtimeRate,
              absence_day_rate = @absenceRate,
              policy_day_rate = @policyRate,
              notes = @notes,
              updated_at = GETDATE()
          WHERE rep_id = @repId
        `);
    } else {
      await pool.request()
        .input('repId', sql.Int, rep_id)
        .input('basicSalary', sql.Decimal(18, 2), Number(basic_salary) || 0)
        .input('transportAllowance', sql.Decimal(18, 2), Number(transport_allowance) || 0)
        .input('housingAllowance', sql.Decimal(18, 2), Number(housing_allowance) || 0)
        .input('otherAllowance', sql.Decimal(18, 2), Number(other_allowance) || 0)
        .input('commissionRate', sql.Decimal(5, 2), Number(commission_rate) || 0)
        .input('overtimeRate', sql.Decimal(18, 2), Number(overtime_hourly_rate) || 0)
        .input('absenceRate', sql.Decimal(18, 2), Number(absence_day_rate) || 0)
        .input('policyRate', sql.Decimal(18, 2), Number(policy_day_rate) || 0)
        .input('notes', sql.NVarChar, notes || null)
        .query(`
          INSERT INTO employee_salary_profiles (
            rep_id, basic_salary, transport_allowance, housing_allowance, 
            other_allowance, commission_rate, overtime_hourly_rate, absence_day_rate, policy_day_rate, notes
          ) VALUES (
            @repId, @basicSalary, @transportAllowance, @housingAllowance, 
            @otherAllowance, @commissionRate, @overtimeRate, @absenceRate, @policyRate, @notes
          )
        `);
    }

    try {
      await logAuditLog(req, 'تحديث ملف راتب الموظف', 'employee_salary_profile', parseInt(rep_id), { basic_salary });
    } catch (auditErr) {
      console.error('Audit log warning:', auditErr);
    }
    res.json({ message: 'تم حفظ وتحديث ملف راتب الموظف بنجاح' });
  } catch (error) {
    console.error('Error saving salary profile:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حفظ ملف راتب الموظف' });
  }
});

// POST /api/payroll/generate - Generate/Recalculate monthly payroll run
app.post('/api/payroll/generate', async (req, res) => {
  const { year, month } = req.body;
  const userId = parseInt(req.headers['x-user-id']) || null;

  const y = parseInt(year) || new Date().getFullYear();
  const m = parseInt(month) || (new Date().getMonth() + 1);

  if (m < 1 || m > 12) {
    return res.status(400).json({ error: 'الشهر المدخل غير صالح' });
  }

  const startDateStr = `${y}-${String(m).padStart(2, '0')}-01`;
  const nextMonthY = m === 12 ? y + 1 : y;
  const nextMonthM = m === 12 ? 1 : m + 1;
  const endDateStr = `${nextMonthY}-${String(nextMonthM).padStart(2, '0')}-01`;

  try {
    const pool = getPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      // 1. Check if run exists
      const existingRunRes = await transaction.request()
        .input('year', sql.Int, y)
        .input('month', sql.Int, m)
        .query('SELECT id, status FROM payroll_runs WHERE year = @year AND month = @month');

      let runId = null;
      if (existingRunRes.recordset.length > 0) {
        if (existingRunRes.recordset[0].status === 'disbursed') {
          await transaction.rollback();
          return res.status(400).json({ error: 'مسير هذا الشهر تم صرفه وتأكيده بالفعل ولا يمكن إعادة توليده' });
        }
        runId = existingRunRes.recordset[0].id;
        // Delete items for recalculation
        await transaction.request()
          .input('runId', sql.Int, runId)
          .query('DELETE FROM payroll_items WHERE payroll_run_id = @runId');
      } else {
        // Create new payroll run
        const title = `مسير رواتب شهر ${m} / ${y}`;
        const insertRunRes = await transaction.request()
          .input('year', sql.Int, y)
          .input('month', sql.Int, m)
          .input('title', sql.NVarChar, title)
          .input('createdBy', sql.Int, userId)
          .query(`
            INSERT INTO payroll_runs (year, month, title, status, created_by)
            OUTPUT INSERTED.id
            VALUES (@year, @month, @title, 'draft', @createdBy)
          `);
        runId = insertRunRes.recordset[0].id;
      }

      // 2. Fetch all representatives and profiles
      const repsRes = await transaction.request().query(`
        SELECT r.id, r.code, r.name, r.zk_user_id,
               ISNULL(p.basic_salary, 0) AS basic_salary,
               ISNULL(p.transport_allowance, 0) AS transport_allowance,
               ISNULL(p.housing_allowance, 0) AS housing_allowance,
               ISNULL(p.other_allowance, 0) AS other_allowance,
               ISNULL(p.commission_rate, 0) AS commission_rate,
               ISNULL(p.overtime_hourly_rate, 0) AS overtime_hourly_rate,
               ISNULL(p.absence_day_rate, 0) AS absence_day_rate,
               ISNULL(p.policy_day_rate, 0) AS policy_day_rate
        FROM representatives r
        LEFT JOIN employee_salary_profiles p ON r.id = p.rep_id
        ORDER BY r.code ASC
      `);

      let totalBasicSum = 0;
      let totalAllowancesSum = 0;
      let totalCommissionsSum = 0;
      let totalOvertimeSum = 0;
      let totalDeductionsSum = 0;
      let totalPolicyDeductionsSum = 0;
      let totalLoanDeductionsSum = 0;
      let totalNetSalarySum = 0;

      // Inclusive end date string for this month (e.g. 2026-12-31)
      const lastDayObj = new Date(Date.UTC(y, m, 0));
      const inclusiveMonthEndStr = `${lastDayObj.getUTCFullYear()}-${String(lastDayObj.getUTCMonth() + 1).padStart(2, '0')}-${String(lastDayObj.getUTCDate()).padStart(2, '0')}`;

      for (const rep of repsRes.recordset) {
        const basic = Number(rep.basic_salary) || 0;
        const allowances = (Number(rep.transport_allowance) || 0) + (Number(rep.housing_allowance) || 0) + (Number(rep.other_allowance) || 0);

        // Calculate deposits / sales commission
        const depositsRes = await transaction.request()
          .input('repId', sql.Int, rep.id)
          .input('startD', sql.VarChar, startDateStr)
          .input('endD', sql.VarChar, endDateStr)
          .query(`
            SELECT ISNULL(SUM(amount), 0) AS total
            FROM transactions
            WHERE rep_id = @repId AND type = 'deposit'
              AND date >= @startD AND date < @endD
              AND (status IN ('approved', 'disbursed') OR status IS NULL)
          `);
        const totalSales = Number(depositsRes.recordset[0].total) || 0;
        const commissionAmt = (totalSales * (Number(rep.commission_rate) || 0)) / 100;

        // Calculate attendance stats & unexcused "لائحة" policy days
        let lateMins = 0;
        let absenceDays = 0;
        let overtimeAmt = 0;
        const policyList = await leavesRouter.getPolicyAbsenceDays(transaction, {
          repId: rep.id,
          startDate: startDateStr,
          endDate: inclusiveMonthEndStr
        });
        const policyDateSet = new Set(policyList.map(p => p.date));
        const policyDays = policyList.length;

        if (rep.zk_user_id || rep.id) {
          const attRes = await transaction.request()
            .input('repId', sql.Int, rep.id)
            .input('zkId', sql.VarChar, rep.zk_user_id || '')
            .input('startD', sql.VarChar, startDateStr)
            .input('endD', sql.VarChar, endDateStr)
            .query(`
              SELECT 
                ISNULL(SUM(ISNULL(late_minutes, 0) + ISNULL(early_leave_minutes, 0)), 0) AS total_late,
                ISNULL(SUM(ISNULL(overtime_minutes, 0)), 0) AS total_overtime
              FROM attendance_logs
              WHERE (rep_id = @repId OR (zk_user_id = @zkId AND @zkId <> ''))
                AND date >= @startD AND date < @endD
            `);
          lateMins = Number(attRes.recordset[0]?.total_late) || 0;
          const overtimeMins = Number(attRes.recordset[0]?.total_overtime) || 0;
          if (Number(rep.overtime_hourly_rate) > 0 && overtimeMins > 0) {
            overtimeAmt = (overtimeMins / 60) * Number(rep.overtime_hourly_rate);
          }

          // Count approved-unpaid or explicit absent days that aren't already counted in policyDays
          const absRes = await transaction.request()
            .input('repId', sql.Int, rep.id)
            .input('zkId', sql.VarChar, rep.zk_user_id || '')
            .input('startD', sql.VarChar, startDateStr)
            .input('endD', sql.VarChar, endDateStr)
            .query(`
              SELECT DISTINCT date
              FROM attendance_logs
              WHERE (rep_id = @repId OR (zk_user_id = @zkId AND @zkId <> ''))
                AND date >= @startD AND date < @endD
                AND status = 'absent'
            `);
          absenceDays = absRes.recordset.filter(r => !policyDateSet.has(r.date)).length;
        }

        // Add 0.5 day for each approved unpaid half-day permission in this month (not already marked full absent/policy)
        const unpaidHalfRes = await transaction.request()
          .input('repId', sql.Int, rep.id)
          .input('startD', sql.VarChar, startDateStr)
          .input('endD', sql.VarChar, inclusiveMonthEndStr)
          .query(`
            SELECT start_date
            FROM leave_requests
            WHERE rep_id = @repId
              AND status = 'approved'
              AND is_paid = 0
              AND leave_type IN ('half_day_late', 'half_day_early')
              AND start_date >= @startD AND start_date <= @endD
          `);
        for (const uh of unpaidHalfRes.recordset) {
          if (!policyDateSet.has(uh.start_date)) {
            absenceDays += 0.5;
          }
        }

        // Deductions
        const absenceRate = Number(rep.absence_day_rate) > 0 ? Number(rep.absence_day_rate) : (basic > 0 ? basic / 30 : 0);
        const absenceDeduction = absenceDays * absenceRate;
        const policyRate = Number(rep.policy_day_rate) > 0 ? Number(rep.policy_day_rate) : (absenceRate * 2);
        const policyDeduction = policyDays * policyRate;
        const lateDeduction = (lateMins / 60) * (basic > 0 ? (basic / 30 / 8) : 0);

        // Loan installment deduction for this month
        const loanRes = await transaction.request()
          .input('repName', sql.NVarChar, rep.name)
          .input('startD', sql.VarChar, startDateStr)
          .input('endD', sql.VarChar, endDateStr)
          .query(`
            SELECT ISNULL(SUM(i.amount), 0) AS total_installment
            FROM loan_installments i
            JOIN loans l ON i.loan_id = l.id
            WHERE l.entity_name = @repName AND i.status = 'pending'
              AND i.due_date >= @startD AND i.due_date < @endD
          `);
        const loanDeduction = Number(loanRes.recordset[0]?.total_installment) || 0;

        const totalDeductionForRep = absenceDeduction + policyDeduction + lateDeduction + loanDeduction;
        const netSalary = Math.max(0, (basic + allowances + commissionAmt + overtimeAmt) - totalDeductionForRep);

        // Insert payroll item
        await transaction.request()
          .input('runId', sql.Int, runId)
          .input('repId', sql.Int, rep.id)
          .input('basicSalary', sql.Decimal(18, 2), basic)
          .input('allowances', sql.Decimal(18, 2), allowances)
          .input('commissionAmt', sql.Decimal(18, 2), commissionAmt)
          .input('overtimeAmt', sql.Decimal(18, 2), overtimeAmt)
          .input('absenceDays', sql.Decimal(8, 1), absenceDays)
          .input('absenceDeduction', sql.Decimal(18, 2), absenceDeduction)
          .input('policyDays', sql.Int, policyDays)
          .input('policyDeduction', sql.Decimal(18, 2), policyDeduction)
          .input('lateMins', sql.Int, lateMins)
          .input('lateDeduction', sql.Decimal(18, 2), lateDeduction)
          .input('loanDeduction', sql.Decimal(18, 2), loanDeduction)
          .input('otherDeduction', sql.Decimal(18, 2), 0)
          .input('bonusAmount', sql.Decimal(18, 2), 0)
          .input('netSalary', sql.Decimal(18, 2), netSalary)
          .query(`
            INSERT INTO payroll_items (
              payroll_run_id, rep_id, basic_salary, allowances, commission_amount, overtime_amount,
              absence_days, absence_deduction, policy_days, policy_deduction, late_minutes, late_deduction, loan_deduction,
              other_deduction, bonus_amount, net_salary, status
            ) VALUES (
              @runId, @repId, @basicSalary, @allowances, @commissionAmt, @overtimeAmt,
              @absenceDays, @absenceDeduction, @policyDays, @policyDeduction, @lateMins, @lateDeduction, @loanDeduction,
              @otherDeduction, @bonusAmount, @netSalary, 'pending'
            )
          `);

        totalBasicSum += basic;
        totalAllowancesSum += allowances;
        totalCommissionsSum += commissionAmt;
        totalOvertimeSum += overtimeAmt;
        totalDeductionsSum += (absenceDeduction + policyDeduction + lateDeduction);
        totalPolicyDeductionsSum += policyDeduction;
        totalLoanDeductionsSum += loanDeduction;
        totalNetSalarySum += netSalary;
      }

      // Update payroll_runs totals
      await transaction.request()
        .input('runId', sql.Int, runId)
        .input('totalBasic', sql.Decimal(18, 2), totalBasicSum)
        .input('totalAllowances', sql.Decimal(18, 2), totalAllowancesSum)
        .input('totalCommissions', sql.Decimal(18, 2), totalCommissionsSum)
        .input('totalOvertime', sql.Decimal(18, 2), totalOvertimeSum)
        .input('totalDeductions', sql.Decimal(18, 2), totalDeductionsSum)
        .input('totalPolicyDeductions', sql.Decimal(18, 2), totalPolicyDeductionsSum)
        .input('totalLoanDeductions', sql.Decimal(18, 2), totalLoanDeductionsSum)
        .input('totalNetSalary', sql.Decimal(18, 2), totalNetSalarySum)
        .query(`
          UPDATE payroll_runs
          SET total_basic = @totalBasic,
              total_allowances = @totalAllowances,
              total_commissions = @totalCommissions,
              total_overtime = @totalOvertime,
              total_deductions = @totalDeductions,
              total_policy_deductions = @totalPolicyDeductions,
              total_loan_deductions = @totalLoanDeductions,
              total_net_salary = @totalNetSalary
          WHERE id = @runId
        `);

      await transaction.commit();

      logAuditLog(req, 'توليد مسير الرواتب الشهري', 'payroll_run', runId, { year: y, month: m, total_net_salary: totalNetSalarySum });
      return res.status(201).json({ message: 'تم توليد مسير الرواتب الشهري بنجاح', runId });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error generating payroll:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء توليد مسير الرواتب' });
  }
});

// GET /api/payroll/runs - List all payroll runs
app.get('/api/payroll/runs', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query(`
      SELECT p.*, u.username AS creator_name, b.name AS bank_name
      FROM payroll_runs p
      LEFT JOIN users u ON p.created_by = u.id
      LEFT JOIN banks b ON p.bank_id = b.id
      ORDER BY p.year DESC, p.month DESC
    `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching payroll runs:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب قائمة مسيرات الرواتب' });
  }
});

// GET /api/payroll/runs/:id - Get detailed items of a payroll run
app.get('/api/payroll/runs/:id', async (req, res) => {
  const runId = req.params.id;
  try {
    const pool = getPool();
    const runRes = await pool.request()
      .input('runId', sql.Int, runId)
      .query(`
        SELECT p.*, u.username AS creator_name, b.name AS bank_name
        FROM payroll_runs p
        LEFT JOIN users u ON p.created_by = u.id
        LEFT JOIN banks b ON p.bank_id = b.id
        WHERE p.id = @runId
      `);

    if (runRes.recordset.length === 0) {
      return res.status(404).json({ error: 'مسير الرواتب المطلوب غير موجود' });
    }

    const itemsRes = await pool.request()
      .input('runId', sql.Int, runId)
      .query(`
        SELECT i.*, r.code AS rep_code, r.name AS rep_name, r.classification, r.phone AS rep_phone
        FROM payroll_items i
        JOIN representatives r ON i.rep_id = r.id
        WHERE i.payroll_run_id = @runId
        ORDER BY r.code ASC
      `);

    res.json({
      run: runRes.recordset[0],
      items: itemsRes.recordset
    });
  } catch (error) {
    console.error('Error fetching payroll run details:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب تفاصيل مسير الرواتب' });
  }
});

// PUT /api/payroll/items/:id - Edit an individual payroll item (bonus, other deductions, notes)
app.put('/api/payroll/items/:id', async (req, res) => {
  const itemId = req.params.id;
  const { bonus_amount, other_deduction, notes } = req.body;

  try {
    const pool = getPool();
    const itemCheck = await pool.request()
      .input('id', sql.Int, itemId)
      .query('SELECT * FROM payroll_items WHERE id = @id');

    if (itemCheck.recordset.length === 0) {
      return res.status(404).json({ error: 'مفردات الراتب المحددة غير موجودة' });
    }

    const item = itemCheck.recordset[0];
    const bonus = Number(bonus_amount) >= 0 ? Number(bonus_amount) : Number(item.bonus_amount);
    const otherDed = Number(other_deduction) >= 0 ? Number(other_deduction) : Number(item.other_deduction);

    const netSalary = Math.max(0,
      (Number(item.basic_salary) + Number(item.allowances) + Number(item.commission_amount) + Number(item.overtime_amount) + bonus) -
      (Number(item.absence_deduction) + (Number(item.policy_deduction) || 0) + Number(item.late_deduction) + Number(item.loan_deduction) + otherDed)
    );

    await pool.request()
      .input('id', sql.Int, itemId)
      .input('bonusAmount', sql.Decimal(18, 2), bonus)
      .input('otherDeduction', sql.Decimal(18, 2), otherDed)
      .input('netSalary', sql.Decimal(18, 2), netSalary)
      .input('notes', sql.NVarChar, notes || item.notes)
      .query(`
        UPDATE payroll_items
        SET bonus_amount = @bonusAmount,
            other_deduction = @otherDeduction,
            net_salary = @netSalary,
            notes = @notes
        WHERE id = @id
      `);

    // Recalculate run totals
    const runId = item.payroll_run_id;
    await pool.request()
      .input('runId', sql.Int, runId)
      .query(`
        UPDATE payroll_runs
        SET total_net_salary = (SELECT ISNULL(SUM(net_salary), 0) FROM payroll_items WHERE payroll_run_id = @runId),
            total_deductions = (SELECT ISNULL(SUM(absence_deduction + ISNULL(policy_deduction, 0) + late_deduction + other_deduction), 0) FROM payroll_items WHERE payroll_run_id = @runId)
        WHERE id = @runId
      `);

    res.json({ message: 'تم تعديل مفردات الراتب وتحديث الصافي بنجاح' });
  } catch (error) {
    console.error('Error updating payroll item:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تعديل بند الراتب' });
  }
});

// GET /api/payroll/employee-details/:repId - Full salary breakdown (lateness, deductions, policy days, leaves, loans)
app.get('/api/payroll/employee-details/:repId', async (req, res) => {
  const repId = parseInt(req.params.repId, 10);
  if (isNaN(repId)) {
    return res.status(400).json({ error: 'معرف الموظف غير صالح' });
  }

  const nowCairo = leavesRouter.getCairoTodayStr();
  const defaultYear = parseInt(nowCairo.slice(0, 4), 10);
  const defaultMonth = parseInt(nowCairo.slice(5, 7), 10);
  const y = parseInt(req.query.year, 10) || defaultYear;
  const m = parseInt(req.query.month, 10) || defaultMonth;
  if (m < 1 || m > 12) {
    return res.status(400).json({ error: 'الشهر غير صالح' });
  }

  const startDateStr = `${y}-${String(m).padStart(2, '0')}-01`;
  const nextMonthY = m === 12 ? y + 1 : y;
  const nextMonthM = m === 12 ? 1 : m + 1;
  const endDateStr = `${nextMonthY}-${String(nextMonthM).padStart(2, '0')}-01`;
  const lastDayObj = new Date(Date.UTC(y, m, 0));
  const inclusiveMonthEndStr = `${lastDayObj.getUTCFullYear()}-${String(lastDayObj.getUTCMonth() + 1).padStart(2, '0')}-${String(lastDayObj.getUTCDate()).padStart(2, '0')}`;

  try {
    const pool = getPool();

    // 1. Employee + Salary Profile
    const empRes = await pool.request()
      .input('repId', sql.Int, repId)
      .query(`
        SELECT
          r.id, r.code, r.name, r.phone, r.classification, r.zk_user_id,
          ISNULL(r.attendance_mode, 'checkin_only') AS attendance_mode,
          ISNULL(r.work_start_time, '08:00') AS work_start_time,
          ISNULL(r.work_end_time, '17:00') AS work_end_time,
          ISNULL(r.grace_minutes, 0) AS grace_minutes,
          ISNULL(p.basic_salary, 0) AS basic_salary,
          ISNULL(p.transport_allowance, 0) AS transport_allowance,
          ISNULL(p.housing_allowance, 0) AS housing_allowance,
          ISNULL(p.other_allowance, 0) AS other_allowance,
          ISNULL(p.commission_rate, 0) AS commission_rate,
          ISNULL(p.overtime_hourly_rate, 0) AS overtime_hourly_rate,
          ISNULL(p.absence_day_rate, 0) AS absence_day_rate,
          ISNULL(p.policy_day_rate, 0) AS policy_day_rate
        FROM representatives r
        LEFT JOIN employee_salary_profiles p ON r.id = p.rep_id
        WHERE r.id = @repId
      `);

    if (empRes.recordset.length === 0) {
      return res.status(404).json({ error: 'الموظف غير موجود' });
    }
    const emp = empRes.recordset[0];
    const zkId = emp.zk_user_id ? String(emp.zk_user_id).trim() : '';

    // 2. Existing generated payroll item for this month (if any)
    const runItemRes = await pool.request()
      .input('repId', sql.Int, repId)
      .input('y', sql.Int, y)
      .input('m', sql.Int, m)
      .query(`
        SELECT TOP 1
          i.*, pr.title AS run_title, pr.status AS run_status, pr.disbursed_at, pr.payment_method
        FROM payroll_items i
        JOIN payroll_runs pr ON i.payroll_run_id = pr.id
        WHERE i.rep_id = @repId AND pr.year = @y AND pr.month = @m
        ORDER BY pr.id DESC
      `);
    const payrollItem = runItemRes.recordset[0] || null;

    // 3. Detailed attendance logs in this month
    const attLogsRes = await pool.request()
      .input('repId', sql.Int, repId)
      .input('zkId', sql.VarChar(50), zkId)
      .input('startD', sql.VarChar(20), startDateStr)
      .input('endD', sql.VarChar(20), endDateStr)
      .query(`
        SELECT a.id, a.date, a.check_in, a.check_out, a.status, a.late_minutes, a.early_leave_minutes, a.overtime_minutes, a.device_name, a.notes, wz.name AS work_zone_name
        FROM attendance_logs a
        LEFT JOIN work_zones wz ON a.work_zone_id = wz.id
        WHERE (a.rep_id = @repId OR (@zkId <> '' AND a.zk_user_id = @zkId))
          AND a.date >= @startD AND a.date < @endD
        ORDER BY a.date DESC, COALESCE(a.check_in, a.check_out) DESC
      `);
    const attendanceLogs = attLogsRes.recordset;

    // 4. Policy days ("لائحة" - unexcused absences without approved leave)
    const policyDays = await leavesRouter.getPolicyAbsenceDays(pool, {
      repId,
      startDate: startDateStr,
      endDate: inclusiveMonthEndStr
    });
    const policyDateSet = new Set(policyDays.map(p => p.date));

    // 5. Leave requests overlapping this month
    const leavesRes = await pool.request()
      .input('repId', sql.Int, repId)
      .input('startD', sql.VarChar(20), startDateStr)
      .input('endD', sql.VarChar(20), inclusiveMonthEndStr)
      .query(`
        SELECT id, leave_type, is_paid, start_date, end_date, days_count, reason, status, decision_note, reviewed_by_name, created_at
        FROM leave_requests
        WHERE rep_id = @repId AND start_date <= @endD AND end_date >= @startD
        ORDER BY created_at DESC
      `);

    // 6. Scheduled loans & installments for this employee
    const loansRes = await pool.request()
      .input('repName', sql.NVarChar, emp.name)
      .query(`
        SELECT
          l.id, l.title, l.loan_type, l.total_amount, l.installment_amount, l.total_installments, l.start_date, l.status, l.notes,
          (SELECT COUNT(*) FROM loan_installments WHERE loan_id = l.id AND status = 'paid') AS paid_installments,
          (SELECT ISNULL(SUM(paid_amount), 0) FROM loan_installments WHERE loan_id = l.id AND status = 'paid') AS total_paid_amount,
          (SELECT ISNULL(SUM(amount), 0) FROM loan_installments WHERE loan_id = l.id AND status = 'pending') AS remaining_amount
        FROM loans l
        WHERE l.entity_name = @repName
        ORDER BY l.created_at DESC
      `);

    const monthInstRes = await pool.request()
      .input('repName', sql.NVarChar, emp.name)
      .input('startD', sql.VarChar(20), startDateStr)
      .input('endD', sql.VarChar(20), endDateStr)
      .query(`
        SELECT i.id, i.loan_id, l.title AS loan_title, i.installment_number, i.due_date, i.amount, i.status, i.paid_amount, i.paid_date
        FROM loan_installments i
        JOIN loans l ON i.loan_id = l.id
        WHERE l.entity_name = @repName AND i.due_date >= @startD AND i.due_date < @endD
        ORDER BY i.due_date ASC
      `);

    // 7. Direct treasury/bank salary advances (transactions with withdrawal_sub_type = 'loan')
    const safeLoansRes = await pool.request()
      .input('repId', sql.Int, repId)
      .input('startD', sql.VarChar(20), startDateStr)
      .input('endD', sql.VarChar(20), endDateStr)
      .query(`
        SELECT id, amount, date, payment_method, withdrawal_sub_type, status, notes
        FROM transactions
        WHERE rep_id = @repId
          AND type = 'withdrawal'
          AND withdrawal_sub_type = 'loan'
          AND (status IN ('approved', 'disbursed') OR status IS NULL)
        ORDER BY date DESC
      `);
    const allSafeLoans = safeLoansRes.recordset;
    const monthSafeLoans = allSafeLoans.filter(t => {
      const d = new Date(t.date).toISOString().slice(0, 10);
      return d >= startDateStr && d < endDateStr;
    });

    // 8. Deposits / sales commission in month
    const depositsRes = await pool.request()
      .input('repId', sql.Int, repId)
      .input('startD', sql.VarChar(20), startDateStr)
      .input('endD', sql.VarChar(20), endDateStr)
      .query(`
        SELECT ISNULL(SUM(amount), 0) AS total
        FROM transactions
        WHERE rep_id = @repId AND type = 'deposit'
          AND date >= @startD AND date < @endD
          AND (status IN ('approved', 'disbursed') OR status IS NULL)
      `);
    const totalSales = Number(depositsRes.recordset[0]?.total) || 0;

    // 9. Compute live summary (used for current month preview or alongside saved payrollItem)
    const basic = Number(emp.basic_salary) || 0;
    const allowances = (Number(emp.transport_allowance) || 0) + (Number(emp.housing_allowance) || 0) + (Number(emp.other_allowance) || 0);
    const commissionAmt = (totalSales * (Number(emp.commission_rate) || 0)) / 100;

    const totalLateOnlyMins = attendanceLogs.reduce((s, a) => s + (Number(a.late_minutes) || 0), 0);
    const totalEarlyLeaveMins = attendanceLogs.reduce((s, a) => s + (Number(a.early_leave_minutes) || 0), 0);
    const totalDelayMins = totalLateOnlyMins + totalEarlyLeaveMins;
    const totalOvertimeMins = attendanceLogs.reduce((s, a) => s + (Number(a.overtime_minutes) || 0), 0);
    const overtimeAmt = (Number(emp.overtime_hourly_rate) > 0 && totalOvertimeMins > 0)
      ? (totalOvertimeMins / 60) * Number(emp.overtime_hourly_rate)
      : 0;

    const absentDatesSet = new Set(attendanceLogs.filter(a => a.status === 'absent' && !policyDateSet.has(a.date)).map(a => a.date));
    let absenceDays = absentDatesSet.size;
    for (const lv of leavesRes.recordset) {
      if (lv.status === 'approved' && !lv.is_paid && (lv.leave_type === 'half_day_late' || lv.leave_type === 'half_day_early')) {
        if (!policyDateSet.has(lv.start_date) && !absentDatesSet.has(lv.start_date)) {
          absenceDays += 0.5;
        }
      }
    }
    const policyDaysCount = policyDays.length;

    const absenceRate = Number(emp.absence_day_rate) > 0 ? Number(emp.absence_day_rate) : (basic > 0 ? basic / 30 : 0);
    const policyRate = Number(emp.policy_day_rate) > 0 ? Number(emp.policy_day_rate) : (absenceRate * 2);

    const absenceDeduction = absenceDays * absenceRate;
    const policyDeduction = policyDaysCount * policyRate;
    const lateDeduction = (totalDelayMins / 60) * (basic > 0 ? (basic / 30 / 8) : 0);
    const pendingInstallmentDue = monthInstRes.recordset
      .filter(i => i.status === 'pending')
      .reduce((s, i) => s + (Number(i.amount) || 0), 0);

    const bonusAmount = payrollItem ? (Number(payrollItem.bonus_amount) || 0) : 0;
    const otherDeduction = payrollItem ? (Number(payrollItem.other_deduction) || 0) : 0;

    const liveNetSalary = Math.max(0,
      (basic + allowances + commissionAmt + overtimeAmt + bonusAmount) -
      (absenceDeduction + policyDeduction + lateDeduction + pendingInstallmentDue + otherDeduction)
    );

    res.json({
      period: { year: y, month: m, startDate: startDateStr, endDate: inclusiveMonthEndStr },
      employee: emp,
      payrollItem,
      summary: {
        basic_salary: basic,
        allowances,
        total_sales: totalSales,
        commission_amount: commissionAmt,
        overtime_minutes: totalOvertimeMins,
        overtime_amount: overtimeAmt,
        late_only_minutes: totalLateOnlyMins,
        early_leave_minutes: totalEarlyLeaveMins,
        total_delay_minutes: totalDelayMins,
        late_deduction: payrollItem ? Number(payrollItem.late_deduction) : lateDeduction,
        absence_days: payrollItem ? Number(payrollItem.absence_days) : absenceDays,
        absence_day_rate: absenceRate,
        absence_deduction: payrollItem ? Number(payrollItem.absence_deduction) : absenceDeduction,
        policy_days: payrollItem ? Number(payrollItem.policy_days || 0) : policyDaysCount,
        policy_day_rate: policyRate,
        policy_deduction: payrollItem ? Number(payrollItem.policy_deduction || 0) : policyDeduction,
        loan_deduction: payrollItem ? Number(payrollItem.loan_deduction) : pendingInstallmentDue,
        safe_loans_month_total: monthSafeLoans.reduce((s, t) => s + (Number(t.amount) || 0), 0),
        total_loans_remaining: loansRes.recordset.reduce((s, l) => s + (Number(l.remaining_amount) || 0), 0),
        bonus_amount: bonusAmount,
        other_deduction: otherDeduction,
        net_salary: payrollItem ? Number(payrollItem.net_salary) : liveNetSalary
      },
      attendanceLogs,
      policyDays,
      leaves: leavesRes.recordset,
      loans: loansRes.recordset,
      monthInstallments: monthInstRes.recordset,
      safeLoans: allSafeLoans
    });
  } catch (error) {
    console.error('Error fetching employee salary details:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب تفاصيل راتب الموظف' });
  }
});

// POST /api/payroll/runs/:id/disburse - Finalize and disburse payroll run from Safe or Bank
app.post('/api/payroll/runs/:id/disburse', async (req, res) => {
  const runId = req.params.id;
  const { payment_method, bank_id, notes } = req.body;
  const userId = parseInt(req.headers['x-user-id']) || null;
  const userRole = req.headers['x-user-role'];

  if (userRole !== 'manager') {
    return res.status(403).json({ error: 'غير مسموح لغير المدراء بإتمام صرف مسيرات الرواتب' });
  }

  const payMethod = payment_method === 'bank_transfer' ? 'bank_transfer' : 'cash';

  try {
    const pool = getPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      const runRes = await transaction.request()
        .input('runId', sql.Int, runId)
        .query('SELECT * FROM payroll_runs WITH (UPDLOCK) WHERE id = @runId');

      if (runRes.recordset.length === 0) {
        await transaction.rollback();
        return res.status(404).json({ error: 'مسير الرواتب غير موجود' });
      }

      const run = runRes.recordset[0];
      if (run.status === 'disbursed') {
        await transaction.rollback();
        return res.status(400).json({ error: 'تم صرف هذا المسير بالفعل سابقاً' });
      }

      const totalAmount = Number(run.total_net_salary);
      if (totalAmount <= 0) {
        await transaction.rollback();
        return res.status(400).json({ error: 'إجمالي صافي مبالغ المسير صفر أو غير صحيح' });
      }

      // Check balance
      if (payMethod === 'bank_transfer') {
        if (!bank_id) {
          await transaction.rollback();
          return res.status(400).json({ error: 'الحساب البنكي المصدر للصرف مطلوب' });
        }
        const depRes = await transaction.request()
          .input('bankId', sql.Int, bank_id)
          .query(`
            SELECT ISNULL(SUM(CASE WHEN type = 'deposit' THEN amount ELSE 0 END), 0) AS total
            FROM transactions WHERE bank_id = @bankId AND (status IN ('approved', 'disbursed') OR status IS NULL)
          `);
        const wdRes = await transaction.request()
          .input('bankId', sql.Int, bank_id)
          .query(`
            SELECT ISNULL(SUM(CASE WHEN type IN ('withdrawal', 'company_transfer') THEN amount ELSE 0 END), 0) AS total
            FROM transactions WHERE bank_id = @bankId AND (status IN ('approved', 'disbursed') OR status IS NULL)
          `);
        const bankRes = await transaction.request()
          .input('bankId', sql.Int, bank_id)
          .query('SELECT initial_balance FROM banks WHERE id = @bankId');

        const initialBal = Number(bankRes.recordset[0]?.initial_balance) || 0;
        const currentBankBal = initialBal + Number(depRes.recordset[0]?.total || 0) - Number(wdRes.recordset[0]?.total || 0);

        if (currentBankBal < totalAmount) {
          await transaction.rollback();
          return res.status(400).json({
            error: `رصيد البنك الحالي (${currentBankBal.toLocaleString('ar-EG')} ج.م) أقل من قيمة إجمالي مسير الرواتب (${totalAmount.toLocaleString('ar-EG')} ج.م).`
          });
        }
      } else {
        const currentCashBalance = await getSafeCashBalance(transaction);

        if (currentCashBalance < totalAmount) {
          await transaction.rollback();
          return res.status(400).json({
            error: `رصيد الخزينة الحالي (${currentCashBalance.toLocaleString('ar-EG')} ج.م) غير كافٍ لصرف مسير الرواتب بقيمة (${totalAmount.toLocaleString('ar-EG')} ج.م).`
          });
        }
      }

      // Record transaction
      const txNotes = notes || `صرف مسير رواتب شهر ${run.month} / ${run.year}`;
      const insertTxRes = await transaction.request()
        .input('bankId', sql.Int, payMethod === 'bank_transfer' ? bank_id : null)
        .input('type', sql.VarChar, 'withdrawal')
        .input('paymentMethod', sql.VarChar, payMethod)
        .input('subType', sql.NVarChar, 'salary')
        .input('amount', sql.Decimal(18, 2), totalAmount)
        .input('date', sql.DateTime, new Date())
        .input('notes', sql.NVarChar, txNotes)
        .input('status', sql.VarChar, 'disbursed')
        .input('createdBy', sql.Int, userId)
        .query(`
          INSERT INTO transactions (bank_id, type, payment_method, withdrawal_sub_type, amount, date, notes, status, created_by)
          OUTPUT INSERTED.id
          VALUES (@bankId, @type, @paymentMethod, @subType, @amount, @date, @notes, @status, @createdBy)
        `);

      // Update payroll_runs status
      await transaction.request()
        .input('runId', sql.Int, runId)
        .input('payMethod', sql.VarChar, payMethod)
        .input('bankId', sql.Int, payMethod === 'bank_transfer' ? bank_id : null)
        .query(`
          UPDATE payroll_runs
          SET status = 'disbursed',
              payment_method = @payMethod,
              bank_id = @bankId,
              disbursed_at = GETDATE()
          WHERE id = @runId
        `);

      // Update items status to paid
      await transaction.request()
        .input('runId', sql.Int, runId)
        .query("UPDATE payroll_items SET status = 'paid' WHERE payroll_run_id = @runId");

      await transaction.commit();

      logAuditLog(req, 'إتمام صرف مسير الرواتب', 'payroll_run', parseInt(runId), { amount: totalAmount, payment_method: payMethod });
      res.json({ message: 'تم إتمام صرف مسير الرواتب وتسجيل حركة الصرف بنجاح' });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error disbursing payroll run:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء صرف مسير الرواتب' });
  }
});

// DELETE /api/payroll/runs/:id - Delete a draft payroll run
app.delete('/api/payroll/runs/:id', async (req, res) => {
  const runId = req.params.id;
  const userRole = req.headers['x-user-role'];

  if (userRole !== 'manager') {
    return res.status(403).json({ error: 'غير مسموح لغير المدراء بحذف مسيرات الرواتب' });
  }

  try {
    const pool = getPool();
    const checkRes = await pool.request()
      .input('runId', sql.Int, runId)
      .query('SELECT status FROM payroll_runs WHERE id = @runId');

    if (checkRes.recordset.length === 0) {
      return res.status(404).json({ error: 'مسير الرواتب غير موجود' });
    }

    if (checkRes.recordset[0].status === 'disbursed') {
      return res.status(400).json({ error: 'لا يمكن حذف مسير تم صرفه بالفعل' });
    }

    await pool.request()
      .input('runId', sql.Int, runId)
      .query('DELETE FROM payroll_runs WHERE id = @runId');

    logAuditLog(req, 'حذف مسير رواتب مسودة', 'payroll_run', parseInt(runId));
    res.json({ message: 'تم حذف مسير الرواتب بنجاح' });
  } catch (error) {
    console.error('Error deleting payroll run:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حذف مسير الرواتب' });
  }
});

// ==================== OWNER ACCOUNT (جاري المالك / التمويل الشخصي) API ENDPOINTS ====================

// GET /api/owner-account/summary - Get total owner deposits, total repayments, and net balance owed to owner
app.get('/api/owner-account/summary', async (req, res) => {
  try {
    const pool = getPool();
    const depRes = await pool.request().query(`
      SELECT ISNULL(SUM(amount), 0) AS total_deposited
      FROM transactions
      WHERE withdrawal_sub_type = 'owner_funding'
        AND (status IN ('approved', 'disbursed') OR status IS NULL)
    `);
    const repRes = await pool.request().query(`
      SELECT ISNULL(SUM(amount), 0) AS total_repaid
      FROM transactions
      WHERE withdrawal_sub_type = 'owner_repayment'
        AND (status IN ('approved', 'disbursed') OR status IS NULL)
    `);

    const total_deposited = Number(depRes.recordset[0]?.total_deposited) || 0;
    const total_repaid = Number(repRes.recordset[0]?.total_repaid) || 0;
    const net_owed = total_deposited - total_repaid;

    res.json({
      total_deposited,
      total_repaid,
      net_owed
    });
  } catch (error) {
    console.error('Error fetching owner account summary:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب ملخص حساب جاري المالك' });
  }
});

// GET /api/owner-account/transactions - List all owner funding and repayment transactions with purpose tracking
app.get('/api/owner-account/transactions', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query(`
      SELECT 
        t.id, t.type, t.payment_method, t.withdrawal_sub_type, t.amount, t.date, t.notes, t.receipt_image,
        t.bank_id, t.status, t.purpose_type, t.purpose_target_id, t.purpose_notes, t.created_at,
        b.name AS bank_name, b.account_number AS bank_account_number,
        u.username AS creator_name,
        u2.username AS approver_name
      FROM transactions t
      LEFT JOIN banks b ON t.bank_id = b.id
      LEFT JOIN users u ON t.created_by = u.id
      LEFT JOIN users u2 ON t.approved_by = u2.id
      WHERE t.withdrawal_sub_type IN ('owner_funding', 'owner_repayment')
      ORDER BY t.date DESC, t.id DESC
    `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching owner account transactions:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب سجل كشف حساب جاري المالك' });
  }
});

// POST /api/owner-account/deposit - Add owner funding deposit (with purpose/allocation tracking)
app.post('/api/owner-account/deposit', async (req, res) => {
  const { amount, bank_id, payment_method, date, notes, receipt_image, purpose_type, purpose_target_id, purpose_notes } = req.body;
  const userId = parseInt(req.headers['x-user-id']) || null;
  const userRole = req.headers['x-user-role'] || 'manager';

  const numericAmount = Number(amount);
  if (!numericAmount || numericAmount <= 0) {
    return res.status(400).json({ error: 'المبلغ يجب أن يكون أكبر من صفر' });
  }

  const payMethod = payment_method || (bank_id ? 'bank_transfer' : 'cash');
  const targetStatus = userRole === 'accountant' ? 'pending' : 'approved';

  try {
    const pool = getPool();
    const result = await pool.request()
      .input('bankId', sql.Int, bank_id || null)
      .input('type', sql.VarChar, 'deposit')
      .input('paymentMethod', sql.VarChar, payMethod)
      .input('subType', sql.NVarChar, 'owner_funding')
      .input('amount', sql.Decimal(18, 2), numericAmount)
      .input('date', sql.DateTime, date ? new Date(date) : new Date())
      .input('notes', sql.NVarChar, notes || 'إيداع تمويل شخصي من صاحب الشركة')
      .input('receiptImage', sql.NVarChar, receipt_image || null)
      .input('purposeType', sql.NVarChar, purpose_type || null)
      .input('purposeTargetId', sql.Int, purpose_target_id || null)
      .input('purposeNotes', sql.NVarChar, purpose_notes || null)
      .input('status', sql.VarChar, targetStatus)
      .input('createdBy', sql.Int, userId)
      .input('approvedBy', sql.Int, userRole === 'manager' ? userId : null)
      .query(`
        INSERT INTO transactions (
          bank_id, type, payment_method, withdrawal_sub_type, amount, date, notes, 
          receipt_image, purpose_type, purpose_target_id, purpose_notes, status, created_by, approved_by
        )
        OUTPUT INSERTED.id
        VALUES (
          @bankId, @type, @paymentMethod, @subType, @amount, @date, @notes, 
          @receiptImage, @purposeType, @purposeTargetId, @purposeNotes, @status, @createdBy, @approvedBy
        )
      `);

    const insertedId = result.recordset[0].id;
    try {
      await logAuditLog(req, userRole === 'accountant' ? 'طلب إيداع تمويل من صاحب الشركة' : 'إيداع تمويل من صاحب الشركة', 'transaction', insertedId, { amount: numericAmount, purpose_type, bank_id, status: targetStatus });
    } catch (auditErr) {
      console.error('Audit log error:', auditErr);
    }

    const message = userRole === 'accountant'
      ? 'تم إرسال طلب إيداع التمويل الشخصي بنجاح وهو بانتظار موافقة المدير ⏳'
      : 'تم تسجيل إيداع التمويل الشخصي بنجاح!';

    res.status(201).json({ message, transactionId: insertedId, status: targetStatus });
  } catch (error) {
    console.error('Error adding owner funding deposit:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تسجيل إيداع تمويل المالك' });
  }
});

// POST /api/owner-account/repay - Repay owner from safe or bank
app.post('/api/owner-account/repay', async (req, res) => {
  const { amount, bank_id, payment_method, date, notes, receipt_image } = req.body;
  const userId = parseInt(req.headers['x-user-id']) || null;
  const userRole = req.headers['x-user-role'] || 'manager';

  const numericAmount = Number(amount);
  if (!numericAmount || numericAmount <= 0) {
    return res.status(400).json({ error: 'المبلغ يجب أن يكون أكبر من صفر' });
  }

  const payMethod = payment_method || (bank_id ? 'bank_transfer' : 'cash');

  try {
    const pool = getPool();

    if (userRole === 'accountant') {
      // Accountants submit as pending requests (no immediate funds deduction)
      const result = await pool.request()
        .input('bankId', sql.Int, bank_id || null)
        .input('type', sql.VarChar, 'withdrawal')
        .input('paymentMethod', sql.VarChar, payMethod)
        .input('subType', sql.NVarChar, 'owner_repayment')
        .input('amount', sql.Decimal(18, 2), numericAmount)
        .input('date', sql.DateTime, date ? new Date(date) : new Date())
        .input('notes', sql.NVarChar, notes || 'طلب سداد مستحقات لصاحب الشركة')
        .input('receiptImage', sql.NVarChar, receipt_image || null)
        .input('status', sql.VarChar, 'pending')
        .input('createdBy', sql.Int, userId)
        .query(`
          INSERT INTO transactions (
            bank_id, type, payment_method, withdrawal_sub_type, amount, date, notes, 
            receipt_image, status, created_by
          )
          OUTPUT INSERTED.id
          VALUES (
            @bankId, @type, @paymentMethod, @subType, @amount, @date, @notes, 
            @receiptImage, @status, @createdBy
          )
        `);

      const insertedId = result.recordset[0].id;
      try {
        await logAuditLog(req, 'طلب سداد مستحقات صاحب الشركة', 'transaction', insertedId, { amount: numericAmount, bank_id, status: 'pending' });
      } catch (auditErr) {
        console.error('Audit log error:', auditErr);
      }

      return res.status(201).json({ message: 'تم إرسال طلب سداد مستحقات صاحب الشركة بنجاح وهو بانتظار موافقة المدير ⏳', transactionId: insertedId, status: 'pending' });
    }

    // Manager direct approval submission
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      // 1. Calculate current net owed to owner
      const depRes = await transaction.request().query(`
        SELECT ISNULL(SUM(amount), 0) AS total_deposited
        FROM transactions WITH (UPDLOCK)
        WHERE withdrawal_sub_type = 'owner_funding'
          AND (status IN ('approved', 'disbursed') OR status IS NULL)
      `);
      const repRes = await transaction.request().query(`
        SELECT ISNULL(SUM(amount), 0) AS total_repaid
        FROM transactions WITH (UPDLOCK)
        WHERE withdrawal_sub_type = 'owner_repayment'
          AND (status IN ('approved', 'disbursed') OR status IS NULL)
      `);

      const totalDeposited = Number(depRes.recordset[0]?.total_deposited) || 0;
      const totalRepaid = Number(repRes.recordset[0]?.total_repaid) || 0;
      const netOwed = totalDeposited - totalRepaid;

      if (numericAmount > netOwed) {
        await transaction.rollback();
        return res.status(400).json({
          error: `المبلغ المطلوب سداده (${numericAmount.toLocaleString('ar-EG')} ج.م) أكبر من إجمالي مستحقات المالك الحالية (${netOwed.toLocaleString('ar-EG')} ج.م).`
        });
      }

      // 2. Check source balance (Bank or Safe)
      if (payMethod === 'bank_transfer') {
        if (!bank_id) {
          await transaction.rollback();
          return res.status(400).json({ error: 'يرجى اختيار البنك المراد السداد منه' });
        }

        const bDepRes = await transaction.request()
          .input('bankId', sql.Int, bank_id)
          .query(`
            SELECT ISNULL(SUM(CASE WHEN type = 'deposit' THEN amount ELSE 0 END), 0) AS total
            FROM transactions WHERE bank_id = @bankId AND (status IN ('approved', 'disbursed') OR status IS NULL)
          `);
        const bWdRes = await transaction.request()
          .input('bankId', sql.Int, bank_id)
          .query(`
            SELECT ISNULL(SUM(CASE WHEN type IN ('withdrawal', 'company_transfer') THEN amount ELSE 0 END), 0) AS total
            FROM transactions WHERE bank_id = @bankId AND (status IN ('approved', 'disbursed') OR status IS NULL)
          `);
        const bankRes = await transaction.request()
          .input('bankId', sql.Int, bank_id)
          .query('SELECT initial_balance FROM banks WHERE id = @bankId');

        const initialBal = Number(bankRes.recordset[0]?.initial_balance) || 0;
        const currentBankBal = initialBal + Number(bDepRes.recordset[0]?.total || 0) - Number(bWdRes.recordset[0]?.total || 0);

        if (currentBankBal < numericAmount) {
          await transaction.rollback();
          return res.status(400).json({
            error: `رصيد البنك الحالي (${currentBankBal.toLocaleString('ar-EG')} ج.م) غير كافٍ لإتمام عملية السداد (${numericAmount.toLocaleString('ar-EG')} ج.م).`
          });
        }
      } else {
        const currentCashBalance = await getSafeCashBalance(transaction);
        if (currentCashBalance < numericAmount) {
          await transaction.rollback();
          return res.status(400).json({
            error: `رصيد الخزينة الحالي (${currentCashBalance.toLocaleString('ar-EG')} ج.م) غير كافٍ لإتمام عملية السداد (${numericAmount.toLocaleString('ar-EG')} ج.م).`
          });
        }
      }

      // 3. Insert repayment transaction as approved
      const result = await transaction.request()
        .input('bankId', sql.Int, bank_id || null)
        .input('type', sql.VarChar, 'withdrawal')
        .input('paymentMethod', sql.VarChar, payMethod)
        .input('subType', sql.NVarChar, 'owner_repayment')
        .input('amount', sql.Decimal(18, 2), numericAmount)
        .input('date', sql.DateTime, date ? new Date(date) : new Date())
        .input('notes', sql.NVarChar, notes || 'سداد مستحقات لصاحب الشركة')
        .input('receiptImage', sql.NVarChar, receipt_image || null)
        .input('status', sql.VarChar, 'approved')
        .input('createdBy', sql.Int, userId)
        .input('approvedBy', sql.Int, userId)
        .query(`
          INSERT INTO transactions (
            bank_id, type, payment_method, withdrawal_sub_type, amount, date, notes, 
            receipt_image, status, created_by, approved_by
          )
          OUTPUT INSERTED.id
          VALUES (
            @bankId, @type, @paymentMethod, @subType, @amount, @date, @notes, 
            @receiptImage, @status, @createdBy, @approvedBy
          )
        `);

      const insertedId = result.recordset[0].id;
      await transaction.commit();

      try {
        await logAuditLog(req, 'سداد مستحقات صاحب الشركة', 'transaction', insertedId, { amount: numericAmount, bank_id });
      } catch (auditErr) {
        console.error('Audit log error:', auditErr);
      }

      res.status(201).json({ message: 'تم تسجيل سداد مستحقات صاحب الشركة بنجاح', transactionId: insertedId });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error adding owner repayment:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تسجيل سداد مستحقات المالك' });
  }
});

// POST /api/owner-account/transactions/:id/approve - Approve pending owner funding/repayment (Manager only)
app.post('/api/owner-account/transactions/:id/approve', async (req, res) => {
  const txId = req.params.id;
  const userId = parseInt(req.headers['x-user-id']) || null;
  const userRole = req.headers['x-user-role'];

  if (userRole !== 'manager') {
    return res.status(403).json({ error: 'غير مسموح لغير المدراء باعتماء الطلبات المعلقة' });
  }

  try {
    const pool = getPool();
    const txRes = await pool.request()
      .input('id', sql.Int, txId)
      .query("SELECT * FROM transactions WHERE id = @id AND withdrawal_sub_type IN ('owner_funding', 'owner_repayment')");

    if (txRes.recordset.length === 0) {
      return res.status(404).json({ error: 'العملية غير موجودة أو غير مسجلة بحساب المالك' });
    }

    const tx = txRes.recordset[0];
    if (tx.status === 'approved' || tx.status === 'disbursed') {
      return res.status(400).json({ error: 'هذه العملية معتمدة بالفعل' });
    }

    // If approving repayment, check balance and net owed
    if (tx.withdrawal_sub_type === 'owner_repayment') {
      const depRes = await pool.request().query(`
        SELECT ISNULL(SUM(amount), 0) AS total_deposited
        FROM transactions WHERE withdrawal_sub_type = 'owner_funding' AND (status IN ('approved', 'disbursed') OR status IS NULL)
      `);
      const repRes = await pool.request().query(`
        SELECT ISNULL(SUM(amount), 0) AS total_repaid
        FROM transactions WHERE withdrawal_sub_type = 'owner_repayment' AND (status IN ('approved', 'disbursed') OR status IS NULL)
      `);
      const netOwed = (Number(depRes.recordset[0]?.total_deposited) || 0) - (Number(repRes.recordset[0]?.total_repaid) || 0);

      if (Number(tx.amount) > netOwed) {
        return res.status(400).json({
          error: `تعذر اعتماد السداد: مبلغ العملية (${Number(tx.amount).toLocaleString('ar-EG')} ج.م) يتجاوز صافي مستحقات المالك الحالية (${netOwed.toLocaleString('ar-EG')} ج.م).`
        });
      }
    }

    await pool.request()
      .input('id', sql.Int, txId)
      .input('approvedBy', sql.Int, userId)
      .query("UPDATE transactions SET status = 'approved', approved_by = @approvedBy WHERE id = @id");

    try {
      await logAuditLog(req, 'موافقة واعتماد طلب حساب المالك', 'transaction', txId, { amount: tx.amount, sub_type: tx.withdrawal_sub_type });
    } catch (auditErr) {
      console.error('Audit log error:', auditErr);
    }

    res.json({ message: 'تمت الموافقة على الطلب واعتما ده بنجاح وتحديث كشف حساب المالك! ✅' });
  } catch (error) {
    console.error('Error approving owner account transaction:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء اعتماد العملية' });
  }
});

// POST /api/owner-account/transactions/:id/reject - Reject pending owner funding/repayment (Manager only)
app.post('/api/owner-account/transactions/:id/reject', async (req, res) => {
  const txId = req.params.id;
  const userId = parseInt(req.headers['x-user-id']) || null;
  const userRole = req.headers['x-user-role'];

  if (userRole !== 'manager') {
    return res.status(403).json({ error: 'غير مسموح لغير المدراء برفض الطلبات' });
  }

  try {
    const pool = getPool();
    const txRes = await pool.request()
      .input('id', sql.Int, txId)
      .query("SELECT * FROM transactions WHERE id = @id AND withdrawal_sub_type IN ('owner_funding', 'owner_repayment')");

    if (txRes.recordset.length === 0) {
      return res.status(404).json({ error: 'العملية غير موجودة أو غير مسجلة بحساب المالك' });
    }

    await pool.request()
      .input('id', sql.Int, txId)
      .input('approvedBy', sql.Int, userId)
      .query("UPDATE transactions SET status = 'rejected', approved_by = @approvedBy WHERE id = @id");

    try {
      await logAuditLog(req, 'رفض طلب حساب المالك', 'transaction', txId, { sub_type: txRes.recordset[0]?.withdrawal_sub_type });
    } catch (auditErr) {
      console.error('Audit log error:', auditErr);
    }

    res.json({ message: 'تم رفض الطلب بنجاح ❌' });
  } catch (error) {
    console.error('Error rejecting owner account transaction:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء رفض العملية' });
  }
});

// POST /api/owner-account/transactions/:id/disburse - Accountant completes owner repayment delivery after manager approval
app.post('/api/owner-account/transactions/:id/disburse', async (req, res) => {
  const txId = req.params.id;
  const userId = parseInt(req.headers['x-user-id']) || null;
  const userRole = req.headers['x-user-role'];

  try {
    const pool = getPool();
    const txRes = await pool.request()
      .input('id', sql.Int, txId)
      .query("SELECT * FROM transactions WHERE id = @id AND withdrawal_sub_type = 'owner_repayment'");

    if (txRes.recordset.length === 0) {
      return res.status(404).json({ error: 'عملية السداد غير موجودة' });
    }

    const tx = txRes.recordset[0];
    if (tx.status === 'disbursed') {
      return res.status(400).json({ error: 'تم تسليم وإتمام هذه العملية بالفعل' });
    }

    if (tx.status !== 'approved') {
      return res.status(400).json({ error: 'لا يمكن إتمام التسليم إلا بعد موافقة المدير أولاً' });
    }

    await pool.request()
      .input('id', sql.Int, txId)
      .query("UPDATE transactions SET status = 'disbursed' WHERE id = @id");

    try {
      await logAuditLog(req, 'إتمام سداد وتسليم مبالغ المالك', 'transaction', txId, { amount: tx.amount, bank_id: tx.bank_id });
    } catch (auditErr) {
      console.error('Audit log error:', auditErr);
    }

    res.json({ message: 'تم إتمام السداد وتسليم الفلوس بنجاح! 🤝✅' });
  } catch (error) {
    console.error('Error completing owner repayment disbursement:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء إتمام عملية تسليم السداد' });
  }
});

// PUT /api/owner-account/transactions/:id - Edit an existing owner account transaction
app.put('/api/owner-account/transactions/:id', async (req, res) => {
  const txId = req.params.id;
  const { amount, bank_id, payment_method, date, notes, receipt_image, purpose_type, purpose_target_id, purpose_notes } = req.body;
  const userRole = req.headers['x-user-role'];

  if (userRole !== 'manager') {
    return res.status(403).json({ error: 'غير مسموح لغير المدراء بتعديل معاملات حساب جاري المالك' });
  }

  const numericAmount = Number(amount);
  if (!numericAmount || numericAmount <= 0) {
    return res.status(400).json({ error: 'المبلغ يجب أن يكون أكبر من صفر' });
  }

  const payMethod = payment_method || (bank_id ? 'bank_transfer' : 'cash');

  try {
    const pool = getPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      // 1. Fetch current transaction
      const txCheck = await transaction.request()
        .input('txId', sql.Int, txId)
        .query("SELECT * FROM transactions WITH (UPDLOCK) WHERE id = @txId AND withdrawal_sub_type IN ('owner_funding', 'owner_repayment')");

      if (txCheck.recordset.length === 0) {
        await transaction.rollback();
        return res.status(404).json({ error: 'العملية غير موجودة أو ليست تابعة لحساب المالك' });
      }

      const existingTx = txCheck.recordset[0];
      const isFunding = existingTx.withdrawal_sub_type === 'owner_funding';

      // 2. Validation for repayments
      if (!isFunding) {
        // Calculate net owed excluding this transaction's old amount
        const depRes = await transaction.request().query(`
          SELECT ISNULL(SUM(amount), 0) AS total_deposited
          FROM transactions WITH (UPDLOCK)
          WHERE withdrawal_sub_type = 'owner_funding'
            AND (status IN ('approved', 'disbursed') OR status IS NULL)
        `);
        const repRes = await transaction.request()
          .input('txId', sql.Int, txId)
          .query(`
            SELECT ISNULL(SUM(amount), 0) AS total_repaid
            FROM transactions WITH (UPDLOCK)
            WHERE withdrawal_sub_type = 'owner_repayment' AND id <> @txId
              AND (status IN ('approved', 'disbursed') OR status IS NULL)
          `);

        const totalDeposited = Number(depRes.recordset[0]?.total_deposited) || 0;
        const totalOtherRepaid = Number(repRes.recordset[0]?.total_repaid) || 0;
        const availableMaxRepay = totalDeposited - totalOtherRepaid;

        if (numericAmount > availableMaxRepay) {
          await transaction.rollback();
          return res.status(400).json({
            error: `المبلغ المعدل (${numericAmount.toLocaleString('ar-EG')} ج.م) يتجاوز الحد الأقصى للمستحقات القابلة للسداد (${availableMaxRepay.toLocaleString('ar-EG')} ج.م).`
          });
        }
      }

      // 3. Update transaction
      await transaction.request()
        .input('txId', sql.Int, txId)
        .input('bankId', sql.Int, bank_id || null)
        .input('paymentMethod', sql.VarChar, payMethod)
        .input('amount', sql.Decimal(18, 2), numericAmount)
        .input('date', sql.DateTime, date ? new Date(date) : existingTx.date)
        .input('notes', sql.NVarChar, notes !== undefined ? notes : existingTx.notes)
        .input('receiptImage', sql.NVarChar, receipt_image !== undefined ? receipt_image : existingTx.receipt_image)
        .input('purposeType', sql.NVarChar, purpose_type !== undefined ? purpose_type : existingTx.purpose_type)
        .input('purposeTargetId', sql.Int, purpose_target_id !== undefined ? purpose_target_id : existingTx.purpose_target_id)
        .input('purposeNotes', sql.NVarChar, purpose_notes !== undefined ? purpose_notes : existingTx.purpose_notes)
        .query(`
          UPDATE transactions
          SET bank_id = @bankId,
              payment_method = @paymentMethod,
              amount = @amount,
              date = @date,
              notes = @notes,
              receipt_image = @receiptImage,
              purpose_type = @purposeType,
              purpose_target_id = @purposeTargetId,
              purpose_notes = @purposeNotes
          WHERE id = @txId
        `);

      await transaction.commit();

      try {
        await logAuditLog(req, 'تعديل عملية في حساب جاري المالك', 'transaction', parseInt(txId), { amount: numericAmount, isFunding });
      } catch (auditErr) {
        console.error('Audit log error:', auditErr);
      }

      res.json({ message: 'تم تعديل العملية بنجاح' });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error updating owner account transaction:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تعديل المعاملة' });
  }
});

// DELETE /api/owner-account/transactions/:id - Delete an owner account transaction (Manager only)
app.delete('/api/owner-account/transactions/:id', async (req, res) => {
  const txId = req.params.id;
  const userRole = req.headers['x-user-role'];

  if (userRole !== 'manager') {
    return res.status(403).json({ error: 'غير مسموح لغير المدراء بحذف معاملات حساب جاري المالك' });
  }

  try {
    const pool = getPool();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();

    try {
      // 1. Fetch transaction
      const txCheck = await transaction.request()
        .input('txId', sql.Int, txId)
        .query("SELECT * FROM transactions WITH (UPDLOCK) WHERE id = @txId AND withdrawal_sub_type IN ('owner_funding', 'owner_repayment')");

      if (txCheck.recordset.length === 0) {
        await transaction.rollback();
        return res.status(404).json({ error: 'العملية غير موجودة أو ليست تابعة لحساب المالك' });
      }

      const existingTx = txCheck.recordset[0];
      const isFunding = existingTx.withdrawal_sub_type === 'owner_funding';

      // 2. If deleting funding, validate that total remaining funding >= total repaid
      if (isFunding) {
        const depRes = await transaction.request()
          .input('txId', sql.Int, txId)
          .query(`
            SELECT ISNULL(SUM(amount), 0) AS total_deposited
            FROM transactions WITH (UPDLOCK)
            WHERE withdrawal_sub_type = 'owner_funding' AND id <> @txId
              AND (status IN ('approved', 'disbursed') OR status IS NULL)
          `);
        const repRes = await transaction.request().query(`
          SELECT ISNULL(SUM(amount), 0) AS total_repaid
          FROM transactions WITH (UPDLOCK)
          WHERE withdrawal_sub_type = 'owner_repayment'
            AND (status IN ('approved', 'disbursed') OR status IS NULL)
        `);

        const remainingFunding = Number(depRes.recordset[0]?.total_deposited) || 0;
        const totalRepaid = Number(repRes.recordset[0]?.total_repaid) || 0;

        if (remainingFunding < totalRepaid) {
          await transaction.rollback();
          return res.status(400).json({
            error: `لا يمكن حذف إيداع التمويل هذا لأن إجمالي المسدادات الحالية للمالك (${totalRepaid.toLocaleString('ar-EG')} ج.م) أكبر من المتبقي من التمويل بعد الحذف (${remainingFunding.toLocaleString('ar-EG')} ج.م).`
          });
        }
      }

      // 3. Delete transaction
      await transaction.request()
        .input('txId', sql.Int, txId)
        .query('DELETE FROM transactions WHERE id = @txId');

      await transaction.commit();

      try {
        await logAuditLog(req, 'حذف عملية من حساب جاري المالك', 'transaction', parseInt(txId), { amount: existingTx.amount, isFunding });
      } catch (auditErr) {
        console.error('Audit log error:', auditErr);
      }

      res.json({ message: 'تم حذف العملية من حساب جاري المالك بنجاح' });
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  } catch (error) {
    console.error('Error deleting owner account transaction:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حذف المعاملة' });
  }
});

// Start Database connection and then Express server
connectDB()
  .then(async (pool) => {
    try {
      const converted = await attendanceRouter.autoConvertAfternoonCheckouts(pool);
      if (converted > 0) {
        console.log(`Auto-converted ${converted} post-12PM single attendance punch(es) to check-out only.`);
      }
    } catch (convErr) {
      console.error('Warning: autoConvertAfternoonCheckouts skipped:', convErr.message);
    }
    app.listen(PORT, () => {
      console.log(`Server is running on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Database connection failed. Exiting server...');
    process.exit(1);
  });
