const sql = require('mssql');
const bcrypt = require('bcryptjs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const baseConfig = {
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  server: process.env.DB_SERVER,
  options: {
    encrypt: false,
    trustServerCertificate: true
  }
};

let pool;

async function connectDB() {
  const dbName = process.env.DB_NAME || 'cash_safe_db';
  const masterConfig = { ...baseConfig, database: 'master' };
  const maxRetries = 15;
  const retryInterval = 5000; // 5 seconds
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      console.log(`Connecting to SQL Server at ${baseConfig.server} (master database) to verify existence of "${dbName}" (Attempt ${attempt}/${maxRetries})...`);
      const masterPool = await sql.connect(masterConfig);
      
      // Check if database exists
      const checkDbResult = await masterPool.request()
        .input('dbName', sql.VarChar, dbName)
        .query(`SELECT database_id FROM sys.databases WHERE name = @dbName`);
        
      if (checkDbResult.recordset.length === 0) {
        console.log(`Database "${dbName}" does not exist. Creating database...`);
        await masterPool.request().query(`CREATE DATABASE [${dbName}]`);
        console.log(`Database "${dbName}" created successfully!`);
      } else {
        console.log(`Database "${dbName}" already exists.`);
      }
      
      await masterPool.close();
      
      // 2. Connect to the target database
      const dbConfig = { ...baseConfig, database: dbName };
      pool = await sql.connect(dbConfig);
      console.log(`Connected to MS SQL Server database "${dbName}" successfully.`);
      
      // 3. Create tables if they do not exist
      await createTables();
      
      // 4. Seed representatives if empty
      await seedData();
      
      return pool;
    } catch (error) {
      console.error(`Database connection / initialization failed (Attempt ${attempt}/${maxRetries}):`, error.message);
      if (attempt === maxRetries) {
        throw error;
      }
      console.log(`Retrying in ${retryInterval / 1000} seconds...`);
      await new Promise(resolve => setTimeout(resolve, retryInterval));
    }
  }
}

