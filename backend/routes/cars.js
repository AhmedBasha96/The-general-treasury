// backend/routes/cars.js
// Routes for managing cars (plate number + image)
const express = require('express');
const router = express.Router();
const path = require('path');
const multer = require('multer');
const { getPool, sql } = require('../db');
let sharp;
try { sharp = require('sharp'); } catch (e) { console.warn('sharp not loaded yet:', e.message); }

// Ensure uploads folder exists
const uploadsDir = path.join(__dirname, '..', 'uploads', 'cars');
const fs = require('fs');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Multer memory storage configuration for sharp processing
const storage = multer.memoryStorage();
const upload = multer({ 
  storage: storage,
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB max upload buffer
});

// Helper function to compress and convert images to WebP (~30-50KB) on the fly during upload
async function processAndSaveImage(file, base64Str) {
  let fileBuffer = null;
  let originalName = 'odometer.jpg';

  if (file) {
    fileBuffer = file.buffer;
    originalName = file.originalname || 'odometer.jpg';
    if (!fileBuffer && file.path && fs.existsSync(file.path)) {
      try { fileBuffer = fs.readFileSync(file.path); } catch (e) {}
    }
  }

  if (!fileBuffer && base64Str) {
    try {
      const cleanBase64 = String(base64Str).replace(/^data:image\/\w+;base64,/, '');
      fileBuffer = Buffer.from(cleanBase64, 'base64');
    } catch (e) {
      console.error('Error decoding base64 image:', e);
    }
  }

  if (!fileBuffer || fileBuffer.length === 0) return null;

  const filename = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}.webp`;
  const targetPath = path.join(uploadsDir, filename);

  try {
    const sharpInstance = getSharpInstance();
    if (sharpInstance) {
      await sharpInstance(fileBuffer)
        .resize({ width: 1000, height: 1000, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 70 })
        .toFile(targetPath);
      return `uploads/cars/${filename}`.replace(/\\/g, '/');
    }
  } catch (err) {
    console.error('Error during sharp image compression:', err);
  }

  // Fallback if sharp fails: only save allowed safe image extensions with generated filename
  const rawExt = path.extname(String(originalName || '')).toLowerCase();
  const safeExt = ['.jpg', '.jpeg', '.png', '.webp'].includes(rawExt) ? rawExt : '.jpg';
  const fallbackName = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}${safeExt}`;
  const fallbackPath = path.join(uploadsDir, fallbackName);
  fs.writeFileSync(fallbackPath, fileBuffer);
  return `uploads/cars/${fallbackName}`.replace(/\\/g, '/');
}

const fixUtf8String = (str) => {
  if (str === null || str === undefined) return '';
  let s = String(str);
  if (!s.trim()) return '';
  try {
    if (s.includes('%')) {
      return decodeURIComponent(s);
    }
    // If str is already valid Arabic text, keep it as is
    if (/[\u0600-\u06FF]/.test(s)) {
      return s;
    }
    const decoded = Buffer.from(s, 'latin1').toString('utf8');
    if (/[\u0600-\u06FF]/.test(decoded)) {
      return decoded;
    }
    return s;
  } catch (e) {
    return s;
  }
};

const parseSafeInt = (val) => {
  if (val === null || val === undefined || val === '') return null;
  const westernVal = String(val)
    .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
    .replace(/[^\d]/g, '');
  if (!westernVal) return null;
  const parsed = parseInt(westernVal, 10);
  return isNaN(parsed) ? null : parsed;
};

const parseSafeFloat = (val) => {
  if (val === null || val === undefined || val === '') return null;
  const westernVal = String(val)
    .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
    .replace(/[^\d.]/g, '');
  if (!westernVal) return null;
  const parsed = parseFloat(westernVal);
  return isNaN(parsed) ? null : parsed;
};

// GET /api/cars - list all cars with expense aggregations and driver assignment
router.get('/', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query(`
      SELECT 
        c.id, 
        c.plate_number, 
        c.plate_letters, 
        c.plate_numbers, 
        c.driver_name,
        c.driver_rep_id,
        r.name AS rep_driver_name,
        r.code AS rep_driver_code,
        c.vehicle_type,
        c.model,
        c.image_path,
        ISNULL(c.odometer_km, 0) AS odometer_km,
        ISNULL(c.last_odometer, ISNULL(c.odometer_km, 0)) AS last_odometer,
        c.last_oil_change_km,
        ISNULL(c.oil_change_interval_km, 10000) AS oil_change_interval_km,
        c.next_oil_change_km,
        CONVERT(VARCHAR(10), c.last_oil_change_date, 120) AS last_oil_change_date,
        CASE 
          WHEN c.next_oil_change_km IS NOT NULL AND c.next_oil_change_km > 0 THEN 
            (c.next_oil_change_km - ISNULL(c.last_odometer, ISNULL(c.odometer_km, 0))) 
          ELSE NULL 
        END AS remaining_oil_km,
        CONVERT(VARCHAR(10), c.license_expiry_date, 120) AS license_expiry_date,
        ISNULL(c.status, N'نشطة') AS status,
        ISNULL(c.fuel_type, N'سولار') AS fuel_type,
        c.notes,
        ISNULL(SUM(CASE WHEN t.type = 'withdrawal' AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL) THEN t.amount ELSE 0 END), 0) AS total_expenses,
        ISNULL(SUM(CASE WHEN t.type = 'withdrawal' AND t.withdrawal_sub_type = 'car_gas' AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL) THEN t.amount ELSE 0 END), 0) AS gas_total,
        ISNULL(SUM(CASE WHEN t.type = 'withdrawal' AND t.withdrawal_sub_type = 'car_oil' AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL) THEN t.amount ELSE 0 END), 0) AS oil_total,
        ISNULL(SUM(CASE WHEN t.type = 'withdrawal' AND (t.withdrawal_sub_type NOT IN ('car_gas', 'car_oil') OR t.withdrawal_sub_type IS NULL) AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL) THEN t.amount ELSE 0 END), 0) AS other_total,
        COUNT(CASE WHEN t.type = 'withdrawal' AND (t.status IN ('approved', 'disbursed') OR t.status IS NULL) THEN t.id ELSE NULL END) AS transaction_count
      FROM cars c
      LEFT JOIN representatives r ON c.driver_rep_id = r.id
      LEFT JOIN transactions t ON t.car_id = c.id
      GROUP BY c.id, c.plate_number, c.plate_letters, c.plate_numbers, c.driver_name, c.driver_rep_id, r.name, r.code, c.vehicle_type, c.model, c.image_path, c.odometer_km, c.last_odometer, c.last_oil_change_km, c.oil_change_interval_km, c.next_oil_change_km, c.last_oil_change_date, c.license_expiry_date, c.status, c.fuel_type, c.notes
      ORDER BY c.id DESC
    `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching cars:', error);
    res.status(500).json({ error: 'فشل جلب بيانات السيارات' });
  }
});

