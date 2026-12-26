'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.join(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT_DIR, 'data');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
const JSON_DB_PATH = path.join(DATA_DIR, 'loyalty-v2.json');

fs.mkdirSync(BACKUPS_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Permissions & Password/PIN Helpers
// ---------------------------------------------------------------------------
const DEFAULT_PERMISSIONS = {
  admin: {
    canApproveScan: true,
    canManualStamp: true,
    canRedeemReward: true,
    canEditCustomer: true,
    canDeleteCustomer: true,
    canExportCsv: true,
    canManageBranches: true,
    canManageStaff: true,
    canViewAudit: true,
  },
  branch_manager: {
    canApproveScan: true,
    canManualStamp: true,
    canRedeemReward: true,
    canEditCustomer: true,
    canDeleteCustomer: false,
    canExportCsv: true,
    canManageBranches: false,
    canManageStaff: false,
    canViewAudit: true,
  },
  cashier: {
    canApproveScan: true,
    canManualStamp: false,
    canRedeemReward: true,
    canEditCustomer: true,
    canDeleteCustomer: false,
    canExportCsv: false,
    canManageBranches: false,
    canManageStaff: false,
    canViewAudit: false,
  },
};

const MIN_PIN_LENGTH = 6;
const SCRYPT_PREFIX = 'scrypt$';

// Repeated digits, ascending/descending runs and a few well-known patterns.
const COMMON_PINS = (() => {
  const set = new Set(['1212', '1122', '2580', '1004', '2000', '121212', '112233', '123123', '123321', '654321']);
  for (let len = 4; len <= 10; len++) {
    for (let d = 0; d < 10; d++) {
      const digits = (step) => Array.from({ length: len }, (_, i) => (d + step * i + 100) % 10).join('');
      set.add(digits(0));
      set.add(digits(1));
      set.add(digits(-1));
    }
  }
  return set;
})();

function isCommonPin(pin) {
  return COMMON_PINS.has(String(pin).trim());
}

// Returns an Arabic error message, or '' when the PIN is acceptable.
function validateNewPin(pin) {
  const p = String(pin ?? '').trim();
  if (p.length < MIN_PIN_LENGTH) return `الرمز السري يجب أن يكون ${MIN_PIN_LENGTH} خانات على الأقل`;
  if (p.length > 64) return 'الرمز السري طويل جداً';
  if (isCommonPin(p)) return 'هذا الرمز سهل التخمين — اختر رمزاً غير متسلسل وغير مكرر';
  return '';
}

function legacyHash(secret, salt) {
  return crypto.createHash('sha256').update(`${salt}:${String(secret)}`).digest('hex');
}

function makeCredentials(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { pinSalt: salt, pinHash: SCRYPT_PREFIX + crypto.scryptSync(String(pin), salt, 32).toString('hex') };
}

function usesLegacyHash(user) {
  return !String(user.pinHash).startsWith(SCRYPT_PREFIX);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const DUMMY_CREDENTIALS = makeCredentials(crypto.randomBytes(8).toString('hex'));

// Verifies against scrypt or the older SHA-256 format. An unknown user still costs one scrypt.
async function verifyPin(user, pin) {
  const target = user || DUMMY_CREDENTIALS;
  if (usesLegacyHash(target)) return safeEqual(legacyHash(pin, target.pinSalt), target.pinHash);
  const derived = await new Promise((resolve, reject) => {
    crypto.scrypt(String(pin), target.pinSalt, 32, (err, key) => (err ? reject(err) : resolve(key)));
  });
  return safeEqual(SCRYPT_PREFIX + derived.toString('hex'), target.pinHash) && Boolean(user);
}

function hasCommonLegacyPin(user) {
  if (!usesLegacyHash(user)) return false;
  for (const p of COMMON_PINS) if (safeEqual(legacyHash(p, user.pinSalt), user.pinHash)) return true;
  return false;
}

// First-run PIN: from the environment when strong enough, otherwise random and printed once.
function resolveSeedPin(username, envPin) {
  const fromEnv = String(envPin || '').trim();
  if (fromEnv && !validateNewPin(fromEnv)) return fromEnv;
  let pin;
  do { pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); } while (isCommonPin(pin));
  console.log(`[SETUP] ${fromEnv ? 'الرمز المحدد في البيئة ضعيف فتم تجاهله. ' : ''}الرمز السري الأولي للحساب ${username}: ${pin} (لن يظهر مرة أخرى)`);
  return pin;
}

// ---------------------------------------------------------------------------
// Card references: "AF-1001-<20 hex>". The serial alone is guessable, so public
// access needs the key. It is derived from the card's random auth token, which
// keeps every existing card valid without a schema change.
// ---------------------------------------------------------------------------
function cardRef(customer) {
  const key = crypto.createHash('sha256').update(`card-ref:${customer.authToken}`).digest('hex').slice(0, 20).toUpperCase();
  return `${customer.id}-${key}`;
}

function parseCardRef(raw) {
  const m = String(raw || '').trim().toUpperCase().match(/^(AF-\d+)(?:-([0-9A-F]{20}))?$/);
  return m ? { id: m[1], key: m[2] || '' } : null;
}

function normalizePermissions(role, custom) {
  const base = DEFAULT_PERMISSIONS[role] || DEFAULT_PERMISSIONS.cashier;
  if (!custom || typeof custom !== 'object') return { ...base };
  const merged = { ...base };
  for (const k of Object.keys(base)) {
    if (typeof custom[k] === 'boolean') merged[k] = custom[k];
  }
  if (role === 'admin') {
    for (const k of Object.keys(merged)) merged[k] = true;
  }
  return merged;
}

function getTodayKey(offsetHours = 3) {
  const shifted = new Date(Date.now() + Number(offsetHours || 3) * 3600 * 1000);
  return shifted.toISOString().slice(0, 10);
}

const DEFAULT_SETTINGS = {
  restaurantName: 'عافيتوز',
  restaurantNameEn: 'AFIYETUZ',
  stampsRequired: 8,
  rewardTitle: 'الوجبة التاسعة مجاناً',
  rewardNote: '', // empty: the wallet cards write it from the two values above
  standMode: 'secure', // 'secure' | 'auto'
  standArmSeconds: 90,
  oncePerDay: true,
  timezoneOffsetHours: 3,
  publicUrlOverride: '',
  nextCardNumber: 1001,
  // Cards numbered below this were issued before card keys existed (set once, on first boot).
  legacyCardCutoff: 0,
  // Set once the restaurant's move to 8 stamps has been applied to this database
  eightStampsApplied: false,
  // Days without a visit before one reminder is sent; 0 turns it off
  reminderDays: 30,
  // One message a week to every customer who can be notified. Day 0 is Sunday; the hour is the restaurant's.
  weeklyOn: false,
  weeklyDay: 4,
  weeklyHour: 12,
  weeklyTitle: 'عافيتوز بانتظارك',
  weeklyBody: 'باقي لك {الباقي} على وجبتك المجانية. نراك اليوم؟',
  weeklyLastSent: '',
};

// ---------------------------------------------------------------------------
// MySQL Schema DDL (MariaDB 10.6+ / 12.3 & MySQL 8.0+ compatible)
// ---------------------------------------------------------------------------
const MYSQL_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS settings (
    setting_key VARCHAR(64) PRIMARY KEY,
    setting_value TEXT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS branches (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    city VARCHAR(80) NOT NULL DEFAULT '',
    address VARCHAR(255) NOT NULL DEFAULT '',
    latitude DECIMAL(10, 7) NULL,
    longitude DECIMAL(10, 7) NULL,
    proximity_message VARCHAR(200) NOT NULL DEFAULT '',
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS staff_users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(64) NOT NULL UNIQUE,
    full_name VARCHAR(120) NOT NULL,
    role ENUM('admin', 'branch_manager', 'cashier') NOT NULL DEFAULT 'cashier',
    branch_id INT NULL,
    pin_hash VARCHAR(128) NOT NULL,
    pin_salt VARCHAR(64) NOT NULL,
    permissions_json TEXT NOT NULL,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    last_login_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_staff_branch FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS sessions (
    id VARCHAR(80) PRIMARY KEY,
    user_id INT NOT NULL,
    expires_at BIGINT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_sessions_user (user_id),
    CONSTRAINT fk_session_user FOREIGN KEY (user_id) REFERENCES staff_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS customers (
    id VARCHAR(24) PRIMARY KEY,
    name VARCHAR(120) NOT NULL DEFAULT '',
    phone VARCHAR(40) NOT NULL DEFAULT '',
    notes VARCHAR(255) NOT NULL DEFAULT '',
    stamps INT NOT NULL DEFAULT 0,
    banked_rewards INT NOT NULL DEFAULT 0,
    total_visits INT NOT NULL DEFAULT 0,
    rewards_redeemed INT NOT NULL DEFAULT 0,
    device_hint VARCHAR(40) NOT NULL DEFAULT 'جوال',
    auth_token VARCHAR(64) NOT NULL,
    apple_wallet_added TINYINT(1) NOT NULL DEFAULT 0,
    google_wallet_added TINYINT(1) NOT NULL DEFAULT 0,
    home_branch_id INT NULL,
    last_branch_id INT NULL,
    last_visit_at DATETIME NULL,
    updated_at_ms BIGINT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_customers_phone (phone),
    INDEX idx_customers_last_visit (last_visit_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS daily_scans (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    customer_id VARCHAR(24) NOT NULL,
    visit_day DATE NOT NULL,
    branch_id INT NULL,
    cashier_id INT NULL,
    source VARCHAR(32) NOT NULL DEFAULT 'stand',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_customer_day (customer_id, visit_day),
    INDEX idx_daily_day (visit_day),
    INDEX idx_daily_branch (branch_id),
    CONSTRAINT fk_daily_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS audit_logs (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    action VARCHAR(40) NOT NULL,
    actor_user_id INT NULL,
    actor_name VARCHAR(120) NOT NULL DEFAULT '',
    branch_id INT NULL,
    branch_name VARCHAR(120) NOT NULL DEFAULT '',
    customer_id VARCHAR(24) NULL,
    stamps_after INT NULL,
    details_json TEXT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_audit_created (created_at),
    INDEX idx_audit_actor (actor_user_id),
    INDEX idx_audit_branch (branch_id),
    INDEX idx_audit_action (action)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS apple_devices (
    device_id VARCHAR(120) NOT NULL,
    serial VARCHAR(24) NOT NULL,
    pass_type_id VARCHAR(120) NOT NULL,
    push_token VARCHAR(255) NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    PRIMARY KEY (device_id, serial),
    INDEX idx_apple_serial (serial)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // Phones that asked for notifications. Not in the backups: each phone signs up again when its card is opened.
  `CREATE TABLE IF NOT EXISTS web_push (
    endpoint_hash CHAR(64) PRIMARY KEY,
    customer_id VARCHAR(24) NOT NULL,
    endpoint TEXT NOT NULL,
    p256dh VARCHAR(100) NOT NULL,
    auth VARCHAR(40) NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    INDEX idx_push_customer (customer_id),
    CONSTRAINT fk_push_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS absence_reminders (
    customer_id VARCHAR(24) PRIMARY KEY,
    sent_at_ms BIGINT NOT NULL,
    CONSTRAINT fk_reminder_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

// ---------------------------------------------------------------------------
// Unified Store Factory (MySQL in production, JSON fallback locally)
// ---------------------------------------------------------------------------
function hasMysqlEnv() {
  return Boolean(
    (process.env.MYSQL_HOST || process.env.DB_HOST) &&
    (process.env.MYSQL_USER || process.env.DB_USER) &&
    (process.env.MYSQL_DATABASE || process.env.DB_NAME)
  );
}

const MAX_PHONES_PER_CARD = 5;
const pushHash = (endpoint) => crypto.createHash('sha256').update(endpoint).digest('hex');

const BACKUP_TABLES = ['settings', 'branches', 'staff_users', 'customers', 'daily_scans', 'audit_logs', 'apple_devices'];

// "AF-1001" or a whole phone number, as opposed to part of one
function isFullIdentifier(term) {
  return /^AF-\d+$/i.test(term) || /^\+?\d{8,15}$/.test(term);
}

function createMysqlAdapter() {
  const mysql = require('mysql2/promise');
  const pool = mysql.createPool({
    host: process.env.MYSQL_HOST || process.env.DB_HOST,
    port: Number(process.env.MYSQL_PORT || process.env.DB_PORT || 3306),
    user: process.env.MYSQL_USER || process.env.DB_USER,
    password: process.env.MYSQL_PASSWORD || process.env.DB_PASSWORD || '',
    database: process.env.MYSQL_DATABASE || process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    charset: 'utf8mb4',
    dateStrings: true,
  });

  // DATETIME columns hold the database server's own local time. dbOffsetMin is its distance from UTC, so
  // times reach the phones as real instants and "today" follows the restaurant's clock, not the server's.
  let dbOffsetMin = 0;
  const DB_OFFSET_SQL = 'TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), NOW())';
  async function refreshDbOffset() {
    const [[row]] = await pool.query(`SELECT ${DB_OFFSET_SQL} AS m`);
    dbOffsetMin = Number(row.m) || 0;
  }
  const toIso = (v) => (v ? new Date(Date.parse(`${String(v).replace(' ', 'T')}Z`) - dbOffsetMin * 60000).toISOString() : null);
  const toDbTime = (v) => new Date((v ? new Date(v).getTime() : Date.now()) + dbOffsetMin * 60000).toISOString().slice(0, 19).replace('T', ' ');

  // A branch sees the customers who joined or were served there, and cards that never recorded a branch.
  const BRANCH_SCOPE_SQL = `(c.home_branch_id = ? OR c.last_branch_id = ? OR (c.home_branch_id IS NULL AND c.last_branch_id IS NULL)
    OR EXISTS (SELECT 1 FROM daily_scans d WHERE d.customer_id = c.id AND d.branch_id = ?))`;
  const branchScopeParams = (branchId) => [Number(branchId), Number(branchId), Number(branchId)];

  function mapBranch(r) {
    return {
      id: r.id,
      name: r.name,
      city: r.city || '',
      address: r.address || '',
      latitude: r.latitude !== null ? Number(r.latitude) : null,
      longitude: r.longitude !== null ? Number(r.longitude) : null,
      proximityMessage: r.proximity_message || '',
      isActive: Boolean(r.is_active),
      createdAt: r.created_at,
    };
  }

  function mapStaff(r) {
    let perms = {};
    try { perms = JSON.parse(r.permissions_json || '{}'); } catch {}
    return {
      id: r.id,
      username: r.username,
      fullName: r.full_name,
      role: r.role,
      branchId: r.branch_id || null,
      branchName: r.branch_name || '',
      pinHash: r.pin_hash,
      pinSalt: r.pin_salt,
      permissions: normalizePermissions(r.role, perms),
      isActive: Boolean(r.is_active),
      lastLoginAt: toIso(r.last_login_at),
      createdAt: toIso(r.created_at),
    };
  }

  function mapCustomer(r) {
    return {
      id: r.id,
      name: r.name || '',
      phone: r.phone || '',
      notes: r.notes || '',
      stamps: Number(r.stamps) || 0,
      bankedRewards: Number(r.banked_rewards) || 0,
      totalVisits: Number(r.total_visits) || 0,
      rewardsRedeemed: Number(r.rewards_redeemed) || 0,
      deviceHint: r.device_hint || 'جوال',
      authToken: r.auth_token,
      appleWalletAdded: Boolean(r.apple_wallet_added),
      googleWalletAdded: Boolean(r.google_wallet_added),
      homeBranchId: r.home_branch_id || null,
      lastBranchId: r.last_branch_id || null,
      lastVisitAt: toIso(r.last_visit_at),
      updatedAt: Number(r.updated_at_ms) || Date.now(),
      createdAt: toIso(r.created_at),
    };
  }

  async function init() {
    for (const ddl of MYSQL_SCHEMA_STATEMENTS) {
      await pool.query(ddl);
    }
    await refreshDbOffset();
    setInterval(() => refreshDbOffset().catch(() => {}), 10 * 60000).unref(); // follows daylight saving
    // Seed settings
    const [existingSettings] = await pool.query('SELECT setting_key, setting_value FROM settings');
    const existingKeys = new Set(existingSettings.map((r) => r.setting_key));
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      if (!existingKeys.has(k)) {
        let value = v;
        if (k === 'legacyCardCutoff') {
          const next = existingSettings.find((r) => r.setting_key === 'nextCardNumber');
          if (next) value = Number(JSON.parse(next.setting_value)) || 0;
        }
        await pool.query('INSERT INTO settings (setting_key, setting_value) VALUES (?, ?)', [k, JSON.stringify(value)]);
      }
    }
    // Seed default branch if empty
    const [[{ cnt: branchCnt }]] = await pool.query('SELECT COUNT(*) AS cnt FROM branches');
    let defaultBranchId = 1;
    if (branchCnt === 0) {
      const [res] = await pool.query(
        'INSERT INTO branches (name, city, address, proximity_message, is_active) VALUES (?, ?, ?, ?, 1)',
        ['الفرع الرئيسي — عافيتوز', '', '', 'أنت بالقرب من مطعم عافيتوز! تفضّل واجمع ختمك اليوم']
      );
      defaultBranchId = res.insertId;
    } else {
      const [firstB] = await pool.query('SELECT id FROM branches ORDER BY id ASC LIMIT 1');
      defaultBranchId = firstB[0].id;
    }
    // Seed default admin & cashier1 if staff_users is empty
    const [[{ cnt: staffCnt }]] = await pool.query('SELECT COUNT(*) AS cnt FROM staff_users');
    if (staffCnt === 0) {
      const adminPin = resolveSeedPin('admin', process.env.ADMIN_PIN);
      const adminCred = makeCredentials(adminPin);
      await pool.query(
        `INSERT INTO staff_users (username, full_name, role, branch_id, pin_hash, pin_salt, permissions_json, is_active)
         VALUES (?, ?, 'admin', ?, ?, ?, ?, 1)`,
        ['admin', 'المدير العام', defaultBranchId, adminCred.pinHash, adminCred.pinSalt, JSON.stringify(DEFAULT_PERMISSIONS.admin)]
      );
      const cashierPin = resolveSeedPin('cashier1', process.env.CASHIER_PIN);
      const cashierCred = makeCredentials(cashierPin);
      await pool.query(
        `INSERT INTO staff_users (username, full_name, role, branch_id, pin_hash, pin_salt, permissions_json, is_active)
         VALUES (?, ?, 'cashier', ?, ?, ?, ?, 1)`,
        ['cashier1', 'كاشير الفرع الرئيسي', defaultBranchId, cashierCred.pinHash, cashierCred.pinSalt, JSON.stringify(DEFAULT_PERMISSIONS.cashier)]
      );
    }
  }

  return {
    engine: 'mysql',
    init,

    async getSettings() {
      const [rows] = await pool.query('SELECT setting_key, setting_value FROM settings');
      const out = { ...DEFAULT_SETTINGS };
      for (const r of rows) {
        try { out[r.setting_key] = JSON.parse(r.setting_value); } catch { out[r.setting_key] = r.setting_value; }
      }
      return out;
    },

    async updateSettings(patch) {
      for (const [k, v] of Object.entries(patch)) {
        if (!(k in DEFAULT_SETTINGS)) continue;
        await pool.query(
          'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
          [k, JSON.stringify(v)]
        );
      }
      return this.getSettings();
    },

    async listBranches({ activeOnly = false } = {}) {
      const sql = activeOnly
        ? 'SELECT * FROM branches WHERE is_active = 1 ORDER BY id ASC'
        : 'SELECT * FROM branches ORDER BY id ASC';
      const [rows] = await pool.query(sql);
      return rows.map(mapBranch);
    },

    async getBranch(id) {
      if (!id) return null;
      const [rows] = await pool.query('SELECT * FROM branches WHERE id = ?', [Number(id)]);
      return rows[0] ? mapBranch(rows[0]) : null;
    },

    async createBranch(data) {
      const [res] = await pool.query(
        `INSERT INTO branches (name, city, address, latitude, longitude, proximity_message, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          String(data.name || '').trim(),
          String(data.city || '').trim(),
          String(data.address || '').trim(),
          data.latitude !== '' && data.latitude !== null && data.latitude !== undefined ? Number(data.latitude) : null,
          data.longitude !== '' && data.longitude !== null && data.longitude !== undefined ? Number(data.longitude) : null,
          String(data.proximityMessage || '').trim() || `أنت بالقرب من مطعم عافيتوز (${String(data.name || '').trim()})! تفضّل واجمع ختمك اليوم`,
          data.isActive === false ? 0 : 1,
        ]
      );
      return this.getBranch(res.insertId);
    },

    async updateBranch(id, data) {
      const existing = await this.getBranch(id);
      if (!existing) return null;
      const next = {
        name: data.name !== undefined ? String(data.name).trim() : existing.name,
        city: data.city !== undefined ? String(data.city).trim() : existing.city,
        address: data.address !== undefined ? String(data.address).trim() : existing.address,
        latitude: data.latitude !== undefined ? (data.latitude === '' || data.latitude === null ? null : Number(data.latitude)) : existing.latitude,
        longitude: data.longitude !== undefined ? (data.longitude === '' || data.longitude === null ? null : Number(data.longitude)) : existing.longitude,
        proximityMessage: data.proximityMessage !== undefined ? String(data.proximityMessage).trim() : existing.proximityMessage,
        isActive: data.isActive !== undefined ? Boolean(data.isActive) : existing.isActive,
      };
      await pool.query(
        `UPDATE branches SET name=?, city=?, address=?, latitude=?, longitude=?, proximity_message=?, is_active=? WHERE id=?`,
        [next.name, next.city, next.address, next.latitude, next.longitude, next.proximityMessage, next.isActive ? 1 : 0, Number(id)]
      );
      return this.getBranch(id);
    },

    async deleteBranch(id) {
      await pool.query('DELETE FROM branches WHERE id = ?', [Number(id)]);
      return true;
    },

    async listStaff({ branchId = null } = {}) {
      let sql = `SELECT u.*, b.name AS branch_name FROM staff_users u LEFT JOIN branches b ON b.id = u.branch_id`;
      const params = [];
      if (branchId) {
        sql += ' WHERE u.branch_id = ?';
        params.push(Number(branchId));
      }
      sql += ' ORDER BY FIELD(u.role, "admin", "branch_manager", "cashier"), u.id ASC';
      const [rows] = await pool.query(sql, params);
      return rows.map(mapStaff);
    },

    async getStaffById(id) {
      const [rows] = await pool.query(
        `SELECT u.*, b.name AS branch_name FROM staff_users u LEFT JOIN branches b ON b.id = u.branch_id WHERE u.id = ?`,
        [Number(id)]
      );
      return rows[0] ? mapStaff(rows[0]) : null;
    },

    async getStaffByUsername(username) {
      const [rows] = await pool.query(
        `SELECT u.*, b.name AS branch_name FROM staff_users u LEFT JOIN branches b ON b.id = u.branch_id WHERE LOWER(u.username) = LOWER(?)`,
        [String(username || '').trim()]
      );
      return rows[0] ? mapStaff(rows[0]) : null;
    },

    async createStaff(data) {
      const role = ['admin', 'branch_manager', 'cashier'].includes(data.role) ? data.role : 'cashier';
      const perms = normalizePermissions(role, data.permissions);
      const cred = makeCredentials(String(data.pin).trim());
      const [res] = await pool.query(
        `INSERT INTO staff_users (username, full_name, role, branch_id, pin_hash, pin_salt, permissions_json, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          String(data.username || '').trim().toLowerCase(),
          String(data.fullName || '').trim(),
          role,
          data.branchId ? Number(data.branchId) : null,
          cred.pinHash,
          cred.pinSalt,
          JSON.stringify(perms),
          data.isActive === false ? 0 : 1,
        ]
      );
      return this.getStaffById(res.insertId);
    },

    async updateStaff(id, data, { keepSessionId = '' } = {}) {
      const existing = await this.getStaffById(id);
      if (!existing) return null;
      const role = ['admin', 'branch_manager', 'cashier'].includes(data.role) ? data.role : existing.role;
      const perms = data.permissions ? normalizePermissions(role, data.permissions) : normalizePermissions(role, existing.permissions);
      let pinHash = existing.pinHash;
      let pinSalt = existing.pinSalt;
      const pinChanged = Boolean(data.pin && String(data.pin).trim());
      if (pinChanged) {
        const cred = makeCredentials(String(data.pin).trim());
        pinHash = cred.pinHash;
        pinSalt = cred.pinSalt;
      }
      await pool.query(
        `UPDATE staff_users SET full_name=?, role=?, branch_id=?, pin_hash=?, pin_salt=?, permissions_json=?, is_active=? WHERE id=?`,
        [
          data.fullName !== undefined ? String(data.fullName).trim() : existing.fullName,
          role,
          data.branchId !== undefined ? (data.branchId ? Number(data.branchId) : null) : existing.branchId,
          pinHash,
          pinSalt,
          JSON.stringify(perms),
          data.isActive !== undefined ? (data.isActive ? 1 : 0) : (existing.isActive ? 1 : 0),
          Number(id),
        ]
      );
      if (data.isActive === false) await this.deleteUserSessions(id);
      else if (pinChanged) await this.deleteUserSessions(id, keepSessionId);
      return this.getStaffById(id);
    },

    async setStaffPin(id, pin) {
      const cred = makeCredentials(String(pin).trim());
      await pool.query('UPDATE staff_users SET pin_hash=?, pin_salt=? WHERE id=?', [cred.pinHash, cred.pinSalt, Number(id)]);
    },

    async deleteUserSessions(userId, exceptSid = '') {
      await pool.query('DELETE FROM sessions WHERE user_id = ? AND id <> ?', [Number(userId), exceptSid]);
    },

    async deleteStaff(id) {
      await pool.query('DELETE FROM staff_users WHERE id = ?', [Number(id)]);
      return true;
    },

    async touchStaffLogin(id) {
      await pool.query('UPDATE staff_users SET last_login_at = NOW() WHERE id = ?', [Number(id)]);
    },

    async createSession(userId, ttlMs) {
      const sid = crypto.randomBytes(24).toString('base64url');
      const expiresAt = Date.now() + ttlMs;
      await pool.query('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', [sid, Number(userId), expiresAt]);
      await pool.query('DELETE FROM sessions WHERE expires_at < ?', [Date.now()]);
      return sid;
    },

    async getSessionUser(sid) {
      if (!sid) return null;
      const [rows] = await pool.query(
        `SELECT u.*, b.name AS branch_name, s.expires_at
         FROM sessions s
         JOIN staff_users u ON u.id = s.user_id
         LEFT JOIN branches b ON b.id = u.branch_id
         WHERE s.id = ?`,
        [sid]
      );
      if (!rows[0]) return null;
      if (Number(rows[0].expires_at) <= Date.now() || !rows[0].is_active) {
        await pool.query('DELETE FROM sessions WHERE id = ?', [sid]);
        return null;
      }
      return mapStaff(rows[0]);
    },

    async deleteSession(sid) {
      if (sid) await pool.query('DELETE FROM sessions WHERE id = ?', [sid]);
    },

    async getCustomer(id) {
      if (!id) return null;
      const [rows] = await pool.query('SELECT * FROM customers WHERE id = ?', [String(id).trim().toUpperCase()]);
      return rows[0] ? mapCustomer(rows[0]) : null;
    },

    // branchId limits the list to that branch's customers. A full card number or phone still finds anyone,
    // because one card works in every branch.
    async listCustomers({ limit = 500, q = '', filter = '', branchId = null, stampsRequired = 8 } = {}) {
      const conds = [];
      const params = [];
      const term = String(q || '').trim();
      const scoped = [];
      if (branchId) { scoped.push(BRANCH_SCOPE_SQL); params.push(...branchScopeParams(branchId)); }
      if (term) {
        const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
        scoped.push('(c.id LIKE ? OR c.name LIKE ? OR c.phone LIKE ?)');
        params.push(like, like, like);
      }
      if (scoped.length) {
        const exact = branchId && isFullIdentifier(term);
        conds.push(exact ? `((${scoped.join(' AND ')}) OR c.id = ? OR c.phone = ?)` : scoped.join(' AND '));
        if (exact) params.push(term.toUpperCase(), term);
      }
      if (filter === 'ready') { conds.push('(c.stamps >= ? OR c.banked_rewards > 0)'); params.push(Number(stampsRequired)); }
      if (filter === 'unnamed') conds.push("TRIM(c.name) = ''");
      const [rows] = await pool.query(
        `SELECT c.* FROM customers c ${conds.length ? `WHERE ${conds.join(' AND ')}` : ''}
         ORDER BY c.last_visit_at DESC, c.created_at DESC LIMIT ?`,
        [...params, Number(limit)]
      );
      return rows.map(mapCustomer);
    },

    async isCustomerOfBranch(id, branchId) {
      const [rows] = await pool.query(`SELECT 1 FROM customers c WHERE c.id = ? AND ${BRANCH_SCOPE_SQL}`, [String(id).toUpperCase(), ...branchScopeParams(branchId)]);
      return rows.length > 0;
    },

    async createCustomer({ name = '', phone = '', notes = '', deviceHint = 'جوال', initialStamps = 0, branchId = null } = {}) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const [sRows] = await conn.query('SELECT setting_value FROM settings WHERE setting_key = "nextCardNumber" FOR UPDATE');
        const nextNum = sRows[0] ? Number(JSON.parse(sRows[0].setting_value)) : 1001;
        await conn.query(
          'INSERT INTO settings (setting_key, setting_value) VALUES ("nextCardNumber", ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
          [JSON.stringify(nextNum + 1)]
        );
        const id = `AF-${nextNum}`;
        const authToken = crypto.randomBytes(16).toString('hex');
        const nowMs = Date.now();
        await conn.query(
          `INSERT INTO customers (id, name, phone, notes, stamps, banked_rewards, total_visits, rewards_redeemed, device_hint, auth_token, home_branch_id, last_branch_id, last_visit_at, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?, NOW(), ?)`,
          [id, String(name).trim(), String(phone).trim(), String(notes).trim(), initialStamps, initialStamps > 0 ? 1 : 0, deviceHint, authToken, branchId || null, branchId || null, nowMs]
        );
        await conn.commit();
        return this.getCustomer(id);
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
    },

    // The only way to change a card. The row stays locked from reading to saving, so two staff acting at the
    // same moment are applied one after the other. fn edits the customer in place; returning false cancels.
    // daily also records the visit in the same transaction and stops if that day is already recorded.
    async mutateCustomer(id, fn, { daily = null } = {}) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const [rows] = await conn.query('SELECT * FROM customers WHERE id = ? FOR UPDATE', [String(id).trim().toUpperCase()]);
        if (!rows[0]) {
          await conn.rollback();
          return { customer: null, saved: false };
        }
        const before = mapCustomer(rows[0]);
        if (daily) {
          const [ins] = await conn.query(
            'INSERT IGNORE INTO daily_scans (customer_id, visit_day, branch_id, cashier_id, source) VALUES (?, ?, ?, ?, ?)',
            [before.id, daily.visitDay, daily.branchId || null, daily.cashierId || null, daily.source || 'stand']
          );
          if (!ins.affectedRows) {
            await conn.rollback();
            return { customer: before, saved: false, duplicate: true };
          }
        }
        const c = { ...before };
        if (fn(c) === false) {
          await conn.rollback();
          return { customer: before, saved: false };
        }
        c.updatedAt = Date.now();
        await conn.query(
          `UPDATE customers SET name=?, phone=?, notes=?, stamps=?, banked_rewards=?, total_visits=?, rewards_redeemed=?,
           device_hint=?, apple_wallet_added=?, google_wallet_added=?, last_branch_id=?, last_visit_at=?, updated_at_ms=?
           WHERE id=?`,
          [
            c.name || '',
            c.phone || '',
            c.notes || '',
            Number(c.stamps) || 0,
            Number(c.bankedRewards) || 0,
            Number(c.totalVisits) || 0,
            Number(c.rewardsRedeemed) || 0,
            c.deviceHint || 'جوال',
            c.appleWalletAdded ? 1 : 0,
            c.googleWalletAdded ? 1 : 0,
            c.lastBranchId || null,
            toDbTime(c.lastVisitAt),
            c.updatedAt,
            c.id,
          ]
        );
        await conn.commit();
        return { customer: c, saved: true };
      } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
      } finally {
        conn.release();
      }
    },

    async deleteCustomer(id) {
      await pool.query('DELETE FROM customers WHERE id = ?', [String(id).trim().toUpperCase()]);
      return true;
    },

    async hasScannedToday(customerId, visitDay) {
      if (!customerId) return false;
      const [rows] = await pool.query(
        'SELECT id FROM daily_scans WHERE customer_id = ? AND visit_day = ? LIMIT 1',
        [String(customerId).toUpperCase(), visitDay]
      );
      return rows.length > 0;
    },

    async recordDailyScan(customerId, visitDay, { branchId = null, cashierId = null, source = 'stand' } = {}) {
      try {
        await pool.query(
          'INSERT INTO daily_scans (customer_id, visit_day, branch_id, cashier_id, source) VALUES (?, ?, ?, ?, ?)',
          [String(customerId).toUpperCase(), visitDay, branchId || null, cashierId || null, source]
        );
        return { recorded: true };
      } catch (err) {
        if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
          return { recorded: false, duplicate: true };
        }
        throw err;
      }
    },

    async addAuditLog({ action, actorUserId = null, actorName = '', branchId = null, branchName = '', customerId = null, stampsAfter = null, details = null }) {
      await pool.query(
        `INSERT INTO audit_logs (action, actor_user_id, actor_name, branch_id, branch_name, customer_id, stamps_after, details_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [action, actorUserId, actorName, branchId, branchName, customerId, stampsAfter, details ? JSON.stringify(details) : null]
      );
    },

    async listAuditLogs({ branchId = null, actorUserId = null, action = '', limit = 120 } = {}) {
      const conds = [];
      const params = [];
      if (branchId) { conds.push('branch_id = ?'); params.push(Number(branchId)); }
      if (actorUserId) { conds.push('actor_user_id = ?'); params.push(Number(actorUserId)); }
      if (action) { conds.push('action = ?'); params.push(action); }
      const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
      const [rows] = await pool.query(
        `SELECT * FROM audit_logs ${where} ORDER BY id DESC LIMIT ?`,
        [...params, Number(limit)]
      );
      return rows.map((r) => ({
        id: r.id,
        action: r.action,
        actorUserId: r.actor_user_id,
        actorName: r.actor_name,
        branchId: r.branch_id,
        branchName: r.branch_name,
        customerId: r.customer_id,
        stampsAfter: r.stamps_after,
        details: r.details_json ? JSON.parse(r.details_json) : null,
        createdAt: toIso(r.created_at),
      }));
    },

    async registerAppleDevice({ deviceId, passTypeId, serial, pushToken }) {
      const [existing] = await pool.query(
        'SELECT device_id FROM apple_devices WHERE device_id = ? AND serial = ?',
        [deviceId, serial]
      );
      await pool.query(
        `INSERT INTO apple_devices (device_id, serial, pass_type_id, push_token, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE push_token = VALUES(push_token), pass_type_id = VALUES(pass_type_id), updated_at_ms = VALUES(updated_at_ms)`,
        [deviceId, serial, passTypeId, pushToken, Date.now()]
      );
      await pool.query('UPDATE customers SET apple_wallet_added = 1 WHERE id = ?', [serial]);
      return { alreadyRegistered: existing.length > 0 };
    },

    async unregisterAppleDevice(deviceId, serial) {
      await pool.query('DELETE FROM apple_devices WHERE device_id = ? AND serial = ?', [deviceId, serial]);
    },

    async listUpdatedSerialsForDevice(deviceId, passTypeId, sinceMs = 0) {
      const [rows] = await pool.query(
        `SELECT c.id, c.updated_at_ms
         FROM apple_devices d
         JOIN customers c ON c.id = d.serial
         WHERE d.device_id = ? AND d.pass_type_id = ? AND (? = 0 OR c.updated_at_ms > ?)`,
        [deviceId, passTypeId, Number(sinceMs), Number(sinceMs)]
      );
      return rows.map((r) => ({ id: r.id, updatedAt: Number(r.updated_at_ms) }));
    },

    async getPushTokensForSerial(serial) {
      const [rows] = await pool.query('SELECT push_token FROM apple_devices WHERE serial = ?', [serial]);
      return rows.map((r) => r.push_token).filter(Boolean);
    },

    async getAllApplePushTokens() {
      const [rows] = await pool.query('SELECT DISTINCT push_token FROM apple_devices');
      return rows.map((r) => r.push_token).filter(Boolean);
    },

    async saveWebPush({ customerId, endpoint, p256dh, auth }) {
      const hash = pushHash(endpoint);
      const [[known]] = await pool.query('SELECT customer_id FROM web_push WHERE endpoint_hash = ?', [hash]);
      await pool.query(
        `INSERT INTO web_push (endpoint_hash, customer_id, endpoint, p256dh, auth, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE customer_id = VALUES(customer_id), p256dh = VALUES(p256dh), auth = VALUES(auth), updated_at_ms = VALUES(updated_at_ms)`,
        [hash, customerId, endpoint, p256dh, auth, Date.now()]
      );
      const [rows] = await pool.query('SELECT endpoint_hash FROM web_push WHERE customer_id = ? ORDER BY updated_at_ms DESC', [customerId]);
      const extra = rows.slice(MAX_PHONES_PER_CARD).map((r) => r.endpoint_hash);
      if (extra.length) await pool.query('DELETE FROM web_push WHERE endpoint_hash IN (?)', [extra]);
      return { isNew: !known || known.customer_id !== customerId };
    },
    async removeWebPush(endpoint) {
      await pool.query('DELETE FROM web_push WHERE endpoint_hash = ?', [pushHash(endpoint)]);
    },
    async listWebPush(customerId = null) {
      const [rows] = await pool.query(
        `SELECT customer_id, endpoint, p256dh, auth FROM web_push ${customerId ? 'WHERE customer_id = ?' : ''}`,
        customerId ? [customerId] : []
      );
      return rows.map((r) => ({ customerId: r.customer_id, endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth }));
    },
    async listReminders() {
      const [rows] = await pool.query('SELECT customer_id, sent_at_ms FROM absence_reminders');
      return new Map(rows.map((r) => [r.customer_id, Number(r.sent_at_ms)]));
    },
    async markReminded(customerId) {
      await pool.query(
        'INSERT INTO absence_reminders (customer_id, sent_at_ms) VALUES (?, ?) ON DUPLICATE KEY UPDATE sent_at_ms = VALUES(sent_at_ms)',
        [customerId, Date.now()]
      );
    },

    async bumpAllCustomersUpdatedAt() {
      await pool.query('UPDATE customers SET updated_at_ms = ?', [Date.now()]);
    },

    // Everything needed to rebuild the shop's data. Sign-in sessions are left out on purpose.
    async exportAll() {
      const conn = await pool.getConnection();
      try {
        await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');
        const tables = {};
        for (const t of BACKUP_TABLES) [tables[t]] = await conn.query(`SELECT * FROM ${t}`);
        await conn.commit();
        return { tables };
      } finally {
        conn.release();
      }
    },

    async importAll({ tables }) {
      for (const t of BACKUP_TABLES) if (!Array.isArray(tables && tables[t])) throw new Error(`النسخة ناقصة: ${t}`);
      if (!tables.staff_users.some((u) => u.role === 'admin')) throw new Error('النسخة لا تحتوي على حساب مدير');
      const conn = await pool.getConnection();
      try {
        await conn.query('SET FOREIGN_KEY_CHECKS = 0');
        await conn.beginTransaction();
        await conn.query('DELETE FROM sessions');
        for (const t of [...BACKUP_TABLES].reverse()) await conn.query(`DELETE FROM ${t}`);
        for (const t of BACKUP_TABLES) {
          const rows = tables[t];
          if (!rows.length) continue;
          const cols = Object.keys(rows[0]);
          for (let i = 0; i < rows.length; i += 500) {
            await conn.query('INSERT INTO ?? (??) VALUES ?', [t, cols, rows.slice(i, i + 500).map((r) => cols.map((k) => r[k]))]);
          }
        }
        await conn.commit();
      } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
      } finally {
        await conn.query('SET FOREIGN_KEY_CHECKS = 1').catch(() => {});
        conn.release();
      }
    },

    async close() { await pool.end(); },

    async getAnalytics({ branchId = null, todayKey, stampsRequired = 8, statsOnly = false } = {}) {
      const bFilter = branchId ? 'AND branch_id = ?' : '';
      const bParams = branchId ? [Number(branchId)] : [];
      const localDay = (col) => `DATE(DATE_ADD(${col}, INTERVAL (${tzMinutes} - ${DB_OFFSET_SQL}) MINUTE))`;
      const tzMinutes = Math.round((Number((await this.getSettings()).timezoneOffsetHours) || 0) * 60);

      const [[custStats]] = await pool.query(
        `SELECT COUNT(*) AS totalCustomers,
                SUM(CASE WHEN stamps >= ? OR banked_rewards > 0 THEN 1 ELSE 0 END) AS readyForReward,
                COALESCE(SUM(rewards_redeemed), 0) AS totalRewardsRedeemed
         FROM customers c ${branchId ? `WHERE ${BRANCH_SCOPE_SQL}` : ''}`,
        [Number(stampsRequired), ...(branchId ? branchScopeParams(branchId) : [])]
      );
      const [[todayStats]] = await pool.query(
        `SELECT COUNT(*) AS stampsToday
         FROM audit_logs
         WHERE action IN ('stand_stamp', 'stand_approved', 'manual_stamp')
           AND ${localDay('created_at')} = ? ${bFilter}`,
        [todayKey, ...bParams]
      );

      const stats = {
        totalCustomers: Number(custStats.totalCustomers) || 0,
        readyForReward: Number(custStats.readyForReward) || 0,
        totalRewardsRedeemed: Number(custStats.totalRewardsRedeemed) || 0,
        stampsToday: Number(todayStats.stampsToday) || 0,
      };
      if (statsOnly) return { stats };

      // Per-branch breakdown
      const [branchPerf] = await pool.query(
        `SELECT b.id, b.name, b.city, b.is_active,
                (SELECT COUNT(*) FROM staff_users s WHERE s.branch_id = b.id AND s.is_active = 1 AND s.role != 'admin') AS activeCashiers,
                SUM(CASE WHEN a.action IN ('stand_stamp','stand_approved','manual_stamp') AND ${localDay('a.created_at')} = ? THEN 1 ELSE 0 END) AS stampsToday,
                SUM(CASE WHEN a.action IN ('stand_stamp','stand_approved','manual_stamp') THEN 1 ELSE 0 END) AS totalStamps,
                SUM(CASE WHEN a.action = 'redeem' THEN 1 ELSE 0 END) AS totalRedeemed
         FROM branches b
         LEFT JOIN audit_logs a ON a.branch_id = b.id
         ${branchId ? 'WHERE b.id = ?' : ''}
         GROUP BY b.id
         ORDER BY b.id ASC`,
        branchId ? [todayKey, Number(branchId)] : [todayKey]
      );

      // Per-cashier monitoring breakdown
      const [cashierPerf] = await pool.query(
        `SELECT u.id, u.username, u.full_name, u.role, u.branch_id, b.name AS branch_name, u.is_active, u.last_login_at,
                SUM(CASE WHEN a.action IN ('stand_approved','stand_stamp','manual_stamp') AND ${localDay('a.created_at')} = ? THEN 1 ELSE 0 END) AS stampsToday,
                SUM(CASE WHEN a.action IN ('stand_approved','stand_stamp') THEN 1 ELSE 0 END) AS approvedScans,
                SUM(CASE WHEN a.action = 'manual_stamp' THEN 1 ELSE 0 END) AS manualStamps,
                SUM(CASE WHEN a.action = 'redeem' THEN 1 ELSE 0 END) AS rewardsRedeemed,
                MAX(a.created_at) AS lastActionAt
         FROM staff_users u
         LEFT JOIN branches b ON b.id = u.branch_id
         LEFT JOIN audit_logs a ON a.actor_user_id = u.id
         ${branchId ? 'WHERE u.branch_id = ?' : ''}
         GROUP BY u.id
         ORDER BY stampsToday DESC, u.id ASC`,
        branchId ? [todayKey, Number(branchId)] : [todayKey]
      );

      return {
        stats,
        branchPerformance: branchPerf.map((r) => ({
          id: r.id,
          name: r.name,
          city: r.city,
          isActive: Boolean(r.is_active),
          activeCashiers: Number(r.activeCashiers) || 0,
          stampsToday: Number(r.stampsToday) || 0,
          totalStamps: Number(r.totalStamps) || 0,
          totalRedeemed: Number(r.totalRedeemed) || 0,
        })),
        cashierPerformance: cashierPerf.map((r) => ({
          id: r.id,
          username: r.username,
          fullName: r.full_name,
          role: r.role,
          branchId: r.branch_id,
          branchName: r.branch_name || 'جميع الفروع',
          isActive: Boolean(r.is_active),
          lastLoginAt: toIso(r.last_login_at),
          stampsToday: Number(r.stampsToday) || 0,
          approvedScans: Number(r.approvedScans) || 0,
          manualStamps: Number(r.manualStamps) || 0,
          rewardsRedeemed: Number(r.rewardsRedeemed) || 0,
          lastActionAt: toIso(r.lastActionAt),
        })),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Local JSON Fallback Adapter (same exact async API when MYSQL_HOST is unset)
// ---------------------------------------------------------------------------
function createJsonFallbackAdapter() {
  let state = null;

  function save() {
    const tmp = `${JSON_DB_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, JSON_DB_PATH);
  }

  function loadOrSeed() {
    if (fs.existsSync(JSON_DB_PATH)) {
      try {
        state = JSON.parse(fs.readFileSync(JSON_DB_PATH, 'utf8'));
        const stored = state.settings || {};
        const needsCutoff = stored.legacyCardCutoff === undefined;
        state.settings = { ...DEFAULT_SETTINGS, ...stored };
        if (needsCutoff) state.settings.legacyCardCutoff = Number(state.settings.nextCardNumber) || 0;
        state.branches = state.branches || [];
        state.staff = state.staff || [];
        state.sessions = state.sessions || {};
        state.customers = state.customers || {};
        state.dailyScans = state.dailyScans || {};
        state.auditLogs = state.auditLogs || [];
        state.appleDevices = state.appleDevices || {};
        state.webPush = state.webPush || {};
        state.reminders = state.reminders || {};
        if (needsCutoff) save();
        return;
      } catch {}
    }

    const adminPin = resolveSeedPin('admin', process.env.ADMIN_PIN);
    const cashierPin = resolveSeedPin('cashier1', process.env.CASHIER_PIN);
    const adminCred = makeCredentials(adminPin);
    const cashierCred = makeCredentials(cashierPin);
    const nowIso = new Date().toISOString();

    state = {
      settings: { ...DEFAULT_SETTINGS },
      nextBranchId: 2,
      nextStaffId: 3,
      nextAuditId: 1,
      branches: [
        {
          id: 1,
          name: 'الفرع الرئيسي — عافيتوز',
          city: '',
          address: '',
          latitude: null,
          longitude: null,
          proximityMessage: 'أنت بالقرب من مطعم عافيتوز! تفضّل واجمع ختمك اليوم',
          isActive: true,
          createdAt: nowIso,
        },
      ],
      staff: [
        {
          id: 1,
          username: 'admin',
          fullName: 'المدير العام',
          role: 'admin',
          branchId: 1,
          pinHash: adminCred.pinHash,
          pinSalt: adminCred.pinSalt,
          permissions: { ...DEFAULT_PERMISSIONS.admin },
          isActive: true,
          lastLoginAt: null,
          createdAt: nowIso,
        },
        {
          id: 2,
          username: 'cashier1',
          fullName: 'كاشير الفرع الرئيسي',
          role: 'cashier',
          branchId: 1,
          pinHash: cashierCred.pinHash,
          pinSalt: cashierCred.pinSalt,
          permissions: { ...DEFAULT_PERMISSIONS.cashier },
          isActive: true,
          lastLoginAt: null,
          createdAt: nowIso,
        },
      ],
      sessions: {},
      customers: {},
      dailyScans: {}, // `${customerId}:${visitDay}` -> record
      auditLogs: [],
      appleDevices: {},
      webPush: {},
      reminders: {},
    };
    save();
  }

  function inBranch(c, branchId) {
    const b = Number(branchId);
    if (c.homeBranchId === b || c.lastBranchId === b || (!c.homeBranchId && !c.lastBranchId)) return true;
    return Object.values(state.dailyScans).some((d) => d.customerId === c.id && d.branchId === b);
  }

  function enrichStaff(u) {
    if (!u) return null;
    const b = state.branches.find((x) => x.id === u.branchId);
    return {
      ...u,
      branchName: b ? b.name : '',
      permissions: normalizePermissions(u.role, u.permissions),
    };
  }

  return {
    engine: 'json_fallback',
    async init() { loadOrSeed(); },

    async getSettings() { return { ...state.settings }; },
    async updateSettings(patch) {
      for (const [k, v] of Object.entries(patch)) {
        if (k in DEFAULT_SETTINGS) state.settings[k] = v;
      }
      save();
      return { ...state.settings };
    },

    async listBranches({ activeOnly = false } = {}) {
      return state.branches.filter((b) => !activeOnly || b.isActive).map((b) => ({ ...b }));
    },
    async getBranch(id) {
      const b = state.branches.find((x) => x.id === Number(id));
      return b ? { ...b } : null;
    },
    async createBranch(data) {
      const b = {
        id: state.nextBranchId++,
        name: String(data.name || '').trim(),
        city: String(data.city || '').trim(),
        address: String(data.address || '').trim(),
        latitude: data.latitude !== '' && data.latitude !== null && data.latitude !== undefined ? Number(data.latitude) : null,
        longitude: data.longitude !== '' && data.longitude !== null && data.longitude !== undefined ? Number(data.longitude) : null,
        proximityMessage: String(data.proximityMessage || '').trim() || `أنت بالقرب من مطعم عافيتوز (${String(data.name || '').trim()})! تفضّل واجمع ختمك اليوم`,
        isActive: data.isActive !== false,
        createdAt: new Date().toISOString(),
      };
      state.branches.push(b);
      save();
      return { ...b };
    },
    async updateBranch(id, data) {
      const b = state.branches.find((x) => x.id === Number(id));
      if (!b) return null;
      if (data.name !== undefined) b.name = String(data.name).trim();
      if (data.city !== undefined) b.city = String(data.city).trim();
      if (data.address !== undefined) b.address = String(data.address).trim();
      if (data.latitude !== undefined) b.latitude = data.latitude === '' || data.latitude === null ? null : Number(data.latitude);
      if (data.longitude !== undefined) b.longitude = data.longitude === '' || data.longitude === null ? null : Number(data.longitude);
      if (data.proximityMessage !== undefined) b.proximityMessage = String(data.proximityMessage).trim();
      if (data.isActive !== undefined) b.isActive = Boolean(data.isActive);
      save();
      return { ...b };
    },
    async deleteBranch(id) {
      state.branches = state.branches.filter((x) => x.id !== Number(id));
      for (const u of state.staff) if (u.branchId === Number(id)) u.branchId = null;
      save();
      return true;
    },

    async listStaff({ branchId = null } = {}) {
      return state.staff
        .filter((u) => !branchId || u.branchId === Number(branchId))
        .map(enrichStaff);
    },
    async getStaffById(id) {
      return enrichStaff(state.staff.find((u) => u.id === Number(id)));
    },
    async getStaffByUsername(username) {
      const target = String(username || '').trim().toLowerCase();
      return enrichStaff(state.staff.find((u) => u.username.toLowerCase() === target));
    },
    async createStaff(data) {
      const uname = String(data.username || '').trim().toLowerCase();
      if (state.staff.some((u) => u.username.toLowerCase() === uname)) {
        const e = new Error('اسم المستخدم مستخدم بالفعل');
        e.code = 'ER_DUP_ENTRY';
        throw e;
      }
      const role = ['admin', 'branch_manager', 'cashier'].includes(data.role) ? data.role : 'cashier';
      const cred = makeCredentials(String(data.pin).trim());
      const u = {
        id: state.nextStaffId++,
        username: uname,
        fullName: String(data.fullName || '').trim(),
        role,
        branchId: data.branchId ? Number(data.branchId) : null,
        pinHash: cred.pinHash,
        pinSalt: cred.pinSalt,
        permissions: normalizePermissions(role, data.permissions),
        isActive: data.isActive !== false,
        lastLoginAt: null,
        createdAt: new Date().toISOString(),
      };
      state.staff.push(u);
      save();
      return enrichStaff(u);
    },
    async updateStaff(id, data, { keepSessionId = '' } = {}) {
      const u = state.staff.find((x) => x.id === Number(id));
      if (!u) return null;
      const role = ['admin', 'branch_manager', 'cashier'].includes(data.role) ? data.role : u.role;
      u.role = role;
      if (data.fullName !== undefined) u.fullName = String(data.fullName).trim();
      if (data.branchId !== undefined) u.branchId = data.branchId ? Number(data.branchId) : null;
      if (data.permissions) u.permissions = normalizePermissions(role, data.permissions);
      else u.permissions = normalizePermissions(role, u.permissions);
      const pinChanged = Boolean(data.pin && String(data.pin).trim());
      if (pinChanged) {
        const cred = makeCredentials(String(data.pin).trim());
        u.pinHash = cred.pinHash;
        u.pinSalt = cred.pinSalt;
      }
      if (data.isActive !== undefined) {
        u.isActive = Boolean(data.isActive);
      }
      save();
      if (!u.isActive) await this.deleteUserSessions(u.id);
      else if (pinChanged) await this.deleteUserSessions(u.id, keepSessionId);
      return enrichStaff(u);
    },
    async setStaffPin(id, pin) {
      const u = state.staff.find((x) => x.id === Number(id));
      if (!u) return;
      const cred = makeCredentials(String(pin).trim());
      u.pinHash = cred.pinHash;
      u.pinSalt = cred.pinSalt;
      save();
    },
    async deleteUserSessions(userId, exceptSid = '') {
      for (const [sid, s] of Object.entries(state.sessions)) {
        if (s.userId === Number(userId) && sid !== exceptSid) delete state.sessions[sid];
      }
      save();
    },
    async deleteStaff(id) {
      state.staff = state.staff.filter((u) => u.id !== Number(id));
      save();
      return true;
    },
    async touchStaffLogin(id) {
      const u = state.staff.find((x) => x.id === Number(id));
      if (u) { u.lastLoginAt = new Date().toISOString(); save(); }
    },

    async createSession(userId, ttlMs) {
      const sid = crypto.randomBytes(24).toString('base64url');
      state.sessions[sid] = { userId: Number(userId), expiresAt: Date.now() + ttlMs };
      save();
      return sid;
    },
    async getSessionUser(sid) {
      const s = state.sessions[sid];
      if (!s || s.expiresAt <= Date.now()) {
        if (s) { delete state.sessions[sid]; save(); }
        return null;
      }
      const u = state.staff.find((x) => x.id === s.userId);
      if (!u || !u.isActive) return null;
      return enrichStaff(u);
    },
    async deleteSession(sid) {
      if (state.sessions[sid]) { delete state.sessions[sid]; save(); }
    },

    async getCustomer(id) {
      if (!id) return null;
      const c = state.customers[String(id).trim().toUpperCase()];
      return c ? { ...c } : null;
    },
    async listCustomers({ limit = 500, q = '', filter = '', branchId = null, stampsRequired = 8 } = {}) {
      const term = String(q || '').trim();
      const low = term.toLowerCase();
      const exact = branchId && isFullIdentifier(term);
      return Object.values(state.customers)
        .filter((c) => {
          if (filter === 'ready' && !(c.stamps >= stampsRequired || (c.bankedRewards || 0) > 0)) return false;
          if (filter === 'unnamed' && (c.name || '').trim()) return false;
          if (exact && (c.id === term.toUpperCase() || c.phone === term)) return true;
          if (branchId && !inBranch(c, branchId)) return false;
          return !low || [c.id, c.name, c.phone].some((v) => String(v || '').toLowerCase().includes(low));
        })
        .sort((a, b) => String(b.lastVisitAt || '').localeCompare(String(a.lastVisitAt || '')))
        .slice(0, limit)
        .map((c) => ({ ...c }));
    },
    async createCustomer({ name = '', phone = '', notes = '', deviceHint = 'جوال', initialStamps = 0, branchId = null } = {}) {
      const num = state.settings.nextCardNumber || 1001;
      state.settings.nextCardNumber = num + 1;
      const id = `AF-${num}`;
      const nowIso = new Date().toISOString();
      const c = {
        id,
        name: String(name).trim(),
        phone: String(phone).trim(),
        notes: String(notes).trim(),
        stamps: initialStamps,
        bankedRewards: 0,
        totalVisits: initialStamps > 0 ? 1 : 0,
        rewardsRedeemed: 0,
        deviceHint,
        authToken: crypto.randomBytes(16).toString('hex'),
        appleWalletAdded: false,
        googleWalletAdded: false,
        homeBranchId: branchId || null,
        lastBranchId: branchId || null,
        lastVisitAt: nowIso,
        updatedAt: Date.now(),
        createdAt: nowIso,
      };
      state.customers[id] = c;
      save();
      return { ...c };
    },
    async isCustomerOfBranch(id, branchId) {
      const c = state.customers[String(id).toUpperCase()];
      return Boolean(c && inBranch(c, branchId));
    },
    // Nothing here waits, so each change completes before the next begins.
    async mutateCustomer(id, fn, { daily = null } = {}) {
      const before = state.customers[String(id).trim().toUpperCase()];
      if (!before) return { customer: null, saved: false };
      const dayKey = daily ? `${before.id}:${daily.visitDay}` : '';
      if (daily && state.dailyScans[dayKey]) return { customer: { ...before }, saved: false, duplicate: true };
      const c = { ...before };
      if (fn(c) === false) return { customer: { ...before }, saved: false };
      c.updatedAt = Date.now();
      if (daily) {
        state.dailyScans[dayKey] = { customerId: c.id, visitDay: daily.visitDay, branchId: daily.branchId || null, cashierId: daily.cashierId || null, source: daily.source || 'stand', createdAt: new Date().toISOString() };
      }
      state.customers[c.id] = c;
      save();
      return { customer: { ...c }, saved: true };
    },
    async deleteCustomer(id) {
      const key = String(id).trim().toUpperCase();
      delete state.customers[key];
      delete state.reminders[key];
      for (const [h, d] of Object.entries(state.webPush)) if (d.customerId === key) delete state.webPush[h];
      for (const dk of Object.keys(state.dailyScans)) {
        if (dk.startsWith(key + ':')) delete state.dailyScans[dk];
      }
      save();
      return true;
    },

    async hasScannedToday(customerId, visitDay) {
      if (!customerId) return false;
      return Boolean(state.dailyScans[`${String(customerId).toUpperCase()}:${visitDay}`]);
    },
    async recordDailyScan(customerId, visitDay, { branchId = null, cashierId = null, source = 'stand' } = {}) {
      const key = `${String(customerId).toUpperCase()}:${visitDay}`;
      if (state.dailyScans[key]) return { recorded: false, duplicate: true };
      state.dailyScans[key] = { customerId: String(customerId).toUpperCase(), visitDay, branchId, cashierId, source, createdAt: new Date().toISOString() };
      save();
      return { recorded: true };
    },

    async addAuditLog({ action, actorUserId = null, actorName = '', branchId = null, branchName = '', customerId = null, stampsAfter = null, details = null }) {
      state.auditLogs.unshift({
        id: state.nextAuditId++,
        action,
        actorUserId,
        actorName,
        branchId,
        branchName,
        customerId,
        stampsAfter,
        details,
        createdAt: new Date().toISOString(),
      });
      if (state.auditLogs.length > 1000) state.auditLogs.length = 1000;
      save();
    },
    async listAuditLogs({ branchId = null, actorUserId = null, action = '', limit = 120 } = {}) {
      return state.auditLogs
        .filter((r) => (!branchId || r.branchId === Number(branchId)) &&
                       (!actorUserId || r.actorUserId === Number(actorUserId)) &&
                       (!action || r.action === action))
        .slice(0, limit);
    },

    async registerAppleDevice({ deviceId, passTypeId, serial, pushToken }) {
      const key = `${deviceId}:${serial}`;
      const already = Boolean(state.appleDevices[key]);
      state.appleDevices[key] = { deviceId, passTypeId, serial, pushToken, updatedAt: Date.now() };
      if (state.customers[serial]) state.customers[serial].appleWalletAdded = true;
      save();
      return { alreadyRegistered: already };
    },
    async unregisterAppleDevice(deviceId, serial) {
      delete state.appleDevices[`${deviceId}:${serial}`];
      save();
    },
    async listUpdatedSerialsForDevice(deviceId, passTypeId, sinceMs = 0) {
      const out = [];
      for (const reg of Object.values(state.appleDevices)) {
        if (reg.deviceId === deviceId && reg.passTypeId === passTypeId) {
          const c = state.customers[reg.serial];
          if (c && (!sinceMs || (c.updatedAt || 0) > sinceMs)) {
            out.push({ id: c.id, updatedAt: c.updatedAt || Date.now() });
          }
        }
      }
      return out;
    },
    async getPushTokensForSerial(serial) {
      return Object.values(state.appleDevices)
        .filter((d) => d.serial === serial && d.pushToken)
        .map((d) => d.pushToken);
    },
    async getAllApplePushTokens() {
      return [...new Set(Object.values(state.appleDevices).map((d) => d.pushToken).filter(Boolean))];
    },
    async saveWebPush({ customerId, endpoint, p256dh, auth }) {
      const hash = pushHash(endpoint);
      const known = state.webPush[hash];
      state.webPush[hash] = { customerId, endpoint, p256dh, auth, updatedAt: Date.now() };
      Object.entries(state.webPush)
        .filter(([, d]) => d.customerId === customerId)
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .slice(MAX_PHONES_PER_CARD)
        .forEach(([h]) => { delete state.webPush[h]; });
      save();
      return { isNew: !known || known.customerId !== customerId };
    },
    async removeWebPush(endpoint) {
      delete state.webPush[pushHash(endpoint)];
      save();
    },
    async listWebPush(customerId = null) {
      return Object.values(state.webPush).filter((d) => !customerId || d.customerId === customerId);
    },
    async listReminders() { return new Map(Object.entries(state.reminders)); },
    async markReminded(customerId) {
      state.reminders[customerId] = Date.now();
      save();
    },

    async bumpAllCustomersUpdatedAt() {
      const now = Date.now();
      for (const c of Object.values(state.customers)) c.updatedAt = now;
      save();
    },

    async exportAll() {
      const { sessions, webPush, reminders, ...rest } = JSON.parse(JSON.stringify(state));
      return { state: rest };
    },
    async importAll({ state: next }) {
      if (!next || !next.customers || !(next.staff || []).some((u) => u.role === 'admin')) throw new Error('النسخة ناقصة أو من نظام آخر');
      state = { ...next, sessions: {}, webPush: {}, reminders: {} };
      save();
    },
    async close() {},

    async getAnalytics({ branchId = null, todayKey, stampsRequired = 8, statsOnly = false } = {}) {
      const custs = Object.values(state.customers).filter((c) => !branchId || inBranch(c, branchId));
      const offsetMs = (state.settings.timezoneOffsetHours || 3) * 3600 * 1000;
      const toLocalDay = (iso) => new Date(new Date(iso).getTime() + offsetMs).toISOString().slice(0, 10);

      let readyForReward = 0;
      let totalRewardsRedeemed = 0;
      for (const c of custs) {
        if (c.stamps >= stampsRequired || (c.bankedRewards || 0) > 0) readyForReward++;
        totalRewardsRedeemed += c.rewardsRedeemed || 0;
      }

      const relevantLogs = branchId ? state.auditLogs.filter((l) => l.branchId === Number(branchId)) : state.auditLogs;
      const stampsToday = relevantLogs.filter(
        (l) => ['stand_stamp', 'stand_approved', 'manual_stamp'].includes(l.action) && toLocalDay(l.createdAt) === todayKey
      ).length;

      if (statsOnly) return { stats: { totalCustomers: custs.length, readyForReward, totalRewardsRedeemed, stampsToday } };

      const branches = branchId ? state.branches.filter((b) => b.id === Number(branchId)) : state.branches;
      const branchPerformance = branches.map((b) => {
        const bLogs = state.auditLogs.filter((l) => l.branchId === b.id);
        return {
          id: b.id,
          name: b.name,
          city: b.city,
          isActive: b.isActive,
          activeCashiers: state.staff.filter((u) => u.branchId === b.id && u.isActive && u.role !== 'admin').length,
          stampsToday: bLogs.filter((l) => ['stand_stamp', 'stand_approved', 'manual_stamp'].includes(l.action) && toLocalDay(l.createdAt) === todayKey).length,
          totalStamps: bLogs.filter((l) => ['stand_stamp', 'stand_approved', 'manual_stamp'].includes(l.action)).length,
          totalRedeemed: bLogs.filter((l) => l.action === 'redeem').length,
        };
      });

      const staffList = branchId ? state.staff.filter((u) => u.branchId === Number(branchId)) : state.staff;
      const cashierPerformance = staffList.map((u) => {
        const uLogs = state.auditLogs.filter((l) => l.actorUserId === u.id);
        const b = state.branches.find((x) => x.id === u.branchId);
        return {
          id: u.id,
          username: u.username,
          fullName: u.fullName,
          role: u.role,
          branchId: u.branchId,
          branchName: b ? b.name : 'جميع الفروع',
          isActive: u.isActive,
          lastLoginAt: u.lastLoginAt,
          stampsToday: uLogs.filter((l) => ['stand_approved', 'stand_stamp', 'manual_stamp'].includes(l.action) && toLocalDay(l.createdAt) === todayKey).length,
          approvedScans: uLogs.filter((l) => ['stand_approved', 'stand_stamp'].includes(l.action)).length,
          manualStamps: uLogs.filter((l) => l.action === 'manual_stamp').length,
          rewardsRedeemed: uLogs.filter((l) => l.action === 'redeem').length,
          lastActionAt: uLogs[0] ? uLogs[0].createdAt : null,
        };
      });

      return {
        stats: {
          totalCustomers: custs.length,
          readyForReward,
          totalRewardsRedeemed,
          stampsToday,
        },
        branchPerformance,
        cashierPerformance,
      };
    },
  };
}

function createDb() {
  return hasMysqlEnv() ? createMysqlAdapter() : createJsonFallbackAdapter();
}

module.exports = {
  DATA_DIR,
  BACKUPS_DIR,
  createDb,
  verifyPin,
  validateNewPin,
  isCommonPin,
  usesLegacyHash,
  hasCommonLegacyPin,
  cardRef,
  parseCardRef,
  DEFAULT_PERMISSIONS,
  DEFAULT_SETTINGS,
  getTodayKey,
  MYSQL_SCHEMA_STATEMENTS,
};