async function createTables() {
  try {
    console.log('Initializing database tables...');
    
    // 1. Create agencies table if not exists
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'agencies')
      BEGIN
        CREATE TABLE agencies (
          id INT IDENTITY(1,1) PRIMARY KEY,
          code NVARCHAR(50) UNIQUE NOT NULL,
          name NVARCHAR(255) NOT NULL,
          created_at DATETIME DEFAULT GETDATE()
        );
      END
    `);

    // 1.5. Create banks table if not exists
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'banks')
      BEGIN
        CREATE TABLE banks (
          id INT IDENTITY(1,1) PRIMARY KEY,
          code NVARCHAR(50) UNIQUE NOT NULL,
          name NVARCHAR(255) NOT NULL,
          account_number VARCHAR(100) NOT NULL,
          account_name NVARCHAR(255),
          branch NVARCHAR(255),
          initial_balance DECIMAL(18,2) DEFAULT 0,
          created_at DATETIME DEFAULT GETDATE()
        );
      END
    `);

    // Create index on banks code if table was created
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'idx_banks_code' AND object_id = OBJECT_ID('banks'))
      BEGIN
        CREATE INDEX idx_banks_code ON banks(code);
      END

      -- Add commission_percent column if missing in banks table
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('banks') AND name = 'commission_percent')
      BEGIN
        ALTER TABLE banks ADD commission_percent DECIMAL(5,2) DEFAULT 0;
      END

      -- Ensure Vodafone Cash bank has default 1% commission percentage
      EXEC('UPDATE banks SET commission_percent = 1.00 WHERE (name LIKE N''%فودافون%'' OR name LIKE N''%vodafone%'' OR name LIKE N''%Vodafone%'') AND (commission_percent IS NULL OR commission_percent = 0)');
    `);

    // 1.8. Create supervisors table if not exists
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'supervisors')
      BEGIN
        CREATE TABLE supervisors (
          id INT IDENTITY(1,1) PRIMARY KEY,
          code NVARCHAR(50) UNIQUE NOT NULL,
          name NVARCHAR(255) NOT NULL,
          created_at DATETIME DEFAULT GETDATE()
        );
      END
    `);

    // Create index on supervisors code if table was created
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'idx_supervisors_code' AND object_id = OBJECT_ID('supervisors'))
      BEGIN
        CREATE INDEX idx_supervisors_code ON supervisors(code);
      END
    `);

    // 2. Create representatives table
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'representatives')
      BEGIN
        CREATE TABLE representatives (
          id INT IDENTITY(1,1) PRIMARY KEY,
          code NVARCHAR(50) UNIQUE NOT NULL,
          name NVARCHAR(255) NOT NULL,
          phone VARCHAR(50),
          type VARCHAR(20) DEFAULT 'retail',
          classification VARCHAR(50) DEFAULT 'retail_rep',
          password VARCHAR(255) NULL,
          agency_id INT,
          supervisor_id INT,
          created_at DATETIME DEFAULT GETDATE(),
          FOREIGN KEY (agency_id) REFERENCES agencies(id) ON DELETE SET NULL,
          FOREIGN KEY (supervisor_id) REFERENCES supervisors(id) ON DELETE SET NULL
        );
      END
      ELSE
      BEGIN
        -- Add type column if missing
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'type')
        BEGIN
          ALTER TABLE representatives ADD type VARCHAR(20) DEFAULT 'retail';
          EXEC('UPDATE representatives SET type = ''retail'' WHERE type IS NULL');
        END

        -- Add classification column if missing
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'classification')
        BEGIN
          ALTER TABLE representatives ADD classification VARCHAR(50) DEFAULT 'retail_rep';
          EXEC('UPDATE representatives SET classification = CASE WHEN type = ''wholesale'' THEN ''wholesale_rep'' ELSE ''retail_rep'' END WHERE classification IS NULL');
        END

        -- Add password column if missing
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'password')
        BEGIN
          ALTER TABLE representatives ADD password VARCHAR(255) NULL;
        END

        -- Add agency_id column if missing
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'agency_id')
        BEGIN
          ALTER TABLE representatives ADD agency_id INT;
          ALTER TABLE representatives ADD CONSTRAINT FK_reps_agencies FOREIGN KEY (agency_id) REFERENCES agencies(id) ON DELETE SET NULL;
        END

        -- Add supervisor_id column if missing
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'supervisor_id')
        BEGIN
          ALTER TABLE representatives ADD supervisor_id INT;
          ALTER TABLE representatives ADD CONSTRAINT FK_reps_supervisors FOREIGN KEY (supervisor_id) REFERENCES supervisors(id) ON DELETE SET NULL;
        END

        -- Add zk_user_id column if missing
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'zk_user_id')
        BEGIN
          ALTER TABLE representatives ADD zk_user_id VARCHAR(50) NULL;
        END

        -- Add assigned_work_zone_id column if missing (FK added after work_zones table exists)
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'assigned_work_zone_id')
        BEGIN
          ALTER TABLE representatives ADD assigned_work_zone_id INT NULL;
        END

        -- Add allow_multi_location column if missing
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'allow_multi_location')
        BEGIN
          ALTER TABLE representatives ADD allow_multi_location BIT DEFAULT 0;
        END
      END

      -- Ensure attendance schedule columns exist on representatives (for both new and existing tables)
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'attendance_mode')
      BEGIN
        ALTER TABLE representatives ADD attendance_mode VARCHAR(30) DEFAULT 'checkin_only';
        EXEC('UPDATE representatives SET attendance_mode = ''checkin_only'' WHERE attendance_mode IS NULL');
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'work_start_time')
      BEGIN
        ALTER TABLE representatives ADD work_start_time VARCHAR(10) DEFAULT '08:00';
        EXEC('UPDATE representatives SET work_start_time = ''08:00'' WHERE work_start_time IS NULL');
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'work_end_time')
      BEGIN
        ALTER TABLE representatives ADD work_end_time VARCHAR(10) DEFAULT '17:00';
        EXEC('UPDATE representatives SET work_end_time = ''17:00'' WHERE work_end_time IS NULL');
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'grace_minutes')
      BEGIN
        ALTER TABLE representatives ADD grace_minutes INT DEFAULT 0;
        EXEC('UPDATE representatives SET grace_minutes = 0 WHERE grace_minutes IS NULL');
      END
    `);
    
    // Create index on code if table was created
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'idx_reps_code' AND object_id = OBJECT_ID('representatives'))
      BEGIN
        CREATE INDEX idx_reps_code ON representatives(code);
      END
    `);
    
    // 2.85. Create companies table
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'companies')
      BEGIN
        CREATE TABLE companies (
          id INT IDENTITY(1,1) PRIMARY KEY,
          code NVARCHAR(50) UNIQUE NOT NULL,
          name NVARCHAR(255) NOT NULL,
          bank_account_number VARCHAR(100) NULL,
          bank_name NVARCHAR(255) NULL,
          created_at DATETIME DEFAULT GETDATE()
        );
      END
    `);
    
    // Create index on companies code if table was created
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'idx_companies_code' AND object_id = OBJECT_ID('companies'))
      BEGIN
        CREATE INDEX idx_companies_code ON companies(code);
      END
    `);

    // 2.9. Create users table
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'users')
      BEGIN
        CREATE TABLE users (
          id INT IDENTITY(1,1) PRIMARY KEY,
          username VARCHAR(50) UNIQUE NOT NULL,
          password VARCHAR(255) NOT NULL,
          role VARCHAR(20) NOT NULL CHECK(role IN ('accountant', 'manager')),
          assigned_agency_id INT NULL,
          created_at DATETIME DEFAULT GETDATE(),
          FOREIGN KEY (assigned_agency_id) REFERENCES agencies(id) ON DELETE SET NULL
        );
      END
    `);

    // 3. Create transactions table with denomination columns and status/user links
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'transactions')
      BEGIN
         CREATE TABLE transactions (
          id INT IDENTITY(1,1) PRIMARY KEY,
          rep_id INT,
          bank_id INT,
          agency_id INT,
          company_id INT,
          to_bank_id INT,
          type VARCHAR(20) NOT NULL CHECK(type IN ('deposit', 'withdrawal', 'exchange', 'company_transfer', 'bank_transfer')),
          payment_method VARCHAR(20) DEFAULT 'cash',
          withdrawal_sub_type NVARCHAR(50),
          amount DECIMAL(18, 2) NOT NULL,
          date DATETIME NOT NULL,
          notes NVARCHAR(MAX),
          receipt_image NVARCHAR(MAX),
          denom_200 INT DEFAULT 0,
          denom_100 INT DEFAULT 0,
          denom_50 INT DEFAULT 0,
          denom_20 INT DEFAULT 0,
          denom_10 INT DEFAULT 0,
          denom_5 INT DEFAULT 0,
          denom_1 INT DEFAULT 0,
          commission_rate DECIMAL(5,2) DEFAULT 0,
          commission_amount DECIMAL(18,2) DEFAULT 0,
          net_amount DECIMAL(18,2) NULL,
          status VARCHAR(20) DEFAULT 'approved',
          created_by INT NULL,
          approved_by INT NULL,
          created_at DATETIME DEFAULT GETDATE(),
          FOREIGN KEY (rep_id) REFERENCES representatives(id) ON DELETE SET NULL,
          FOREIGN KEY (bank_id) REFERENCES banks(id) ON DELETE SET NULL,
          FOREIGN KEY (agency_id) REFERENCES agencies(id) ON DELETE NO ACTION,
          FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE SET NULL,
          FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE NO ACTION,
          FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE NO ACTION
        );
      END
      ELSE
      BEGIN
        -- Add denomination columns if missing in existing table
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'denom_200')
        BEGIN
          ALTER TABLE transactions ADD denom_200 INT DEFAULT 0;
          ALTER TABLE transactions ADD denom_100 INT DEFAULT 0;
          ALTER TABLE transactions ADD denom_50 INT DEFAULT 0;
          ALTER TABLE transactions ADD denom_20 INT DEFAULT 0;
          ALTER TABLE transactions ADD denom_10 INT DEFAULT 0;
          ALTER TABLE transactions ADD denom_5 INT DEFAULT 0;
          ALTER TABLE transactions ADD denom_1 INT DEFAULT 0;
        END

        -- Add bank_id column if missing in existing table
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'bank_id')
        BEGIN
          ALTER TABLE transactions ADD bank_id INT;
          ALTER TABLE transactions ADD CONSTRAINT FK_transactions_banks FOREIGN KEY (bank_id) REFERENCES banks(id) ON DELETE SET NULL;
        END

        -- Add payment_method column if missing in existing table
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'payment_method')
        BEGIN
          ALTER TABLE transactions ADD payment_method VARCHAR(20) DEFAULT 'cash';
          EXEC('UPDATE transactions SET payment_method = ''cash'' WHERE payment_method IS NULL');
        END

        -- Add receipt_image column if missing in existing table
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'receipt_image')
        BEGIN
          ALTER TABLE transactions ADD receipt_image NVARCHAR(MAX);
        END

        -- Add agency_id column if missing in existing table
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'agency_id')
        BEGIN
          ALTER TABLE transactions ADD agency_id INT;
          ALTER TABLE transactions ADD CONSTRAINT FK_transactions_agencies FOREIGN KEY (agency_id) REFERENCES agencies(id) ON DELETE NO ACTION;
        END

        -- Add withdrawal_sub_type column if missing in existing table
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'withdrawal_sub_type')
        BEGIN
          ALTER TABLE transactions ADD withdrawal_sub_type NVARCHAR(50);
        END

        -- Add status column if missing in existing table
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'status')
        BEGIN
          ALTER TABLE transactions ADD status VARCHAR(20) DEFAULT 'approved';
          EXEC('UPDATE transactions SET status = ''approved'' WHERE status IS NULL');
        END

        -- Add created_by column if missing in existing table
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'created_by')
        BEGIN
          ALTER TABLE transactions ADD created_by INT NULL;
        END

        -- Add created_by foreign key constraint if missing
        IF NOT EXISTS (SELECT * FROM sys.foreign_keys WHERE name = 'FK_transactions_created_by')
        BEGIN
          ALTER TABLE transactions ADD CONSTRAINT FK_transactions_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE NO ACTION;
        END

        -- Add approved_by column if missing in existing table
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'approved_by')
        BEGIN
          ALTER TABLE transactions ADD approved_by INT NULL;
        END

        -- Add approved_by foreign key constraint if missing
        IF NOT EXISTS (SELECT * FROM sys.foreign_keys WHERE name = 'FK_transactions_approved_by')
        BEGIN
          ALTER TABLE transactions ADD CONSTRAINT FK_transactions_approved_by FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE NO ACTION;
        END

        -- Add company_id column if missing in existing table
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'company_id')
        BEGIN
          ALTER TABLE transactions ADD company_id INT;
          ALTER TABLE transactions ADD CONSTRAINT FK_transactions_companies FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE SET NULL;
        END

        -- Add to_bank_id column if missing in existing table (for bank-to-bank transfers)
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'to_bank_id')
        BEGIN
          ALTER TABLE transactions ADD to_bank_id INT NULL;
          ALTER TABLE transactions ADD CONSTRAINT FK_transactions_to_bank FOREIGN KEY (to_bank_id) REFERENCES banks(id) ON DELETE NO ACTION;
        END

        -- Update type constraint to allow 'exchange', 'company_transfer', and 'bank_transfer'
        DECLARE @ConstraintName NVARCHAR(200)
        SELECT @ConstraintName = dc.name
        FROM sys.check_constraints dc
        JOIN sys.columns c ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
        WHERE dc.parent_object_id = OBJECT_ID('transactions') AND c.name = 'type'

        IF @ConstraintName IS NOT NULL
        BEGIN
            DECLARE @Definition NVARCHAR(MAX)
            SELECT @Definition = definition FROM sys.check_constraints WHERE name = @ConstraintName
            
            IF CHARINDEX('bank_transfer', @Definition) = 0
            BEGIN
                EXEC('ALTER TABLE transactions DROP CONSTRAINT ' + @ConstraintName)
                ALTER TABLE transactions ADD CONSTRAINT CK_transactions_type CHECK (type IN ('deposit', 'withdrawal', 'exchange', 'company_transfer', 'bank_transfer'))
            END
        END
        ELSE
        BEGIN
            IF NOT EXISTS (SELECT * FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID('transactions') AND name = 'CK_transactions_type')
            BEGIN
                ALTER TABLE transactions ADD CONSTRAINT CK_transactions_type CHECK (type IN ('deposit', 'withdrawal', 'exchange', 'company_transfer', 'bank_transfer'))
            END
        END

        -- Add purpose tracking columns for owner funding / traceability if missing
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'purpose_type')
        BEGIN
          ALTER TABLE transactions ADD purpose_type NVARCHAR(100) NULL;
        END
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'purpose_target_id')
        BEGIN
          ALTER TABLE transactions ADD purpose_target_id INT NULL;
        END
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'purpose_notes')
        BEGIN
          ALTER TABLE transactions ADD purpose_notes NVARCHAR(MAX) NULL;
        END

        -- Add commission tracking columns for bank deposits (e.g. Vodafone Cash 1%)
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'commission_rate')
        BEGIN
          ALTER TABLE transactions ADD commission_rate DECIMAL(5,2) DEFAULT 0;
        END
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'commission_amount')
        BEGIN
          ALTER TABLE transactions ADD commission_amount DECIMAL(18,2) DEFAULT 0;
        END
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'net_amount')
        BEGIN
          ALTER TABLE transactions ADD net_amount DECIMAL(18,2) NULL;
          EXEC('UPDATE transactions SET net_amount = amount WHERE net_amount IS NULL');
        END
      END
    `);

    // 4. Create settings table if not exists
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'settings')
      BEGIN
        CREATE TABLE settings (
          key_name VARCHAR(100) PRIMARY KEY,
          val NVARCHAR(MAX) NOT NULL,
          created_at DATETIME DEFAULT GETDATE(),
          updated_at DATETIME DEFAULT GETDATE()
        );
      END
    `);

    // Create cars table if not exists
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'cars')
      BEGIN
        CREATE TABLE cars (
          id INT IDENTITY(1,1) PRIMARY KEY,
          plate_number NVARCHAR(50) COLLATE Arabic_100_CI_AS UNIQUE NOT NULL,
          image_path NVARCHAR(MAX) NULL,
          created_at DATETIME DEFAULT GETDATE()
        );
      END
    `);

    // Ensure plate_letters, plate_numbers, driver_name, vehicle_type, model, odometer_km, license_expiry_date, status, fuel_type, notes exist
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'plate_letters')
      BEGIN
        ALTER TABLE cars ADD plate_letters NVARCHAR(50) NULL;
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'plate_numbers')
      BEGIN
        ALTER TABLE cars ADD plate_numbers NVARCHAR(50) NULL;
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'driver_name')
      BEGIN
        ALTER TABLE cars ADD driver_name NVARCHAR(255) NULL;
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'vehicle_type')
      BEGIN
        ALTER TABLE cars ADD vehicle_type NVARCHAR(100) NULL;
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'model')
      BEGIN
        ALTER TABLE cars ADD model NVARCHAR(100) NULL;
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'odometer_km')
      BEGIN
        ALTER TABLE cars ADD odometer_km INT NULL DEFAULT 0;
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'license_expiry_date')
      BEGIN
        ALTER TABLE cars ADD license_expiry_date DATE NULL;
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'status')
      BEGIN
        ALTER TABLE cars ADD status NVARCHAR(50) NULL DEFAULT N'نشطة';
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'fuel_type')
      BEGIN
        ALTER TABLE cars ADD fuel_type NVARCHAR(50) NULL DEFAULT N'سولار';
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'notes')
      BEGIN
        ALTER TABLE cars ADD notes NVARCHAR(MAX) NULL;
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'driver_rep_id')
      BEGIN
        ALTER TABLE cars ADD driver_rep_id INT NULL;
        ALTER TABLE cars ADD CONSTRAINT FK_cars_reps FOREIGN KEY (driver_rep_id) REFERENCES representatives(id) ON DELETE SET NULL;
      END

      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'last_odometer')
      BEGIN
        ALTER TABLE cars ADD last_odometer INT DEFAULT 0;
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'last_oil_change_km')
      BEGIN
        ALTER TABLE cars ADD last_oil_change_km INT DEFAULT 0;
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'oil_change_interval_km')
      BEGIN
        ALTER TABLE cars ADD oil_change_interval_km INT DEFAULT 10000;
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'next_oil_change_km')
      BEGIN
        ALTER TABLE cars ADD next_oil_change_km INT DEFAULT 10000;
      END
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('cars') AND name = 'last_oil_change_date')
      BEGIN
        ALTER TABLE cars ADD last_oil_change_date DATETIME NULL;
      END
    `);

    // Create car_fuel_logs table if not exists
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'car_fuel_logs')
      BEGIN
        CREATE TABLE car_fuel_logs (
          id INT IDENTITY(1,1) PRIMARY KEY,
          car_id INT NOT NULL,
          driver_rep_id INT NULL,
          transaction_id INT NULL,
          date DATETIME DEFAULT GETDATE(),
          odometer_reading INT NOT NULL,
          fuel_type NVARCHAR(50) NOT NULL,
          price_per_liter DECIMAL(18,2) NOT NULL,
          liters DECIMAL(18,2) NOT NULL,
          total_cost DECIMAL(18,2) NOT NULL,
          station_name NVARCHAR(255) NULL,
          notes NVARCHAR(MAX) NULL,
          FOREIGN KEY (car_id) REFERENCES cars(id) ON DELETE CASCADE,
          FOREIGN KEY (driver_rep_id) REFERENCES representatives(id) ON DELETE SET NULL
        );
      END

      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('car_fuel_logs') AND name = 'image_path')
      BEGIN
        ALTER TABLE car_fuel_logs ADD image_path NVARCHAR(MAX) NULL;
      END
    `);

    // Create car_maintenance_logs table if not exists
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'car_maintenance_logs')
      BEGIN
        CREATE TABLE car_maintenance_logs (
          id INT IDENTITY(1,1) PRIMARY KEY,
          car_id INT NOT NULL,
          driver_rep_id INT NULL,
          transaction_id INT NULL,
          date DATETIME DEFAULT GETDATE(),
          maintenance_type NVARCHAR(100) NOT NULL,
          odometer_reading INT NOT NULL,
          next_service_km INT NULL,
          cost DECIMAL(18,2) NOT NULL,
          center_name NVARCHAR(255) NULL,
          notes NVARCHAR(MAX) NULL,
          FOREIGN KEY (car_id) REFERENCES cars(id) ON DELETE CASCADE,
          FOREIGN KEY (driver_rep_id) REFERENCES representatives(id) ON DELETE SET NULL
        );
      END
    `);

    // Seed default official fuel prices into settings if missing
    const fuelPrices = [
      { key: 'fuel_price_diesel', val: '20.50' },
      { key: 'fuel_price_gasoline80', val: '20.75' },
      { key: 'fuel_price_gasoline92', val: '22.25' },
      { key: 'fuel_price_gasoline95', val: '24.00' },
      { key: 'fuel_price_cng', val: '13.00' }
    ];

    for (const fp of fuelPrices) {
      const check = await pool.request().input('k', sql.VarChar, fp.key).query('SELECT key_name FROM settings WHERE key_name = @k');
      if (check.recordset.length === 0) {
        await pool.request().input('k', sql.VarChar, fp.key).input('v', sql.NVarChar, fp.val).query('INSERT INTO settings (key_name, val) VALUES (@k, @v)');
      }
    }

    // Add car_id and attendance tables if missing
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('transactions') AND name = 'car_id')
        BEGIN
          ALTER TABLE transactions ADD car_id INT NULL;
          ALTER TABLE transactions ADD CONSTRAINT FK_transactions_cars FOREIGN KEY (car_id) REFERENCES cars(id) ON DELETE SET NULL;
        END

        -- Add zk_user_id column to representatives if missing
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'zk_user_id')
        BEGIN
          ALTER TABLE representatives ADD zk_user_id VARCHAR(50) NULL;
        END

        -- Create zk_devices table (أجهزة البصمة المربوطة بالشبكة)
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'zk_devices')
        BEGIN
          CREATE TABLE zk_devices (
            id INT IDENTITY(1,1) PRIMARY KEY,
            name NVARCHAR(100) NOT NULL,
            ip_address VARCHAR(50) NOT NULL,
            port INT DEFAULT 4370,
            status VARCHAR(20) DEFAULT 'offline',
            last_sync DATETIME NULL,
            created_at DATETIME DEFAULT GETDATE()
          );
        END

        -- Create attendance_logs table (سجلات الحضور البصمة)
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'attendance_logs')
        BEGIN
          CREATE TABLE attendance_logs (
            id INT IDENTITY(1,1) PRIMARY KEY,
            rep_id INT NULL,
            zk_user_id VARCHAR(50) NOT NULL,
            date VARCHAR(20) NOT NULL,
            check_in DATETIME NULL,
            status VARCHAR(20) DEFAULT 'present',
            late_minutes INT DEFAULT 0,
            device_name NVARCHAR(100) DEFAULT N'جهاز البصمة الرئيسي',
            notes NVARCHAR(500) NULL,
            created_at DATETIME DEFAULT GETDATE(),
            FOREIGN KEY (rep_id) REFERENCES representatives(id) ON DELETE SET NULL
          );
        END

        -- Create work_zones table (نطاقات العمل المسموحة بالبصمة الجغرافية)
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'work_zones')
        BEGIN
          CREATE TABLE work_zones (
            id INT IDENTITY(1,1) PRIMARY KEY,
            name NVARCHAR(250) NOT NULL,
            latitude FLOAT NOT NULL,
            longitude FLOAT NOT NULL,
            radius_meters INT NOT NULL DEFAULT 100,
            address_description NVARCHAR(500) NULL,
            is_active BIT NOT NULL DEFAULT 1,
            created_at DATETIME DEFAULT GETDATE()
          );
        END

        -- Ensure FK_reps_work_zones exists now that work_zones table is guaranteed to exist
        IF EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('representatives') AND name = 'assigned_work_zone_id')
           AND NOT EXISTS (SELECT * FROM sys.foreign_keys WHERE name = 'FK_reps_work_zones')
        BEGIN
          ALTER TABLE representatives ADD CONSTRAINT FK_reps_work_zones FOREIGN KEY (assigned_work_zone_id) REFERENCES work_zones(id) ON DELETE SET NULL;
        END

        -- Add check-out & early leave tracking columns to attendance_logs if missing
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('attendance_logs') AND name = 'check_out')
        BEGIN
          ALTER TABLE attendance_logs ADD check_out DATETIME NULL;
        END
        -- Allow NULL check_in when an employee only punches check-out without a morning check-in
        IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('attendance_logs') AND name = 'check_in' AND is_nullable = 0)
        BEGIN
          ALTER TABLE attendance_logs ALTER COLUMN check_in DATETIME NULL;
        END
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('attendance_logs') AND name = 'early_leave_minutes')
        BEGIN
          ALTER TABLE attendance_logs ADD early_leave_minutes INT DEFAULT 0;
          EXEC('UPDATE attendance_logs SET early_leave_minutes = 0 WHERE early_leave_minutes IS NULL');
        END
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('attendance_logs') AND name = 'overtime_minutes')
        BEGIN
          ALTER TABLE attendance_logs ADD overtime_minutes INT DEFAULT 0;
          EXEC('UPDATE attendance_logs SET overtime_minutes = 0 WHERE overtime_minutes IS NULL');
        END

        -- Add GPS & Geofence columns to attendance_logs if missing
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('attendance_logs') AND name = 'latitude')
        BEGIN
          ALTER TABLE attendance_logs ADD latitude FLOAT NULL;
          ALTER TABLE attendance_logs ADD longitude FLOAT NULL;
          ALTER TABLE attendance_logs ADD work_zone_id INT NULL;
          ALTER TABLE attendance_logs ADD checkin_method VARCHAR(50) DEFAULT 'zk_fingerprint';
        END
        
        -- Create zk_device_users table (أسماء وأكواد الموظفين المسحوبة من جهاز البصمة)
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'zk_device_users')
        BEGIN
          CREATE TABLE zk_device_users (
            zk_user_id VARCHAR(50) PRIMARY KEY,
            device_user_name NVARCHAR(255) NULL,
            updated_at DATETIME DEFAULT GETDATE()
          );
        END

        -- Create audit_logs table (سجل حركة ونشاط المستخدمين والتدقيق)
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'audit_logs')
        BEGIN
          CREATE TABLE audit_logs (
            id INT IDENTITY(1,1) PRIMARY KEY,
            user_id INT NULL,
            user_name NVARCHAR(100) NULL,
            user_role VARCHAR(50) NULL,
            action NVARCHAR(100) NOT NULL,
            entity_type NVARCHAR(50) NULL,
            entity_id INT NULL,
            details NVARCHAR(MAX) NULL,
            created_at DATETIME DEFAULT GETDATE()
          );
        END

        -- Create loans table (جدول القروض والأقساط)
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'loans')
        BEGIN
          CREATE TABLE loans (
            id INT IDENTITY(1,1) PRIMARY KEY,
            title NVARCHAR(255) NOT NULL,
            loan_type NVARCHAR(50) NOT NULL,
            entity_name NVARCHAR(255) NOT NULL,
            account_number NVARCHAR(100) NULL,
            account_holder_name NVARCHAR(255) NULL,
            bank_id INT NULL,
            car_id INT NULL,
            total_amount DECIMAL(18,2) NOT NULL,
            installment_amount DECIMAL(18,2) NOT NULL,
            total_installments INT NOT NULL,
            start_date DATE NOT NULL,
            interest_rate DECIMAL(5,2) NULL,
            due_day_text NVARCHAR(100) NULL,
            frequency NVARCHAR(20) DEFAULT 'monthly',
            status NVARCHAR(20) DEFAULT 'active',
            notes NVARCHAR(MAX) NULL,
            created_at DATETIME DEFAULT GETDATE(),
            FOREIGN KEY (bank_id) REFERENCES banks(id) ON DELETE SET NULL,
            FOREIGN KEY (car_id) REFERENCES cars(id) ON DELETE SET NULL
          );
        END

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('loans') AND name = 'account_number')
        BEGIN
          ALTER TABLE loans ADD account_number NVARCHAR(100) NULL;
        END

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('loans') AND name = 'account_holder_name')
        BEGIN
          ALTER TABLE loans ADD account_holder_name NVARCHAR(255) NULL;
        END

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('loans') AND name = 'interest_rate')
        BEGIN
          ALTER TABLE loans ADD interest_rate DECIMAL(5,2) NULL;
        END

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('loans') AND name = 'due_day_text')
        BEGIN
          ALTER TABLE loans ADD due_day_text NVARCHAR(100) NULL;
        END

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('loans') AND name = 'due_day')
        BEGIN
          ALTER TABLE loans ADD due_day INT NULL;
        END

        -- Create loan_installments table (جدول الأقساط المجدولة للسداد)
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'loan_installments')
        BEGIN
          CREATE TABLE loan_installments (
            id INT IDENTITY(1,1) PRIMARY KEY,
            loan_id INT NOT NULL,
            installment_number INT NOT NULL,
            due_date DATE NOT NULL,
            amount DECIMAL(18,2) NOT NULL,
            status NVARCHAR(20) DEFAULT 'pending',
            paid_amount DECIMAL(18,2) DEFAULT 0,
            paid_date DATETIME NULL,
            payment_method NVARCHAR(20) NULL,
            bank_id INT NULL,
            transaction_id INT NULL,
            notes NVARCHAR(MAX) NULL,
            created_at DATETIME DEFAULT GETDATE(),
            FOREIGN KEY (loan_id) REFERENCES loans(id) ON DELETE CASCADE,
            FOREIGN KEY (bank_id) REFERENCES banks(id) ON DELETE SET NULL,
            FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE SET NULL
          );
        END

        -- Create employee_salary_profiles table (ملفات رواتب وبدلات الموظفين)
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'employee_salary_profiles')
        BEGIN
          CREATE TABLE employee_salary_profiles (
            id INT IDENTITY(1,1) PRIMARY KEY,
            rep_id INT UNIQUE NOT NULL,
            basic_salary DECIMAL(18,2) DEFAULT 0,
            transport_allowance DECIMAL(18,2) DEFAULT 0,
            housing_allowance DECIMAL(18,2) DEFAULT 0,
            other_allowance DECIMAL(18,2) DEFAULT 0,
            commission_rate DECIMAL(5,2) DEFAULT 0,
            overtime_hourly_rate DECIMAL(18,2) DEFAULT 0,
            absence_day_rate DECIMAL(18,2) DEFAULT 0,
            notes NVARCHAR(MAX) NULL,
            updated_at DATETIME DEFAULT GETDATE(),
            FOREIGN KEY (rep_id) REFERENCES representatives(id) ON DELETE CASCADE
          );
        END

        -- Create payroll_runs table (مسيرات الرواتب الشهرية)
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'payroll_runs')
        BEGIN
          CREATE TABLE payroll_runs (
            id INT IDENTITY(1,1) PRIMARY KEY,
            year INT NOT NULL,
            month INT NOT NULL,
            title NVARCHAR(255) NOT NULL,
            total_basic DECIMAL(18,2) DEFAULT 0,
            total_allowances DECIMAL(18,2) DEFAULT 0,
            total_commissions DECIMAL(18,2) DEFAULT 0,
            total_overtime DECIMAL(18,2) DEFAULT 0,
            total_deductions DECIMAL(18,2) DEFAULT 0,
            total_loan_deductions DECIMAL(18,2) DEFAULT 0,
            total_net_salary DECIMAL(18,2) DEFAULT 0,
            status VARCHAR(20) DEFAULT 'draft',
            payment_method VARCHAR(20) NULL,
            bank_id INT NULL,
            created_by INT NULL,
            created_at DATETIME DEFAULT GETDATE(),
            disbursed_at DATETIME NULL,
            FOREIGN KEY (bank_id) REFERENCES banks(id) ON DELETE SET NULL,
            FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
          );
        END

        -- Create payroll_items table (تفاصيل قسائم مرتب الموظفين لكل مسير)
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'payroll_items')
        BEGIN
          CREATE TABLE payroll_items (
            id INT IDENTITY(1,1) PRIMARY KEY,
            payroll_run_id INT NOT NULL,
            rep_id INT NOT NULL,
            basic_salary DECIMAL(18,2) DEFAULT 0,
            allowances DECIMAL(18,2) DEFAULT 0,
            commission_amount DECIMAL(18,2) DEFAULT 0,
            overtime_amount DECIMAL(18,2) DEFAULT 0,
            absence_days INT DEFAULT 0,
            absence_deduction DECIMAL(18,2) DEFAULT 0,
            late_minutes INT DEFAULT 0,
            late_deduction DECIMAL(18,2) DEFAULT 0,
            loan_deduction DECIMAL(18,2) DEFAULT 0,
            other_deduction DECIMAL(18,2) DEFAULT 0,
            bonus_amount DECIMAL(18,2) DEFAULT 0,
            net_salary DECIMAL(18,2) DEFAULT 0,
            status VARCHAR(20) DEFAULT 'pending',
            notes NVARCHAR(MAX) NULL,
            created_at DATETIME DEFAULT GETDATE(),
            FOREIGN KEY (payroll_run_id) REFERENCES payroll_runs(id) ON DELETE CASCADE,
            FOREIGN KEY (rep_id) REFERENCES representatives(id) ON DELETE CASCADE
          );
        END

        -- Create leave_requests table (طلبات الإجازات وموافقة المدير)
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'leave_requests')
        BEGIN
          CREATE TABLE leave_requests (
            id INT IDENTITY(1,1) PRIMARY KEY,
            rep_id INT NOT NULL,
            leave_type VARCHAR(30) NOT NULL DEFAULT 'annual',
            is_paid BIT NOT NULL DEFAULT 1,
            start_date VARCHAR(20) NOT NULL,
            end_date VARCHAR(20) NOT NULL,
            days_count INT NOT NULL DEFAULT 1,
            reason NVARCHAR(500) NULL,
            status VARCHAR(20) NOT NULL DEFAULT 'pending',
            decision_note NVARCHAR(500) NULL,
            requested_by_role VARCHAR(30) NULL,
            reviewed_by INT NULL,
            reviewed_by_name NVARCHAR(100) NULL,
            reviewed_at DATETIME NULL,
            created_at DATETIME DEFAULT GETDATE(),
            FOREIGN KEY (rep_id) REFERENCES representatives(id) ON DELETE CASCADE
          );
        END

        -- Migration: Add policy deduction columns (لائحة - خصم الغياب بدون طلب إجازة)
        IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'employee_salary_profiles' AND COLUMN_NAME = 'policy_day_rate')
        BEGIN
          ALTER TABLE employee_salary_profiles ADD policy_day_rate DECIMAL(18,2) DEFAULT 0;
        END

        IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'payroll_runs' AND COLUMN_NAME = 'total_policy_deductions')
        BEGIN
          ALTER TABLE payroll_runs ADD total_policy_deductions DECIMAL(18,2) DEFAULT 0;
        END

        IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'payroll_items' AND COLUMN_NAME = 'policy_days')
        BEGIN
          ALTER TABLE payroll_items ADD policy_days INT DEFAULT 0;
        END

        IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'payroll_items' AND COLUMN_NAME = 'policy_deduction')
        BEGIN
          ALTER TABLE payroll_items ADD policy_deduction DECIMAL(18,2) DEFAULT 0;
        END

        -- Migration: Support half-day permissions & fractional absence days (0.5 day)
        IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'leave_requests' AND COLUMN_NAME = 'permission_minutes')
        BEGIN
          ALTER TABLE leave_requests ADD permission_minutes INT DEFAULT 0;
        END

        IF EXISTS (
          SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
          WHERE TABLE_NAME = 'payroll_items' AND COLUMN_NAME = 'absence_days' AND DATA_TYPE = 'int'
        )
        BEGIN
          DECLARE @dfName NVARCHAR(200);
          SELECT @dfName = dc.name
          FROM sys.default_constraints dc
          JOIN sys.columns c ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
          WHERE dc.parent_object_id = OBJECT_ID('payroll_items') AND c.name = 'absence_days';
          IF @dfName IS NOT NULL EXEC('ALTER TABLE payroll_items DROP CONSTRAINT [' + @dfName + ']');
          ALTER TABLE payroll_items ALTER COLUMN absence_days DECIMAL(8,1) NULL;
          ALTER TABLE payroll_items ADD CONSTRAINT DF_payroll_items_absence_days DEFAULT 0 FOR absence_days;
        END

        -- Create rep_work_zones junction table (تخصيص أكثر من موقع عمل محدد لكل موظف)
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'rep_work_zones')
        BEGIN
          CREATE TABLE rep_work_zones (
            id INT IDENTITY(1,1) PRIMARY KEY,
            rep_id INT NOT NULL,
            work_zone_id INT NOT NULL,
            created_at DATETIME DEFAULT GETDATE(),
            CONSTRAINT UQ_rep_work_zones UNIQUE (rep_id, work_zone_id),
            FOREIGN KEY (rep_id) REFERENCES representatives(id) ON DELETE CASCADE,
            FOREIGN KEY (work_zone_id) REFERENCES work_zones(id) ON DELETE CASCADE
          );
        END
      `);

    console.log('Database tables verified/created (including ZKTeco Attendance, Audit Logs & Loans).');
  } catch (error) {
    console.error('Failed to create tables:', error);
    throw error;
  }
}

async function logAuditLog(req, action, entityType = null, entityId = null, details = null) {
  try {
    const p = getPool();
    let userId = null;
    let userName = 'أمين الخزينة';
    let userRole = 'accountant';

    if (req) {
      const roleHeader = req.headers['x-user-role'];
      const idHeader = req.headers['x-user-id'];
      if (idHeader) userId = parseInt(idHeader, 10);
      if (roleHeader) userRole = roleHeader;

      if (userId) {
        const uRes = await p.request().input('uid', sql.Int, userId).query('SELECT username, role FROM users WHERE id = @uid');
        if (uRes.recordset.length > 0) {
          userName = uRes.recordset[0].username;
          userRole = uRes.recordset[0].role;
        }
      }
    }

    const detailsStr = typeof details === 'object' ? JSON.stringify(details) : (details || '');

    await p.request()
      .input('userId', sql.Int, userId)
      .input('userName', sql.NVarChar, userName)
      .input('userRole', sql.VarChar, userRole)
      .input('action', sql.NVarChar, action)
      .input('entityType', sql.NVarChar, entityType)
      .input('entityId', sql.Int, entityId)
      .input('details', sql.NVarChar, detailsStr)
      .query(`
        INSERT INTO audit_logs (user_id, user_name, user_role, action, entity_type, entity_id, details)
        VALUES (@userId, @userName, @userRole, @action, @entityType, @entityId, @details)
      `);
  } catch (err) {
    console.error('Audit log error:', err.message);
  }
}

async function seedData() {
  try {
    // Agencies and Representatives seeding has been removed to respect user's real data entry.


    // 3. Seed initial banks if empty
    const banksCount = await pool.request().query(`SELECT COUNT(*) as count FROM banks`);
    if (banksCount.recordset[0].count === 0) {
      console.log('Seeding initial banks data...');
      await pool.request().query(`
        INSERT INTO banks (code, name, account_number, account_name, branch, initial_balance) VALUES 
        ('CIB-01', N'البنك التجاري الدولي CIB', '100020003000', N'الاحلام للتوكيلات التجاريه', N'فرع الدقي', 150000.00),
        ('NBE-01', N'البنك الأهلي المصري', '500060007000', N'الاحلام للتوكيلات التجاريه', N'فرع قصر النيل', 250000.00);
      `);
      console.log('Banks seeding completed.');
    }

    // 4. Seed initial supervisors if empty
    const supervisorsCount = await pool.request().query(`SELECT COUNT(*) as count FROM supervisors`);
    if (supervisorsCount.recordset[0].count === 0) {
      console.log('Seeding initial supervisors data...');
      await pool.request().query(`
        INSERT INTO supervisors (code, name) VALUES 
        ('SUP001', N'أحمد علي حسن'),
        ('SUP002', N'محمد عبد الرحمن محمود'),
        ('SUP003', N'إبراهيم مصطفى كمال');
      `);
      console.log('Supervisors seeding completed.');
      
      // Link seeded representatives to default supervisor SUP001
      const repsCountResult = await pool.request().query(`SELECT COUNT(*) as count FROM representatives`);
      if (repsCountResult.recordset[0].count > 0) {
        console.log('Linking representatives to default supervisor SUP001...');
        const firstSupervisorResult = await pool.request().query(`SELECT TOP 1 id FROM supervisors ORDER BY id ASC`);
        const defaultSupervisorId = firstSupervisorResult.recordset[0].id;
        await pool.request()
          .input('defaultSupervisorId', sql.Int, defaultSupervisorId)
          .query(`UPDATE representatives SET supervisor_id = @defaultSupervisorId WHERE supervisor_id IS NULL`);
        console.log('Representatives link completed.');
      }
    }

    // 5. Seed initial users if empty
    const usersCount = await pool.request().query(`SELECT COUNT(*) as count FROM users`);
    if (usersCount.recordset[0].count === 0) {
      console.log('Seeding initial users data...');
      
      const hashPassword = (plainText) => {
        return bcrypt.hashSync(plainText, 10);
      };
      
      const adminPass = hashPassword('Ahmed3300@@');

      await pool.request()
        .input('adminPass', sql.VarChar, adminPass)
        .query(`
          INSERT INTO users (username, password, role, assigned_agency_id) VALUES 
          ('Ahmed', @adminPass, 'manager', NULL)
        `);
      console.log('Users seeding completed.');
    }

    // 6. Migrate existing driver codes from 3xxx range to 1xxx range if classification column exists
    const checkColumns = await pool.request()
      .query("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'representatives' AND COLUMN_NAME = 'classification'");
    
    if (checkColumns.recordset.length > 0) {
      console.log('Migrating driver codes starting with 3 to start with 1...');
      const migrateResult = await pool.request().query(`
        UPDATE representatives
        SET code = '1' + SUBSTRING(code, 2, LEN(code))
        WHERE classification = 'driver' 
          AND code LIKE '3%'
          AND NOT EXISTS (
            SELECT 1 FROM representatives r2 
            WHERE r2.code = '1' + SUBSTRING(representatives.code, 2, LEN(representatives.code))
          )
      `);
      console.log(`Driver codes migration completed. Rows affected: ${migrateResult.rowsAffected[0]}`);
    }

    // 7. Ensure every supervisor has a financial representative account if classification column exists
    if (checkColumns.recordset.length > 0) {
      console.log('Ensuring all supervisors have financial representative accounts...');
      const allSupervisors = await pool.request().query("SELECT id, code, name FROM supervisors");
      for (const sup of allSupervisors.recordset) {
        const checkRep = await pool.request()
          .input('code', sql.VarChar, sup.code)
          .query("SELECT id FROM representatives WHERE code = @code");
        
        if (checkRep.recordset.length === 0) {
          console.log(`Auto-creating financial representative account for supervisor: ${sup.name} (${sup.code})`);
          await pool.request()
            .input('code', sql.VarChar, sup.code)
            .input('name', sql.NVarChar, sup.name)
            .input('supervisor_id', sql.Int, sup.id)
            .query(`
              INSERT INTO representatives (code, name, type, classification, supervisor_id)
              VALUES (@code, @name, 'retail', 'supervisor_staff', @supervisor_id)
            `);
        }
      }
      console.log('Supervisor financial accounts check completed.');
    }
  } catch (error) {
    console.error('Failed to seed data:', error);
  }
}

function getPool() {
  if (!pool) {
    throw new Error('Database pool not initialized. Call connectDB() first.');
  }
  return pool;
}

module.exports = {
  connectDB,
  getPool,
  logAuditLog,
  sql
};