// GET /api/cars/fuel-prices - get official fuel prices
router.get('/fuel-prices', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.request().query(`SELECT key_name, val FROM settings WHERE key_name LIKE 'fuel_price_%'`);
    const prices = {
      diesel: 20.50,
      gasoline80: 20.75,
      gasoline92: 22.25,
      gasoline95: 24.00,
      cng: 13.00
    };
    result.recordset.forEach(row => {
      if (row.key_name === 'fuel_price_diesel') prices.diesel = parseFloat(row.val);
      if (row.key_name === 'fuel_price_gasoline80') prices.gasoline80 = parseFloat(row.val);
      if (row.key_name === 'fuel_price_gasoline92') prices.gasoline92 = parseFloat(row.val);
      if (row.key_name === 'fuel_price_gasoline95') prices.gasoline95 = parseFloat(row.val);
      if (row.key_name === 'fuel_price_cng') prices.cng = parseFloat(row.val);
    });
    res.json(prices);
  } catch (error) {
    console.error('Error fetching fuel prices:', error);
    res.status(500).json({ error: 'فشل جلب أسعار الوقود' });
  }
});

// POST /api/cars - add a new car
router.post('/', upload.single('image'), async (req, res) => {
  let plate_letters = fixUtf8String(req.body?.plate_letters).trim();
  let plate_numbers = fixUtf8String(req.body?.plate_numbers).trim();
  let plate_number = fixUtf8String(req.body?.plate_number).trim();
  let driver_name = fixUtf8String(req.body?.driver_name).trim();
  let driver_rep_id = req.body?.driver_rep_id ? parseInt(req.body.driver_rep_id, 10) : null;
  let vehicle_type = fixUtf8String(req.body?.vehicle_type).trim();
  let model = fixUtf8String(req.body?.model).trim();
  let odometer_km = req.body?.odometer_km !== undefined && req.body?.odometer_km !== '' ? parseInt(req.body.odometer_km, 10) : 0;
  let license_expiry_date = (req.body?.license_expiry_date && String(req.body.license_expiry_date).trim() !== '' && String(req.body.license_expiry_date).trim() !== 'null') ? String(req.body.license_expiry_date).trim() : null;
  let status = fixUtf8String(req.body?.status).trim() || 'نشطة';
  let fuel_type = fixUtf8String(req.body?.fuel_type).trim() || 'سولار';
  let notes = fixUtf8String(req.body?.notes).trim();
  let oil_change_interval_km = req.body?.oil_change_interval_km ? parseInt(req.body.oil_change_interval_km, 10) : 10000;
  if (isNaN(oil_change_interval_km) || oil_change_interval_km <= 0) oil_change_interval_km = 10000;

  if (!plate_number && (plate_letters || plate_numbers)) {
    plate_number = [plate_letters, plate_numbers].filter(Boolean).join(' ');
  }

  if (!plate_number) {
    return res.status(400).json({ error: 'رقم اللوحة مطلوب' });
  }

  const imagePath = req.file ? await processAndSaveImage(req.file) : null;
  try {
    const pool = getPool();
    // Check duplicate plate
    const dup = await pool.request()
      .input('plate', sql.NVarChar(255), plate_number)
      .query('SELECT id FROM cars WHERE plate_number = @plate');
    if (dup.recordset.length > 0) {
      return res.status(400).json({ error: 'رقم اللوحة مسجل مسبقاً' });
    }
    const odoVal = (isNaN(odometer_km) || odometer_km < 0) ? 0 : odometer_km;

    // Verify driver_rep_id exists in representatives table to avoid FK constraint violations
    let validRepId = null;
    if (driver_rep_id && !isNaN(driver_rep_id) && driver_rep_id > 0) {
      const repCheck = await pool.request()
        .input('repid', sql.Int, driver_rep_id)
        .query('SELECT id FROM representatives WHERE id = @repid');
      if (repCheck.recordset.length > 0) {
        validRepId = driver_rep_id;
      }
    }

    await pool.request()
      .input('plate', sql.NVarChar(255), plate_number)
      .input('letters', sql.NVarChar(50), plate_letters || null)
      .input('numbers', sql.NVarChar(50), plate_numbers || null)
      .input('driver', sql.NVarChar(255), driver_name || null)
      .input('driver_rep', sql.Int, validRepId)
      .input('vtype', sql.NVarChar(100), vehicle_type || 'نقل')
      .input('model', sql.NVarChar(100), model || 'سوزوكي')
      .input('img', sql.NVarChar(sql.MAX), imagePath)
      .input('odo', sql.Int, odoVal)
      .input('expiry', sql.Date, license_expiry_date)
      .input('status', sql.NVarChar(50), status)
      .input('ftype', sql.NVarChar(50), fuel_type)
      .input('notes', sql.NVarChar(sql.MAX), notes || null)
      .input('oil_interval', sql.Int, oil_change_interval_km)
      .input('next_oil', sql.Int, odoVal + oil_change_interval_km)
      .query(`
        INSERT INTO cars 
        (plate_number, plate_letters, plate_numbers, driver_name, driver_rep_id, vehicle_type, model, image_path, odometer_km, last_odometer, last_oil_change_km, next_oil_change_km, license_expiry_date, status, fuel_type, notes, oil_change_interval_km) 
        VALUES 
        (@plate, @letters, @numbers, @driver, @driver_rep, @vtype, @model, @img, @odo, @odo, NULL, NULL, @expiry, @status, @ftype, @notes, @oil_interval)
      `);
    res.status(201).json({ message: 'تم إضافة السيارة بنجاح' });
  } catch (error) {
    console.error('Error adding car:', error);
    res.status(500).json({ error: 'فشل إضافة السيارة' });
  }
});

// GET /api/cars/:id/transactions - get ledger for a specific car
router.get('/:id/transactions', async (req, res) => {
  const { id } = req.params;
  try {
    const pool = getPool();
    const result = await pool.request()
      .input('car_id', sql.Int, id)
      .query(`
        SELECT 
          t.id, t.type, t.payment_method, t.amount, t.date, t.notes, t.withdrawal_sub_type, t.status,
          u.username as creator_name,
          r.name as rep_name, r.code as rep_code,
          a.name as agency_name, a.code as agency_code,
          s.name as supervisor_name, s.code as supervisor_code,
          c.plate_number, c.plate_letters, c.plate_numbers, c.driver_name, c.vehicle_type, c.model
        FROM transactions t
        LEFT JOIN users u ON t.created_by = u.id
        LEFT JOIN representatives r ON t.rep_id = r.id
        LEFT JOIN agencies a ON (r.agency_id = a.id OR t.agency_id = a.id)
        LEFT JOIN supervisors s ON r.supervisor_id = s.id
        LEFT JOIN cars c ON t.car_id = c.id
        WHERE t.car_id = @car_id AND (t.type = 'withdrawal')
        ORDER BY t.date DESC
      `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching car transactions:', error);
    res.status(500).json({ error: 'فشل جلب مصاريف السيارة' });
  }
});

// GET /api/cars/:id/fuel-logs - get fuel refueling logs for a car
router.get('/:id/fuel-logs', async (req, res) => {
  const { id } = req.params;
  try {
    const pool = getPool();
    const result = await pool.request()
      .input('car_id', sql.Int, id)
      .query(`
        SELECT fl.*, r.name AS driver_name, r.code AS driver_code
        FROM car_fuel_logs fl
        LEFT JOIN representatives r ON fl.driver_rep_id = r.id
        WHERE fl.car_id = @car_id
        ORDER BY fl.date DESC
      `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching car fuel logs:', error);
    res.status(500).json({ error: 'فشل جلب سجل المحروقات' });
  }
});

// GET /api/cars/:id/maintenance-logs - get maintenance logs for a car
router.get('/:id/maintenance-logs', async (req, res) => {
  const { id } = req.params;
  try {
    const pool = getPool();
    const result = await pool.request()
      .input('car_id', sql.Int, id)
      .query(`
        SELECT ml.*, r.name AS driver_name, r.code AS driver_code
        FROM car_maintenance_logs ml
        LEFT JOIN representatives r ON ml.driver_rep_id = r.id
        WHERE ml.car_id = @car_id
        ORDER BY ml.date DESC
      `);
    res.json(result.recordset);
  } catch (error) {
    console.error('Error fetching car maintenance logs:', error);
    res.status(500).json({ error: 'فشل جلب سجل الصيانة والزيوت' });
  }
});

// PUT /api/cars/:id - update a car (multipart/form-data)
router.put('/:id', upload.single('image'), async (req, res) => {
  const { id } = req.params;
  let plate_letters = fixUtf8String(req.body?.plate_letters).trim();
  let plate_numbers = fixUtf8String(req.body?.plate_numbers).trim();
  let plate_number = fixUtf8String(req.body?.plate_number).trim();
  let driver_name = fixUtf8String(req.body?.driver_name).trim();
  let driver_rep_id = req.body?.driver_rep_id ? parseInt(req.body.driver_rep_id, 10) : null;
  let vehicle_type = fixUtf8String(req.body?.vehicle_type).trim();
  let model = fixUtf8String(req.body?.model).trim();
  let odometer_km = req.body?.odometer_km !== undefined && req.body?.odometer_km !== '' ? parseInt(req.body.odometer_km, 10) : 0;
  let license_expiry_date = (req.body?.license_expiry_date && String(req.body.license_expiry_date).trim() !== '' && String(req.body.license_expiry_date).trim() !== 'null') ? String(req.body.license_expiry_date).trim() : null;
  let status = fixUtf8String(req.body?.status).trim() || 'نشطة';
  let fuel_type = fixUtf8String(req.body?.fuel_type).trim() || 'سولار';
  let notes = fixUtf8String(req.body?.notes).trim();
  let oil_change_interval_km = req.body?.oil_change_interval_km ? parseInt(req.body.oil_change_interval_km, 10) : 10000;
  if (isNaN(oil_change_interval_km) || oil_change_interval_km <= 0) oil_change_interval_km = 10000;

  if (!plate_number && (plate_letters || plate_numbers)) {
    plate_number = [plate_letters, plate_numbers].filter(Boolean).join(' ');
  }

  if (!plate_number) {
    return res.status(400).json({ error: 'رقم اللوحة مطلوب' });
  }

  const imagePath = req.file ? await processAndSaveImage(req.file) : null;
  
  try {
    const pool = getPool();
    // Check duplicate plate for other cars
    const dup = await pool.request()
      .input('plate', sql.NVarChar(255), plate_number)
      .input('id', sql.Int, id)
      .query('SELECT id FROM cars WHERE plate_number = @plate AND id != @id');
    if (dup.recordset.length > 0) {
      return res.status(400).json({ error: 'رقم اللوحة مسجل لسيارة أخرى' });
    }

    const odoVal = (isNaN(odometer_km) || odometer_km < 0) ? 0 : odometer_km;

    // Verify driver_rep_id exists in representatives table to avoid FK constraint violations
    let validRepId = null;
    if (driver_rep_id && !isNaN(driver_rep_id) && driver_rep_id > 0) {
      const repCheck = await pool.request()
        .input('repid', sql.Int, driver_rep_id)
        .query('SELECT id FROM representatives WHERE id = @repid');
      if (repCheck.recordset.length > 0) {
        validRepId = driver_rep_id;
      }
    }

    if (imagePath) {
      await pool.request()
        .input('id', sql.Int, id)
        .input('plate', sql.NVarChar(255), plate_number)
        .input('letters', sql.NVarChar(50), plate_letters || null)
        .input('numbers', sql.NVarChar(50), plate_numbers || null)
        .input('driver', sql.NVarChar(255), driver_name || null)
        .input('driver_rep', sql.Int, validRepId)
        .input('vtype', sql.NVarChar(100), vehicle_type || 'نقل')
        .input('model', sql.NVarChar(100), model || 'سوزوكي')
        .input('img', sql.NVarChar(sql.MAX), imagePath)
        .input('odo', sql.Int, odoVal)
        .input('expiry', sql.Date, license_expiry_date)
        .input('status', sql.NVarChar(50), status)
        .input('ftype', sql.NVarChar(50), fuel_type)
        .input('notes', sql.NVarChar(sql.MAX), notes || null)
        .input('oil_interval', sql.Int, oil_change_interval_km)
        .query(`
          UPDATE cars 
          SET plate_number = @plate, plate_letters = @letters, plate_numbers = @numbers, 
              driver_name = @driver, driver_rep_id = @driver_rep, vehicle_type = @vtype, 
              model = @model, image_path = @img, odometer_km = @odo, 
              last_odometer = CASE WHEN @odo > 0 THEN @odo ELSE ISNULL(last_odometer, 0) END,
              license_expiry_date = @expiry, status = @status, fuel_type = @ftype, notes = @notes,
              oil_change_interval_km = @oil_interval,
              next_oil_change_km = CASE WHEN last_oil_change_km IS NOT NULL THEN last_oil_change_km + @oil_interval ELSE NULL END
          WHERE id = @id
        `);
    } else {
      await pool.request()
        .input('id', sql.Int, id)
        .input('plate', sql.NVarChar(255), plate_number)
        .input('letters', sql.NVarChar(50), plate_letters || null)
        .input('numbers', sql.NVarChar(50), plate_numbers || null)
        .input('driver', sql.NVarChar(255), driver_name || null)
        .input('driver_rep', sql.Int, validRepId)
        .input('vtype', sql.NVarChar(100), vehicle_type || 'نقل')
        .input('model', sql.NVarChar(100), model || 'سوزوكي')
        .input('odo', sql.Int, odoVal)
        .input('expiry', sql.Date, license_expiry_date)
        .input('status', sql.NVarChar(50), status)
        .input('ftype', sql.NVarChar(50), fuel_type)
        .input('notes', sql.NVarChar(sql.MAX), notes || null)
        .input('oil_interval', sql.Int, oil_change_interval_km)
        .query(`
          UPDATE cars 
          SET plate_number = @plate, plate_letters = @letters, plate_numbers = @numbers, 
              driver_name = @driver, driver_rep_id = @driver_rep, vehicle_type = @vtype, 
              model = @model, odometer_km = @odo, 
              last_odometer = CASE WHEN @odo > 0 THEN @odo ELSE ISNULL(last_odometer, 0) END,
              license_expiry_date = @expiry, status = @status, fuel_type = @ftype, notes = @notes,
              oil_change_interval_km = @oil_interval,
              next_oil_change_km = CASE WHEN last_oil_change_km IS NOT NULL THEN last_oil_change_km + @oil_interval ELSE NULL END
          WHERE id = @id
        `);
    }
    res.json({ message: 'تم تحديث بيانات السيارة بنجاح' });
  } catch (error) {
    console.error('Error updating car:', error);
    res.status(500).json({ error: 'فشل تحديث بيانات السيارة' });
  }
});

// GET /api/driver/my-car/:repId - Driver Portal endpoint to fetch assigned car
router.get('/driver/my-car/:repId', async (req, res) => {
  const repIdNum = parseInt(req.params.repId, 10);
  if (isNaN(repIdNum)) {
    return res.status(400).json({ error: 'معرف السائق غير صالح' });
  }
  try {
    const pool = getPool();
    const result = await pool.request()
      .input('repId', sql.Int, repIdNum)
      .query(`
        SELECT TOP 1
          c.id, c.plate_number, c.plate_letters, c.plate_numbers, c.driver_name, c.driver_rep_id,
          c.vehicle_type, c.model, c.image_path, ISNULL(c.odometer_km, 0) AS odometer_km,
          ISNULL(c.last_odometer, ISNULL(c.odometer_km, 0)) AS last_odometer,
          ISNULL(c.oil_change_interval_km, 10000) AS oil_change_interval_km,
          c.last_oil_change_km,
          c.next_oil_change_km,
          CONVERT(VARCHAR(10), c.license_expiry_date, 120) AS license_expiry_date,
          ISNULL(c.status, N'نشطة') AS status, ISNULL(c.fuel_type, N'سولار') AS fuel_type, c.notes
        FROM cars c
        WHERE c.driver_rep_id = @repId
           OR (c.driver_rep_id IS NULL AND LTRIM(RTRIM(c.driver_name)) = (SELECT LTRIM(RTRIM(name)) FROM representatives WHERE id = @repId))
        ORDER BY CASE WHEN c.driver_rep_id = @repId THEN 0 ELSE 1 END, c.id DESC
      `);
      
    if (result.recordset.length === 0) {
      return res.status(404).json({ error: 'لم يتم العثور على سيارة مسندة إليك حالياً' });
    }
    
    const car = result.recordset[0];
    
    // Also fetch last oil change and recent fuel logs
    const fuelLogs = await pool.request()
      .input('car_id', sql.Int, car.id)
      .query(`SELECT TOP 5 * FROM car_fuel_logs WHERE car_id = @car_id ORDER BY date DESC`);
      
    const maintLogs = await pool.request()
      .input('car_id', sql.Int, car.id)
      .query(`SELECT TOP 5 * FROM car_maintenance_logs WHERE car_id = @car_id ORDER BY date DESC`);
      
    res.json({
      car,
      recentFuelLogs: fuelLogs.recordset,
      recentMaintenanceLogs: maintLogs.recordset
    });
  } catch (error) {
    console.error('Error fetching driver car:', error);
    res.status(500).json({ error: 'فشل جلب بيانات سيارة السائق' });
  }
});

// POST /api/driver/refuel - Driver Portal refuel entry (with photo upload)
router.post('/driver/refuel', upload.single('image'), async (req, res) => {
  const { car_id, driver_rep_id, odometer_reading, fuel_type, price_per_liter, liters, total_cost, station_name, notes } = req.body;
  if (!car_id || !odometer_reading || !liters) {
    return res.status(400).json({ error: 'بيانات التفويل (العداد واللترات) مطلوبة' });
  }
  if (!req.file && !req.body.image_base64) {
    return res.status(400).json({ error: '⚠️ صورة عداد المحطة إلزامية بالكاميرا للتمكن من حفظ عملية التفويل' });
  }
  
  const carIdNum = parseSafeInt(car_id);
  const odo = parseSafeInt(odometer_reading);
  const ltr = parseSafeFloat(liters);
  const price = parseSafeFloat(price_per_liter) || 20.50;
  const cost = parseSafeFloat(total_cost) || ((ltr || 0) * price);

  if (!carIdNum || odo === null || !ltr) {
    return res.status(400).json({ error: 'يرجى كتابة قراءة العداد وعدد اللترات بشكل أرقام صحيحة' });
  }
  
  try {
    const pool = getPool();

    // Verify odometer reading is not less than last recorded odometer
    const carCheck = await pool.request()
      .input('car_id', sql.Int, carIdNum)
      .query(`SELECT ISNULL(last_odometer, ISNULL(odometer_km, 0)) AS lastOdo FROM cars WHERE id = @car_id`);

    const lastOdo = carCheck.recordset[0]?.lastOdo || 0;
    if (lastOdo > 0 && odo < lastOdo) {
      return res.status(400).json({ 
        error: `⚠️ قراءة العداد المدخلة (${odo.toLocaleString()} كم) أقل من أحدث قراءة مسجلة للسيارة (${lastOdo.toLocaleString()} كم). يرجى التأكد من قراءة العداد الصحيحة.` 
      });
    }

    const imagePath = await processAndSaveImage(req.file, req.body.image_base64);
    
    // Safely check if driver_rep_id exists in representatives table
    let validRepId = null;
    const repIdNum = driver_rep_id ? parseInt(driver_rep_id, 10) : null;
    if (repIdNum && !isNaN(repIdNum)) {
      const repCheck = await pool.request()
        .input('repid', sql.Int, repIdNum)
        .query('SELECT id FROM representatives WHERE id = @repid');
      if (repCheck.recordset.length > 0) {
        validRepId = repIdNum;
      }
    }

    // Insert into car_fuel_logs
    await pool.request()
      .input('car_id', sql.Int, carIdNum)
      .input('driver_rep', sql.Int, validRepId)
      .input('odo', sql.Int, odo)
      .input('ftype', sql.NVarChar(50), fuel_type || 'سولار')
      .input('price', sql.Decimal(18, 2), price)
      .input('liters', sql.Decimal(18, 2), ltr)
      .input('cost', sql.Decimal(18, 2), cost)
      .input('station', sql.NVarChar(255), station_name || null)
      .input('notes', sql.NVarChar(sql.MAX), notes || null)
      .input('imgPath', sql.NVarChar(sql.MAX), imagePath)
      .query(`
        INSERT INTO car_fuel_logs (car_id, driver_rep_id, odometer_reading, fuel_type, price_per_liter, liters, total_cost, station_name, notes, image_path)
        VALUES (@car_id, @driver_rep, @odo, @ftype, @price, @liters, @cost, @station, @notes, @imgPath)
      `);
      
    // Update car odometer_km and last_odometer
    await pool.request()
      .input('car_id', sql.Int, carIdNum)
      .input('odo', sql.Int, odo)
      .query(`
        UPDATE cars 
        SET last_odometer = CASE WHEN @odo > ISNULL(last_odometer, 0) THEN @odo ELSE last_odometer END,
            odometer_km = CASE WHEN @odo > ISNULL(odometer_km, 0) THEN @odo ELSE odometer_km END 
        WHERE id = @car_id
      `);
      
    res.status(201).json({ message: 'تم تسجيل تفويل الوقود وصورة العداد بنجاح' });
  } catch (error) {
    console.error('Error logging refuel:', error);
    res.status(500).json({ error: 'فشل تسجيل تفويل الوقود: ' + (error.message || '') });
  }
});

// POST /api/cars/oil-change - Record new oil change from Manager panel
router.post('/oil-change', async (req, res) => {
  const { car_id, odometer_reading, oil_change_interval_km, cost, center_name, notes } = req.body;
  const carIdNum = parseSafeInt(car_id);
  const odo = parseSafeInt(odometer_reading);

  if (!carIdNum || odo === null) {
    return res.status(400).json({ error: 'بيانات رقم العداد الحالي مطلوبة بشكل صحيح' });
  }

  const interval = oil_change_interval_km ? parseSafeInt(oil_change_interval_km) || 10000 : 10000;
  const nextKm = odo + interval;
  const totalCost = parseSafeFloat(cost) || 0;

  try {
    const pool = getPool();

    // Verify odometer reading is not less than last recorded odometer
    const carCheck = await pool.request()
      .input('car_id', sql.Int, carIdNum)
      .query(`SELECT ISNULL(last_odometer, ISNULL(odometer_km, 0)) AS lastOdo FROM cars WHERE id = @car_id`);

    const lastOdo = carCheck.recordset[0]?.lastOdo || 0;
    if (lastOdo > 0 && odo < lastOdo) {
      return res.status(400).json({ 
        error: `⚠️ قراءة العداد المدخلة (${odo.toLocaleString()} كم) أقل من أحدث قراءة مسجلة للسيارة (${lastOdo.toLocaleString()} كم). يرجى التأكد من قراءة العداد الصحيحة.` 
      });
    }

    await pool.request()
      .input('car_id', sql.Int, carIdNum)
      .input('mtype', sql.NVarChar(100), `تغيير زيت موتور وفلاتر (${interval.toLocaleString()} كم)`)
      .input('odo', sql.Int, odo)
      .input('nextKm', sql.Int, nextKm)
      .input('cost', sql.Decimal(18, 2), totalCost)
      .input('center', sql.NVarChar(255), center_name || null)
      .input('notes', sql.NVarChar(sql.MAX), notes || null)
      .query(`
        INSERT INTO car_maintenance_logs (car_id, maintenance_type, odometer_reading, next_service_km, cost, center_name, notes)
        VALUES (@car_id, @mtype, @odo, @nextKm, @cost, @center, @notes)
      `);

    await pool.request()
      .input('car_id', sql.Int, carIdNum)
      .input('odo', sql.Int, odo)
      .input('interval', sql.Int, interval)
      .input('nextKm', sql.Int, nextKm)
      .query(`
        UPDATE cars
        SET last_oil_change_km = @odo,
            oil_change_interval_km = @interval,
            next_oil_change_km = @nextKm,
            last_oil_change_date = GETDATE(),
            last_odometer = CASE WHEN @odo > ISNULL(last_odometer, 0) THEN @odo ELSE last_odometer END,
            odometer_km = CASE WHEN @odo > ISNULL(odometer_km, 0) THEN @odo ELSE odometer_km END
        WHERE id = @car_id
      `);

    res.status(201).json({ message: 'تم تسجيل غيار الزيت وتحديث الموعد القادم بنجاح' });
  } catch (error) {
    console.error('Error recording oil change:', error);
    res.status(500).json({ error: 'فشل تسجيل غيار الزيت' });
  }
});

// POST /api/driver/oil-change - Driver Portal oil entry (Enforcing management oil interval)
router.post('/driver/oil-change', async (req, res) => {
  const { car_id, driver_rep_id, odometer_reading, next_service_km, cost, center_name, notes } = req.body;
  const carIdNum = parseSafeInt(car_id);
  const odo = parseSafeInt(odometer_reading);
  const totalCost = parseSafeFloat(cost) || 0;

  if (!carIdNum || odo === null) {
    return res.status(400).json({ error: 'بيانات العداد ورقم السيارة مطلوبة بشكل صحيح' });
  }
  
  try {
    const pool = getPool();

    // Verify odometer reading is not less than last recorded odometer
    const carCheck = await pool.request()
      .input('car_id', sql.Int, carIdNum)
      .query(`SELECT ISNULL(last_odometer, ISNULL(odometer_km, 0)) AS lastOdo FROM cars WHERE id = @car_id`);

    const lastOdo = carCheck.recordset[0]?.lastOdo || 0;
    if (lastOdo > 0 && odo < lastOdo) {
      return res.status(400).json({ 
        error: `⚠️ قراءة العداد المدخلة (${odo.toLocaleString()} كم) أقل من أحدث قراءة مسجلة للسيارة (${lastOdo.toLocaleString()} كم). يرجى التأكد من قراءة العداد الصحيحة.` 
      });
    }
    
    // Fetch management designated oil interval for this car
    const carRes = await pool.request()
      .input('car_id', sql.Int, carIdNum)
      .query(`SELECT ISNULL(oil_change_interval_km, 10000) AS interval FROM cars WHERE id = @car_id`);

    const interval = carRes.recordset[0]?.interval || 10000;
    const parsedNextKm = next_service_km ? parseSafeInt(next_service_km) : null;
    const nextKm = (parsedNextKm !== null && parsedNextKm > odo) ? parsedNextKm : (odo + interval);
    const mtype = `تغيير زيت موتور وفلاتر (${interval.toLocaleString()} كم)`;

    // Safely check if driver_rep_id exists in representatives table
    let validRepId = null;
    const repIdNum = driver_rep_id ? parseInt(driver_rep_id, 10) : null;
    if (repIdNum && !isNaN(repIdNum)) {
      const repCheck = await pool.request()
        .input('repid', sql.Int, repIdNum)
        .query('SELECT id FROM representatives WHERE id = @repid');
      if (repCheck.recordset.length > 0) {
        validRepId = repIdNum;
      }
    }

    // Insert into car_maintenance_logs
    await pool.request()
      .input('car_id', sql.Int, carIdNum)
      .input('driver_rep', sql.Int, validRepId)
      .input('mtype', sql.NVarChar(100), mtype)
      .input('odo', sql.Int, odo)
      .input('nextKm', sql.Int, nextKm)
      .input('cost', sql.Decimal(18, 2), totalCost)
      .input('center', sql.NVarChar(255), center_name || null)
      .input('notes', sql.NVarChar(sql.MAX), notes || null)
      .query(`
        INSERT INTO car_maintenance_logs (car_id, driver_rep_id, maintenance_type, odometer_reading, next_service_km, cost, center_name, notes)
        VALUES (@car_id, @driver_rep, @mtype, @odo, @nextKm, @cost, @center, @notes)
      `);
      
    // Update car odometer_km and oil change status
    await pool.request()
      .input('car_id', sql.Int, carIdNum)
      .input('odo', sql.Int, odo)
      .input('interval', sql.Int, interval)
      .input('nextKm', sql.Int, nextKm)
      .query(`
        UPDATE cars 
        SET last_oil_change_km = @odo,
            oil_change_interval_km = @interval,
            next_oil_change_km = @nextKm,
            last_oil_change_date = GETDATE(),
            last_odometer = CASE WHEN @odo > ISNULL(last_odometer, 0) THEN @odo ELSE last_odometer END,
            odometer_km = CASE WHEN @odo > ISNULL(odometer_km, 0) THEN @odo ELSE odometer_km END 
        WHERE id = @car_id
      `);
      
    res.status(201).json({ message: 'تم تسجيل غيار الزيت والصيانة وتحديث العداد بنجاح' });
  } catch (error) {
    console.error('Error logging oil change:', error);
    res.status(500).json({ error: 'فشل تسجيل غيار الزيت' });
  }
});

// DELETE /api/cars/:id - delete a car
router.delete('/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const pool = getPool();
    await pool.request()
      .input('id', sql.Int, id)
      .query(`DELETE FROM cars WHERE id = @id`);
    res.json({ message: 'تم حذف السيارة بنجاح' });
  } catch (error) {
    console.error('Error deleting car:', error);
    res.status(500).json({ error: 'فشل حذف السيارة' });
  }
});

function getSharpInstance() {
  try {
    return sharp || require('sharp');
  } catch (e) {
    return null;
  }
}

// POST /api/cars/compress-existing-images - Retroactive compression of existing images in uploads/cars to WebP
router.post('/compress-existing-images', async (req, res) => {
  try {
    const sharpInstance = getSharpInstance();
    if (!sharpInstance) {
      return res.status(400).json({ 
        error: 'مكتبة sharp تتطلب تحديث الإصدار بالسيرفر إلى sharp v0.32.6 المتوافق مع Node 18. تم تحديث package.json، يرجى رفع الملفات للسيرفر وتحديث npm install.' 
      });
    }

    const files = fs.readdirSync(uploadsDir);
    let convertedCount = 0;
    let bytesSaved = 0;

    for (const filename of files) {
      if (filename.endsWith('.webp')) continue; // already webp
      const ext = path.extname(filename).toLowerCase();
      if (!['.jpg', '.jpeg', '.png', '.bmp'].includes(ext)) continue;

      const oldPath = path.join(uploadsDir, filename);
      const stats = fs.statSync(oldPath);
      const originalSize = stats.size;

      const newFilename = filename.substring(0, filename.lastIndexOf('.')) + '_' + Date.now() + '.webp';
      const newPath = path.join(uploadsDir, newFilename);

      await sharpInstance(oldPath)
        .resize({ width: 1000, height: 1000, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 70 })
        .toFile(newPath);

      const newStats = fs.statSync(newPath);
      bytesSaved += (originalSize - newStats.size);

      // Remove old file
      try { fs.unlinkSync(oldPath); } catch (e) {}

      // Update paths in DB
      const oldRelPath = `uploads/cars/${filename}`;
      const newRelPath = `uploads/cars/${newFilename}`;
      const pool = getPool();

      await pool.request()
        .input('oldRel', sql.NVarChar(sql.MAX), oldRelPath)
        .input('newRel', sql.NVarChar(sql.MAX), newRelPath)
        .query(`UPDATE car_fuel_logs SET image_path = @newRel WHERE image_path = @oldRel OR image_path = REPLACE(@oldRel, '/', '\\')`);

      await pool.request()
        .input('oldRel', sql.NVarChar(sql.MAX), oldRelPath)
        .input('newRel', sql.NVarChar(sql.MAX), newRelPath)
        .query(`UPDATE cars SET image_path = @newRel WHERE image_path = @oldRel OR image_path = REPLACE(@oldRel, '/', '\\')`);

      convertedCount++;
    }

    res.json({
      message: `تم ضغط وتصغير ${convertedCount} صورة قديمة إلى صيغة WebP بنجاح`,
      convertedCount,
      mbSaved: (bytesSaved / (1024 * 1024)).toFixed(2)
    });
  } catch (error) {
    console.error('Error compressing existing images:', error);
    res.status(500).json({ error: 'فشل ضغط الصور القديمة: ' + (error.message || '') });
  }
});

// PUT /api/cars/fuel-logs/:logId - Edit a fuel log record (Admin / Manager)
router.put('/fuel-logs/:logId', upload.single('image'), async (req, res) => {
  const { logId } = req.params;
  const { odometer_reading, fuel_type, price_per_liter, liters, total_cost, station_name, notes, date } = req.body;
  const idNum = parseInt(logId, 10);
  if (isNaN(idNum)) return res.status(400).json({ error: 'معرف السجل غير صحيح' });

  try {
    const pool = getPool();
    let imagePath = null;
    if (req.file) {
      imagePath = await processAndSaveImage(req.file);
    }

    const odo = parseInt(odometer_reading, 10);
    const ltr = parseFloat(liters);
    const price = parseFloat(price_per_liter);
    const cost = parseFloat(total_cost);

    let query = `
      UPDATE car_fuel_logs
      SET odometer_reading = ISNULL(@odo, odometer_reading),
          fuel_type = ISNULL(@ftype, fuel_type),
          price_per_liter = ISNULL(@price, price_per_liter),
          liters = ISNULL(@liters, liters),
          total_cost = ISNULL(@cost, total_cost)
    `;
    if (station_name !== undefined) query += `, station_name = @station`;
    if (notes !== undefined) query += `, notes = @notes`;
    if (imagePath) query += `, image_path = @imgPath`;
    if (date) {
      const d = new Date(date);
      if (isNaN(d.getTime())) return res.status(400).json({ error: 'صيغة التاريخ غير صحيحة' });
      query += `, date = @date`;
    }
    query += ` WHERE id = @id; SELECT car_id FROM car_fuel_logs WHERE id = @id;`;

    const reqQuery = pool.request()
      .input('id', sql.Int, idNum)
      .input('odo', sql.Int, isNaN(odo) ? null : odo)
      .input('ftype', sql.NVarChar(50), fuel_type || null)
      .input('price', sql.Decimal(18, 2), isNaN(price) ? null : price)
      .input('liters', sql.Decimal(18, 2), isNaN(ltr) ? null : ltr)
      .input('cost', sql.Decimal(18, 2), isNaN(cost) ? null : cost);

    if (station_name !== undefined) reqQuery.input('station', sql.NVarChar(255), station_name || null);
    if (notes !== undefined) reqQuery.input('notes', sql.NVarChar(sql.MAX), notes || null);
    if (imagePath) reqQuery.input('imgPath', sql.NVarChar(sql.MAX), imagePath);
    if (date) reqQuery.input('date', sql.DateTime, new Date(date));

    const result = await reqQuery.query(query);
    const carId = result.recordset[0]?.car_id;

    if (carId && !isNaN(odo)) {
      await pool.request()
        .input('car_id', sql.Int, carId)
        .query(`
          UPDATE cars
          SET last_odometer = ISNULL((SELECT MAX(v) FROM (SELECT MAX(odometer_reading) AS v FROM car_fuel_logs WHERE car_id = @car_id UNION ALL SELECT MAX(odometer_reading) AS v FROM car_maintenance_logs WHERE car_id = @car_id) t), ISNULL(last_odometer, 0)),
              odometer_km = ISNULL((SELECT MAX(v) FROM (SELECT MAX(odometer_reading) AS v FROM car_fuel_logs WHERE car_id = @car_id UNION ALL SELECT MAX(odometer_reading) AS v FROM car_maintenance_logs WHERE car_id = @car_id) t), ISNULL(odometer_km, 0))
          WHERE id = @car_id
        `);
    }

    res.json({ message: 'تم تعديل سجل التفويل بنجاح' });
  } catch (error) {
    console.error('Error updating fuel log:', error);
    res.status(500).json({ error: 'فشل تعديل سجل التفويل' });
  }
});

// DELETE /api/cars/fuel-logs/:logId - Delete a fuel log record (Admin / Manager)
router.delete('/fuel-logs/:logId', async (req, res) => {
  const { logId } = req.params;
  const idNum = parseInt(logId, 10);
  if (isNaN(idNum)) return res.status(400).json({ error: 'معرف السجل غير صحيح' });

  try {
    const pool = getPool();
    const fetchRes = await pool.request()
      .input('id', sql.Int, idNum)
      .query('SELECT car_id, image_path FROM car_fuel_logs WHERE id = @id');

    if (fetchRes.recordset.length === 0) {
      return res.status(404).json({ error: 'سجل التفويل غير موجود' });
    }

    const { car_id, image_path } = fetchRes.recordset[0];

    await pool.request()
      .input('id', sql.Int, idNum)
      .query('DELETE FROM car_fuel_logs WHERE id = @id');

    if (image_path) {
      try {
        const fullImgPath = path.join(__dirname, '..', image_path);
        if (fs.existsSync(fullImgPath)) fs.unlinkSync(fullImgPath);
      } catch (e) {}
    }

    if (car_id) {
      await pool.request()
        .input('car_id', sql.Int, car_id)
        .query(`
          UPDATE cars
          SET last_odometer = ISNULL((SELECT MAX(v) FROM (SELECT MAX(odometer_reading) AS v FROM car_fuel_logs WHERE car_id = @car_id UNION ALL SELECT MAX(odometer_reading) AS v FROM car_maintenance_logs WHERE car_id = @car_id) t), 0),
              odometer_km = ISNULL((SELECT MAX(v) FROM (SELECT MAX(odometer_reading) AS v FROM car_fuel_logs WHERE car_id = @car_id UNION ALL SELECT MAX(odometer_reading) AS v FROM car_maintenance_logs WHERE car_id = @car_id) t), 0)
          WHERE id = @car_id
        `);
    }

    res.json({ message: 'تم حذف سجل التفويل بنجاح' });
  } catch (error) {
    console.error('Error deleting fuel log:', error);
    res.status(500).json({ error: 'فشل حذف سجل التفويل' });
  }
});

// PUT /api/cars/maintenance-logs/:logId - Edit a maintenance/oil log record (Admin / Manager)
router.put('/maintenance-logs/:logId', async (req, res) => {
  const { logId } = req.params;
  const { maintenance_type, odometer_reading, next_service_km, cost, center_name, notes, date } = req.body;
  const idNum = parseInt(logId, 10);
  if (isNaN(idNum)) return res.status(400).json({ error: 'معرف السجل غير صحيح' });

  try {
    const pool = getPool();
    const odo = parseInt(odometer_reading, 10);
    const nextKm = parseInt(next_service_km, 10);
    const totalCost = parseFloat(cost);

    let query = `
      UPDATE car_maintenance_logs
      SET maintenance_type = ISNULL(@mtype, maintenance_type),
          odometer_reading = ISNULL(@odo, odometer_reading),
          next_service_km = ISNULL(@nextKm, next_service_km),
          cost = ISNULL(@cost, cost)
    `;
    if (center_name !== undefined) query += `, center_name = @center`;
    if (notes !== undefined) query += `, notes = @notes`;
    if (date) {
      const d = new Date(date);
      if (isNaN(d.getTime())) return res.status(400).json({ error: 'صيغة التاريخ غير صحيحة' });
      query += `, date = @date`;
    }
    query += ` WHERE id = @id; SELECT car_id FROM car_maintenance_logs WHERE id = @id;`;

    const reqQuery = pool.request()
      .input('id', sql.Int, idNum)
      .input('mtype', sql.NVarChar(100), maintenance_type || null)
      .input('odo', sql.Int, isNaN(odo) ? null : odo)
      .input('nextKm', sql.Int, isNaN(nextKm) ? null : nextKm)
      .input('cost', sql.Decimal(18, 2), isNaN(totalCost) ? null : totalCost);

    if (center_name !== undefined) reqQuery.input('center', sql.NVarChar(255), center_name || null);
    if (notes !== undefined) reqQuery.input('notes', sql.NVarChar(sql.MAX), notes || null);
    if (date) reqQuery.input('date', sql.DateTime, new Date(date));

    const result = await reqQuery.query(query);
    const carId = result.recordset[0]?.car_id;

    if (carId && (!isNaN(odo) || !isNaN(nextKm))) {
      await pool.request()
        .input('car_id', sql.Int, carId)
        .query(`
          UPDATE cars
          SET last_oil_change_km = (SELECT MAX(odometer_reading) FROM car_maintenance_logs WHERE car_id = @car_id AND maintenance_type LIKE N'%زيت%'),
              next_oil_change_km = (SELECT MAX(next_service_km) FROM car_maintenance_logs WHERE car_id = @car_id AND maintenance_type LIKE N'%زيت%')
          WHERE id = @car_id
        `);
    }

    res.json({ message: 'تم تعديل سجل الصيانة بنجاح' });
  } catch (error) {
    console.error('Error updating maintenance log:', error);
    res.status(500).json({ error: 'فشل تعديل سجل الصيانة' });
  }
});

// DELETE /api/cars/maintenance-logs/:logId - Delete a maintenance/oil log record (Admin / Manager)
router.delete('/maintenance-logs/:logId', async (req, res) => {
  const { logId } = req.params;
  const idNum = parseInt(logId, 10);
  if (isNaN(idNum)) return res.status(400).json({ error: 'معرف السجل غير صحيح' });

  try {
    const pool = getPool();
    const fetchRes = await pool.request()
      .input('id', sql.Int, idNum)
      .query('SELECT car_id FROM car_maintenance_logs WHERE id = @id');

    if (fetchRes.recordset.length === 0) {
      return res.status(404).json({ error: 'سجل الصيانة غير موجود' });
    }

    const { car_id } = fetchRes.recordset[0];

    await pool.request()
      .input('id', sql.Int, idNum)
      .query('DELETE FROM car_maintenance_logs WHERE id = @id');

    if (car_id) {
      await pool.request()
        .input('car_id', sql.Int, car_id)
        .query(`
          UPDATE cars
          SET last_oil_change_km = (SELECT MAX(odometer_reading) FROM car_maintenance_logs WHERE car_id = @car_id AND maintenance_type LIKE N'%زيت%'),
              next_oil_change_km = (SELECT MAX(next_service_km) FROM car_maintenance_logs WHERE car_id = @car_id AND maintenance_type LIKE N'%زيت%')
          WHERE id = @car_id
        `);
    }

    res.json({ message: 'تم حذف سجل الصيانة بنجاح' });
  } catch (error) {
    console.error('Error deleting maintenance log:', error);
    res.status(500).json({ error: 'فشل حذف سجل الصيانة' });
  }
});

module.exports = router;
