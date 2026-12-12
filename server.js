'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');
const appleWallet = require('./lib/apple-wallet');
const googleWallet = require('./lib/google-wallet');

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

// Lightweight built-in .env loader (runs BEFORE reading PORT/HOST/CASHIER_PIN)
(function loadDotEnv() {
  const envFile = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envFile)) return;
  try {
    const lines = fs.readFileSync(envFile, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (k && process.env[k] === undefined) process.env[k] = v;
    }
  } catch {}
})();

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.IP || process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT_DIR, 'data');

function resolveBasePath() {
  const raw = (process.env.BASE_PATH || '').trim();
  if (raw) return '/' + raw.replace(/^\/+|\/+$/g, '');
  const pub = (process.env.PUBLIC_URL || '').trim();
  if (pub) {
    try {
      const p = new URL(pub).pathname.replace(/\/+$/g, '');
      if (p && p !== '/') return p;
    } catch {}
  }
  return '';
}
const BASE_PATH = resolveBasePath();
const COOKIE_PATH = BASE_PATH || '/';
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
const DB_PATH = path.join(DATA_DIR, 'loyalty.json');

fs.mkdirSync(BACKUPS_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Security: Cashier PIN + Session Cookies
// ---------------------------------------------------------------------------
function hashPin(pin, salt) {
  return crypto.createHash('sha256').update(`${salt}:${String(pin)}`).digest('hex');
}

const activeSessions = new Map();
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days on cashier phone

function createSession() {
  const sid = crypto.randomBytes(24).toString('base64url');
  activeSessions.set(sid, { createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS });
  return sid;
}

function isAuthenticated(req) {
  const cookies = parseCookies(req);
  const sid = cookies.afiyetuz_cashier_session;
  if (!sid) return false;
  const sess = activeSessions.get(sid);
  if (!sess) return false;
  if (sess.expiresAt <= Date.now()) {
    activeSessions.delete(sid);
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Crash-safe JSON persistence
// ---------------------------------------------------------------------------
const INITIAL_SALT = crypto.randomBytes(12).toString('hex');
const INITIAL_PIN = (process.env.CASHIER_PIN || '1234').trim();

const DEFAULT_DB = {
  settings: {
    restaurantName: 'عافيتوز',
    restaurantNameEn: 'AFIYETUZ',
    stampsRequired: 5,
    rewardTitle: 'الوجبة السادسة مجاناً',
    rewardNote: 'اجمع 5 أختام واحصل على وجبتك السادسة مجاناً في مطعم عافيتوز',
    // Single Printed Stand QR mode:
    // 'secure' = Cashier arms stand (or approves instant popup) -> 100% anti-cheat!
    // 'auto'   = Instant automatic stamp on scan (zero cashier tap) with per-phone cooldown
    standMode: 'secure',
    standArmSeconds: 90,
    autoCooldownHours: 6,
    tokenTtlSeconds: 90,
    publicUrlOverride: '',
    nextCardNumber: 1001,
    pinSalt: INITIAL_SALT,
    pinHash: hashPin(INITIAL_PIN, INITIAL_SALT),
  },
  customers: {},
  appleDevices: {},
  events: [],
};

let lastBackupDay = '';

function loadDb() {
  if (!fs.existsSync(DB_PATH)) {
    const initial = structuredClone(DEFAULT_DB);
    saveDb(initial);
    return initial;
  }
  try {
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const mergedSettings = { ...DEFAULT_DB.settings, ...(parsed.settings || {}) };
    if (!mergedSettings.pinHash || !mergedSettings.pinSalt) {
      mergedSettings.pinSalt = INITIAL_SALT;
      mergedSettings.pinHash = hashPin(INITIAL_PIN, INITIAL_SALT);
    }
    const customers = parsed.customers || {};
    for (const c of Object.values(customers)) {
      if (!c.authToken) c.authToken = crypto.randomBytes(16).toString('hex');
      if (!c.updatedAt) c.updatedAt = Date.now();
    }
    return {
      settings: mergedSettings,
      customers,
      appleDevices: parsed.appleDevices || {},
      events: Array.isArray(parsed.events) ? parsed.events : [],
    };
  } catch (err) {
    console.error('[DB] Failed reading loyalty.json:', err.message);
    try { fs.copyFileSync(DB_PATH, path.join(BACKUPS_DIR, `corrupt-${Date.now()}.json`)); } catch {}
    const fresh = structuredClone(DEFAULT_DB);
    saveDb(fresh);
    return fresh;
  }
}

let db = loadDb();

function saveDb(target = db) {
  const tmpPath = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(target, null, 2), 'utf8');
  fs.renameSync(tmpPath, DB_PATH);
  ensureDailyBackup();
}

function ensureDailyBackup() {
  const day = new Date().toISOString().slice(0, 10);
  if (day === lastBackupDay) return;
  lastBackupDay = day;
  const snapPath = path.join(BACKUPS_DIR, `loyalty-${day}.json`);
  if (!fs.existsSync(snapPath)) {
    try {
      fs.copyFileSync(DB_PATH, snapPath);
      const files = fs.readdirSync(BACKUPS_DIR)
        .filter((f) => f.startsWith('loyalty-') && f.endsWith('.json'))
        .sort();
      while (files.length > 30) {
        fs.unlinkSync(path.join(BACKUPS_DIR, files.shift()));
      }
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// Public HTTPS / Cloud URL resolution
// ---------------------------------------------------------------------------
function getLanIpFallback() {
  const nets = os.networkInterfaces();
  const virtualRegex = /(vethernet|wsl|hyper-v|docker|vmware|virtualbox|vbox|loopback|tailscale|zerotier|bluetooth|pseudo)/i;
  const list = [];
  for (const [name, addrs] of Object.entries(nets)) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      let score = a.address.startsWith('192.168.') ? 50 : a.address.startsWith('10.') ? 30 : 10;
      if (virtualRegex.test(name)) score -= 80;
      list.push({ address: a.address, score });
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list[0] ? list[0].address : '127.0.0.1';
}

function getPublicBaseUrl(req) {
  const envUrl = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim();
  if (envUrl) return envUrl.replace(/\/$/, '');

  const override = (db.settings.publicUrlOverride || '').trim();
  if (override) return override.replace(/\/$/, '');

  if (req && req.headers) {
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (host && !host.startsWith('localhost') && !host.startsWith('127.0.0.1')) {
      return `${proto}://${host}`;
    }
  }
  return `http://${getLanIpFallback()}:${PORT}`;
}

// ---------------------------------------------------------------------------
// SSE Live Sync for Cashier Phone
// ---------------------------------------------------------------------------
const sseClients = new Set();

function broadcast(eventName, payload) {
  const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch { sseClients.delete(res); }
  }
}

setInterval(() => {
  for (const res of sseClients) {
    try { res.write(': keepalive\n\n'); } catch { sseClients.delete(res); }
  }
}, 25000);

// ---------------------------------------------------------------------------
// Single Printed Stand State (Arming + Pending Approvals) & Legacy One-Time Tokens
// ---------------------------------------------------------------------------
let standArm = null; // { armedAt, expiresAt, ttlSeconds }
const pendingScanRequests = new Map(); // reqId -> { id, existingCardId, platform, deviceHint, status, createdAt, expiresAt, result }
const activeTokens = new Map();
let latestTokenId = null;

setInterval(() => {
  const now = Date.now();
  if (standArm && standArm.expiresAt <= now) {
    standArm = null;
    broadcast('stand_disarmed', { reason: 'expired' });
  }
  for (const [id, r] of pendingScanRequests.entries()) {
    if (r.status === 'pending' && r.expiresAt <= now) {
      r.status = 'expired';
      broadcast('scan_request_resolved', { id, status: 'expired' });
    }
    if (r.expiresAt < now - 300000) pendingScanRequests.delete(id);
  }
  for (const [k, tok] of activeTokens.entries()) {
    if (tok.expiresAt < now - 600000) activeTokens.delete(k);
  }
}, 2000);

function getActiveStandArm() {
  if (!standArm) return null;
  if (standArm.expiresAt <= Date.now()) {
    standArm = null;
    return null;
  }
  return standArm;
}

function listPendingScanRequests() {
  const now = Date.now();
  const out = [];
  for (const r of pendingScanRequests.values()) {
    if (r.status === 'pending' && r.expiresAt > now) {
      const cust = r.existingCardId ? db.customers[r.existingCardId] : null;
      out.push({
        id: r.id,
        existingCardId: r.existingCardId || '',
        customerName: cust ? cust.name : '',
        currentStamps: cust ? cust.stamps : 0,
        isNewCustomer: !cust,
        deviceHint: r.deviceHint,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
      });
    }
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

async function makeQrBundle(text, size = 380) {
  const opts = {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: size,
    color: { dark: '#1E1410', light: '#FFFFFF' },
  };
  const [svg, dataUrl] = await Promise.all([
    QRCode.toString(text, { ...opts, type: 'svg' }),
    QRCode.toDataURL(text, opts),
  ]);
  return { svg, dataUrl };
}

function getCurrentActiveToken() {
  if (!latestTokenId) return null;
  const tok = activeTokens.get(latestTokenId);
  if (!tok || tok.used || tok.cancelled || tok.expiresAt <= Date.now()) return null;
  return tok;
}

// ---------------------------------------------------------------------------
// Customer & Wallet Helpers
// ---------------------------------------------------------------------------
function detectPlatform(ua = '') {
  if (/iPhone|iPad|iPod/i.test(ua)) return { platform: 'ios', label: 'آيفون' };
  if (/Android/i.test(ua)) return { platform: 'android', label: 'أندرويد' };
  return { platform: 'other', label: 'جوال' };
}

function recordEvent(type, customerId, extra = {}) {
  const ev = {
    id: crypto.randomBytes(6).toString('hex'),
    type,
    customerId,
    at: new Date().toISOString(),
    ...extra,
  };
  db.events.unshift(ev);
  if (db.events.length > 500) db.events.length = 500;
  return ev;
}

function createCustomer({ name = '', phone = '', notes = '', deviceHint = 'جوال', initialStamps = 0 } = {}) {
  const num = db.settings.nextCardNumber || 1001;
  db.settings.nextCardNumber = num + 1;
  const id = `AF-${num}`;
  const nowIso = new Date().toISOString();
  const customer = {
    id,
    name: String(name || '').trim(),
    phone: String(phone || '').trim(),
    notes: String(notes || '').trim(),
    stamps: initialStamps,
    bankedRewards: 0,
    totalVisits: initialStamps > 0 ? 1 : 0,
    rewardsRedeemed: 0,
    deviceHint,
    authToken: crypto.randomBytes(16).toString('hex'),
    appleWalletAdded: false,
    googleWalletAdded: false,
    createdAt: nowIso,
    lastVisitAt: nowIso,
    lastStandStampAt: initialStamps > 0 ? Date.now() : 0,
    updatedAt: Date.now(),
  };
  db.customers[id] = customer;
  return customer;
}

function applyStampToCustomer(customer) {
  const required = Math.max(1, Number(db.settings.stampsRequired) || 5);
  let unlockedReward = false;
  let bankedExtra = false;

  if (customer.stamps >= required) {
    customer.bankedRewards = (customer.bankedRewards || 0) + 1;
    customer.stamps = 1;
    bankedExtra = true;
  } else {
    customer.stamps += 1;
    if (customer.stamps >= required) unlockedReward = true;
  }
  customer.totalVisits = (customer.totalVisits || 0) + 1;
  customer.lastVisitAt = new Date().toISOString();
  customer.lastStandStampAt = Date.now();
  customer.updatedAt = Date.now();
  return { unlockedReward, bankedExtra };
}

function getPushTokensForSerial(serial) {
  const tokens = [];
  for (const reg of Object.values(db.appleDevices)) {
    if (reg.serial === serial && reg.pushToken) tokens.push(reg.pushToken);
  }
  return tokens;
}

function notifyWalletsInBackground(customer, publicBaseUrl, notifyHeader, notifyBody) {
  const pushTokens = getPushTokensForSerial(customer.id);
  if (pushTokens.length > 0 && appleWallet.getStatus().ready) {
    appleWallet.sendPushUpdates(pushTokens).catch((e) => console.error('[APNs]', e.message));
  }
  if (googleWallet.getStatus().ready && publicBaseUrl.startsWith('https://')) {
    googleWallet
      .syncPass({ customer, settings: db.settings, publicBaseUrl, notifyHeader, notifyBody })
      .catch((e) => console.error('[Google Wallet]', e.message));
  }
}

function executeCustomerStamp({ existingCardId, plat, publicBaseUrl, source = 'stand' }) {
  let customer = existingCardId && db.customers[existingCardId] ? db.customers[existingCardId] : null;
  let isNewCustomer = false;
  let outcome = { unlockedReward: false, bankedExtra: false };

  if (!customer) {
    isNewCustomer = true;
    customer = createCustomer({ deviceHint: plat.label, initialStamps: 1 });
    if (customer.stamps >= (Number(db.settings.stampsRequired) || 5)) {
      outcome.unlockedReward = true;
    }
  } else {
    customer.deviceHint = plat.label;
    outcome = applyStampToCustomer(customer);
  }

  const reqStamps = Number(db.settings.stampsRequired) || 5;
  const ev = recordEvent('stamp', customer.id, {
    source,
    customerName: customer.name || '',
    stampsAfter: customer.stamps,
    isNewCustomer,
    unlockedReward: outcome.unlockedReward,
    bankedExtra: outcome.bankedExtra,
    deviceHint: plat.label,
  });
  saveDb();

  const msgHeader = outcome.unlockedReward
    ? `مبروك! ${db.settings.rewardTitle} جاهزة`
    : 'تم تسجيل ختم جديد في عافيتوز';
  const msgBody = outcome.unlockedReward
    ? `اكتملت أختامك (${reqStamps}/${reqStamps}). اعرض البطاقة للكاشير لصرف مكافأتك!`
    : `رصيد أختامك الآن ${customer.stamps} من ${reqStamps}. بالعافية!`;
  notifyWalletsInBackground(customer, publicBaseUrl, msgHeader, msgBody);

  broadcast('token_claimed', {
    source,
    customer: sanitizeCustomer(customer),
    isNewCustomer,
    unlockedReward: outcome.unlockedReward,
    bankedExtra: outcome.bankedExtra,
    event: ev,
    stats: computeStats(),
  });

  const appleReady = appleWallet.getStatus().ready;
  const googleReady = googleWallet.getStatus().ready;

  return {
    ok: true,
    status: 'stamped',
    isNewCustomer,
    unlockedReward: outcome.unlockedReward,
    bankedExtra: outcome.bankedExtra,
    platform: plat.platform,
    appleWalletReady: appleReady,
    googleWalletReady: googleReady,
    applePassUrl: appleReady ? `${BASE_PATH}/api/wallet/apple/${encodeURIComponent(customer.id)}.pkpass` : '',
    googleWalletUrl: googleReady ? `${BASE_PATH}/api/wallet/google/${encodeURIComponent(customer.id)}` : '',
    walletAlreadyAdded: (plat.platform === 'ios' && customer.appleWalletAdded) ||
      (plat.platform === 'android' && customer.googleWalletAdded),
    customer: sanitizeCustomer(customer),
    settings: publicSettings(),
  };
}

function publicSettings(s = db.settings) {
  return {
    restaurantName: s.restaurantName,
    restaurantNameEn: s.restaurantNameEn,
    stampsRequired: s.stampsRequired,
    rewardTitle: s.rewardTitle,
    rewardNote: s.rewardNote,
    standMode: s.standMode || 'secure',
    standArmSeconds: s.standArmSeconds || 90,
    autoCooldownHours: s.autoCooldownHours !== undefined ? s.autoCooldownHours : 6,
    tokenTtlSeconds: s.tokenTtlSeconds || 90,
    publicUrlOverride: s.publicUrlOverride || '',
  };
}

function sanitizeCustomer(c) {
  const { authToken, ...rest } = c;
  return rest;
}

function computeStats() {
  const customers = Object.values(db.customers);
  const required = Math.max(1, Number(db.settings.stampsRequired) || 5);
  const todayStr = new Date().toISOString().slice(0, 10);
  let readyForReward = 0;
  let totalRewardsRedeemed = 0;
  let stampsToday = 0;

  for (const c of customers) {
    if (c.stamps >= required || (c.bankedRewards || 0) > 0) readyForReward += 1;
    totalRewardsRedeemed += c.rewardsRedeemed || 0;
  }
  for (const ev of db.events) {
    if ((ev.type === 'stamp' || ev.type === 'manual_stamp') && String(ev.at).startsWith(todayStr)) {
      stampsToday += 1;
    }
  }
  return { totalCustomers: customers.length, readyForReward, totalRewardsRedeemed, stampsToday };
}

function sortedCustomers() {
  return Object.values(db.customers)
    .sort((a, b) => String(b.lastVisitAt || '').localeCompare(String(a.lastVisitAt || '')))
    .map(sanitizeCustomer);
}

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const map = {};
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) map[k] = decodeURIComponent(v);
  });
  return map;
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data.trim()) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function rewriteTextForBasePath(text, ext) {
  if (!BASE_PATH) return text;
  if (ext === '.css') {
    return text.replace(/url\(\s*(['"]?)\/(fonts|assets)\//g, `url($1${BASE_PATH}/$2/`);
  }
  if (ext === '.webmanifest') {
    return text.replace(/("\s*:\s*")\/(card|cashier|assets\/)/g, `$1${BASE_PATH}/$2`);
  }
  if (ext === '.html' || ext === '.js') {
    let out = text
      .replace(/(href|src|action)=("|')\/(css|js|assets|fonts|api|card|scan|claim|cashier|manifest|sw\.js)/g, `$1=$2${BASE_PATH}/$3`)
      .replace(/(['"`])\/(api|card|scan|claim|cashier|assets|fonts|css|js|sw\.js|manifest)/g, `$1${BASE_PATH}/$2`)
      .replace(/window\.location\.origin\}\/card/g, `window.location.origin}${BASE_PATH}/card`);
    return out;
  }
  return text;
}

function serveFile(res, filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheHeader = (ext === '.png' || ext === '.svg' || ext === '.woff2')
    ? 'public, max-age=86400'
    : 'no-cache';

  if (BASE_PATH && ['.html', '.css', '.js', '.webmanifest'].includes(ext) && path.basename(filePath) !== 'jsQR.js') {
    const raw = fs.readFileSync(filePath, 'utf8');
    const rewritten = rewriteTextForBasePath(raw, ext);
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': cacheHeader });
    res.end(rewritten);
    return;
  }

  res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': cacheHeader });
  fs.createReadStream(filePath).pipe(res);
}

// ---------------------------------------------------------------------------
// HTTP Server & Router
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    let pathname = parsedUrl.pathname;
    if (BASE_PATH) {
      if (pathname === BASE_PATH) {
        pathname = '/';
      } else if (pathname.startsWith(BASE_PATH + '/')) {
        pathname = pathname.slice(BASE_PATH.length) || '/';
      }
    }
    const method = req.method.toUpperCase();
    const publicBaseUrl = getPublicBaseUrl(req);
    const isHttps = publicBaseUrl.startsWith('https://');

    if (method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, { ok: true, service: 'afiyetuz-loyalty' });
    }

    // ---- Auth Endpoints (Cashier PIN) ----
    if (method === 'GET' && pathname === '/api/auth/status') {
      return sendJson(res, 200, { authenticated: isAuthenticated(req) });
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const pin = String(body.pin || '').trim();
      if (hashPin(pin, db.settings.pinSalt) !== db.settings.pinHash) {
        return sendJson(res, 401, { ok: false, message: 'رمز الكاشير غير صحيح' });
      }
      const sid = createSession();
      const cookie = `afiyetuz_cashier_session=${sid}; Path=${COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${isHttps ? '; Secure' : ''}`;
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const cookies = parseCookies(req);
      if (cookies.afiyetuz_cashier_session) activeSessions.delete(cookies.afiyetuz_cashier_session);
      return sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `afiyetuz_cashier_session=; Path=${COOKIE_PATH}; HttpOnly; Max-Age=0`,
      });
    }

    // ---- Official Apple Wallet Web Service API (/api/apple-wallet/v1/...) ----
    const awRegMatch = pathname.match(/^\/api\/apple-wallet\/v1\/devices\/([^/]+)\/registrations\/([^/]+)\/([^/]+)$/);
    if (awRegMatch) {
      const [, deviceId, passTypeId, serial] = awRegMatch.map(decodeURIComponent);
      const customer = db.customers[serial];
      const authHeader = String(req.headers.authorization || '');
      if (!customer || authHeader !== `ApplePass ${customer.authToken}`) {
        res.writeHead(401);
        return res.end();
      }
      const key = `${deviceId}:${serial}`;
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const already = Boolean(db.appleDevices[key]);
        db.appleDevices[key] = {
          deviceId,
          passTypeId,
          serial,
          pushToken: String(body.pushToken || ''),
          updatedAt: Date.now(),
        };
        customer.appleWalletAdded = true;
        saveDb();
        res.writeHead(already ? 200 : 201);
        return res.end();
      }
      if (method === 'DELETE') {
        delete db.appleDevices[key];
        saveDb();
        res.writeHead(200);
        return res.end();
      }
    }

    const awListMatch = pathname.match(/^\/api\/apple-wallet\/v1\/devices\/([^/]+)\/registrations\/([^/]+)$/);
    if (method === 'GET' && awListMatch) {
      const [, deviceId, passTypeId] = awListMatch.map(decodeURIComponent);
      const since = Number(parsedUrl.searchParams.get('passesUpdatedSince') || 0);
      const serialNumbers = [];
      let latest = since;
      for (const reg of Object.values(db.appleDevices)) {
        if (reg.deviceId === deviceId && reg.passTypeId === passTypeId) {
          const c = db.customers[reg.serial];
          if (c && (!since || (c.updatedAt || 0) > since)) {
            serialNumbers.push(c.id);
            if ((c.updatedAt || 0) > latest) latest = c.updatedAt;
          }
        }
      }
      if (!serialNumbers.length) {
        res.writeHead(204);
        return res.end();
      }
      return sendJson(res, 200, { serialNumbers, lastUpdated: String(latest) });
    }

    const awPassMatch = pathname.match(/^\/api\/apple-wallet\/v1\/passes\/([^/]+)\/([^/]+)$/);
    if (method === 'GET' && awPassMatch) {
      const [, , serial] = awPassMatch.map(decodeURIComponent);
      const customer = db.customers[serial];
      const authHeader = String(req.headers.authorization || '');
      if (!customer || authHeader !== `ApplePass ${customer.authToken}`) {
        res.writeHead(401);
        return res.end();
      }
      const pkpassBuf = await appleWallet.buildPkpassBuffer({ customer, settings: db.settings, publicBaseUrl });
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.pkpass',
        'Last-Modified': new Date(customer.updatedAt || Date.now()).toUTCString(),
        'Content-Length': pkpassBuf.length,
      });
      return res.end(pkpassBuf);
    }

    if (method === 'POST' && pathname === '/api/apple-wallet/v1/log') {
      const body = await readJsonBody(req).catch(() => ({}));
      console.log('[Apple Wallet Log]', JSON.stringify(body));
      res.writeHead(200);
      return res.end();
    }

    // ---- Direct Native Wallet Endpoints ----
    const appleDownloadMatch = pathname.match(/^\/api\/wallet\/apple\/([^/]+)\.pkpass$/);
    if (method === 'GET' && appleDownloadMatch) {
      const cardId = decodeURIComponent(appleDownloadMatch[1]);
      const customer = db.customers[cardId];
      if (!customer) return sendJson(res, 404, { ok: false, message: 'البطاقة غير موجودة' });
      if (!appleWallet.getStatus().ready) {
        return sendJson(res, 503, { ok: false, code: 'APPLE_NOT_CONFIGURED', message: 'شهادة Apple Wallet غير مضافة بعد.' });
      }
      const pkpassBuf = await appleWallet.buildPkpassBuffer({ customer, settings: db.settings, publicBaseUrl });
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.pkpass',
        'Content-Disposition': `inline; filename="${customer.id}.pkpass"`,
        'Cache-Control': 'no-store',
        'Content-Length': pkpassBuf.length,
      });
      return res.end(pkpassBuf);
    }

    const googleRedirectMatch = pathname.match(/^\/api\/wallet\/google\/([^/]+)$/);
    if (method === 'GET' && googleRedirectMatch) {
      const cardId = decodeURIComponent(googleRedirectMatch[1]);
      const customer = db.customers[cardId];
      if (!customer) return sendJson(res, 404, { ok: false, message: 'البطاقة غير موجودة' });
      if (!googleWallet.getStatus().ready) {
        return sendJson(res, 503, { ok: false, code: 'GOOGLE_NOT_CONFIGURED', message: 'مفتاح Google Wallet غير مضاف بعد.' });
      }
      const saveUrl = googleWallet.createSaveUrl({ customer, settings: db.settings, publicBaseUrl });
      customer.googleWalletAdded = true;
      saveDb();
      res.writeHead(302, { Location: saveUrl, 'Cache-Control': 'no-store' });
      return res.end();
    }

    // -----------------------------------------------------------------------
    // SINGLE PRINTED COUNTER STAND SCAN ENDPOINTS (Public for Customers!)
    // -----------------------------------------------------------------------
    if (method === 'POST' && pathname === '/api/stand/scan') {
      const body = await readJsonBody(req);
      const cookies = parseCookies(req);
      const existingId = String(body.existingCardId || cookies.afiyetuz_card_id || '').trim().toUpperCase();
      const validExisting = existingId && db.customers[existingId] ? existingId : '';
      const plat = detectPlatform(req.headers['user-agent'] || '');
      const mode = db.settings.standMode || 'secure';

      // Case 1: AUTO MODE (no cashier tap needed, protected by per-device cooldown)
      if (mode === 'auto') {
        const cooldownHrs = Math.max(0, Number(db.settings.autoCooldownHours ?? 6));
        const cooldownMs = cooldownHrs * 3600 * 1000;
        const existingCust = validExisting ? db.customers[validExisting] : null;
        if (existingCust && cooldownMs > 0 && existingCust.lastStandStampAt) {
          const elapsed = Date.now() - existingCust.lastStandStampAt;
          if (elapsed < cooldownMs) {
            const minsLeft = Math.ceil((cooldownMs - elapsed) / 60000);
            return sendJson(res, 200, {
              ok: true,
              status: 'cooldown',
              minutesLeft: minsLeft,
              customer: sanitizeCustomer(existingCust),
              settings: publicSettings(),
            });
          }
        }
        const result = executeCustomerStamp({
          existingCardId: validExisting,
          plat,
          publicBaseUrl,
          source: 'stand_auto',
        });
        const cookieHeader = `afiyetuz_card_id=${encodeURIComponent(result.customer.id)}; Path=/; Max-Age=315360000; SameSite=Lax${isHttps ? '; Secure' : ''}`;
        return sendJson(res, 200, result, { 'Set-Cookie': cookieHeader });
      }

      // Case 2: SECURE MODE — Stand is already ARMED by cashier -> INSTANT STAMP & auto-lock!
      const armed = getActiveStandArm();
      if (armed) {
        standArm = null;
        broadcast('stand_disarmed', { reason: 'used' });
        const result = executeCustomerStamp({
          existingCardId: validExisting,
          plat,
          publicBaseUrl,
          source: 'stand_armed',
        });
        const cookieHeader = `afiyetuz_card_id=${encodeURIComponent(result.customer.id)}; Path=/; Max-Age=315360000; SameSite=Lax${isHttps ? '; Secure' : ''}`;
        return sendJson(res, 200, result, { 'Set-Cookie': cookieHeader });
      }

      // Case 3: SECURE MODE — Stand wasn't pre-armed -> Send live instant approval popup to Cashier's phone!
      const reqId = crypto.randomBytes(8).toString('base64url');
      const now = Date.now();
      const expiresAt = now + 60000; // 60s for cashier to tap Approve
      const reqObj = {
        id: reqId,
        existingCardId: validExisting,
        platform: plat.platform,
        deviceHint: plat.label,
        status: 'pending',
        createdAt: now,
        expiresAt,
        result: null,
      };
      pendingScanRequests.set(reqId, reqObj);

      const existingCust = validExisting ? db.customers[validExisting] : null;
      broadcast('scan_request_created', {
        id: reqId,
        existingCardId: validExisting,
        customerName: existingCust ? existingCust.name : '',
        currentStamps: existingCust ? existingCust.stamps : 0,
        isNewCustomer: !existingCust,
        deviceHint: plat.label,
        createdAt: now,
        expiresAt,
      });

      return sendJson(res, 202, {
        ok: true,
        status: 'pending_approval',
        requestId: reqId,
        expiresAt,
        existingCardId: validExisting,
      });
    }

    // Customer polls approval status (when scanning stand before cashier armed it)
    const standPollMatch = pathname.match(/^\/api\/stand\/request\/([^/]+)$/);
    if (method === 'GET' && standPollMatch) {
      const reqId = decodeURIComponent(standPollMatch[1]);
      const r = pendingScanRequests.get(reqId);
      if (!r) return sendJson(res, 404, { ok: false, status: 'expired' });
      if (r.status === 'approved' && r.result) {
        const cookieHeader = `afiyetuz_card_id=${encodeURIComponent(r.result.customer.id)}; Path=/; Max-Age=315360000; SameSite=Lax${isHttps ? '; Secure' : ''}`;
        return sendJson(res, 200, r.result, { 'Set-Cookie': cookieHeader });
      }
      return sendJson(res, 200, { ok: true, status: r.status, expiresAt: r.expiresAt });
    }

    // ---- Legacy One-Time Token Claim (still supported!) ----
    if (method === 'POST' && pathname === '/api/claim') {
      const body = await readJsonBody(req);
      const tokenId = String(body.token || '').trim();
      const cookies = parseCookies(req);
      const existingId = String(body.existingCardId || cookies.afiyetuz_card_id || '').trim();

      const tok = activeTokens.get(tokenId);
      if (!tok) return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'هذا الكود غير صالح.' });
      if (tok.cancelled) return sendJson(res, 410, { ok: false, code: 'CANCELLED', message: 'تم إلغاء هذا الكود.' });
      if (tok.used) return sendJson(res, 409, { ok: false, code: 'ALREADY_USED', message: 'تم استخدام هذا الكود مسبقاً!' });
      if (tok.expiresAt <= Date.now()) return sendJson(res, 410, { ok: false, code: 'EXPIRED', message: 'انتهت صلاحية هذا الكود.' });

      tok.used = true;
      if (latestTokenId === tokenId) latestTokenId = null;

      const plat = detectPlatform(req.headers['user-agent'] || '');
      const result = executeCustomerStamp({
        existingCardId: existingId,
        plat,
        publicBaseUrl,
        source: 'one_time_qr',
      });
      tok.usedBy = result.customer.id;
      const cookieHeader = `afiyetuz_card_id=${encodeURIComponent(result.customer.id)}; Path=/; Max-Age=315360000; SameSite=Lax${isHttps ? '; Secure' : ''}`;
      return sendJson(res, 200, result, { 'Set-Cookie': cookieHeader });
    }

    // ---- Public Customer Card API ----
    if (method === 'GET' && pathname.startsWith('/api/card/')) {
      const cardId = decodeURIComponent(pathname.slice('/api/card/'.length)).trim();
      const customer = db.customers[cardId];
      if (!customer) return sendJson(res, 404, { ok: false, message: 'البطاقة غير موجودة' });
      const qr = await makeQrBundle(customer.id, 240);
      const appleStatus = appleWallet.getStatus();
      const googleStatus = googleWallet.getStatus();
      const plat = detectPlatform(req.headers['user-agent'] || '');

      return sendJson(res, 200, {
        ok: true,
        customer: sanitizeCustomer(customer),
        settings: publicSettings(),
        platform: plat.platform,
        appleWalletReady: appleStatus.ready,
        googleWalletReady: googleStatus.ready,
        applePassUrl: appleStatus.ready ? `${BASE_PATH}/api/wallet/apple/${encodeURIComponent(customer.id)}.pkpass` : '',
        googleWalletUrl: googleStatus.ready ? `${BASE_PATH}/api/wallet/google/${encodeURIComponent(customer.id)}` : '',
        qrSvg: qr.svg,
        qrDataUrl: qr.dataUrl,
      });
    }

    // -----------------------------------------------------------------------
    // PROTECTED CASHIER ENDPOINTS (PIN Session Required)
    // -----------------------------------------------------------------------
    const isProtectedApi =
      pathname === '/api/events' ||
      pathname === '/api/bootstrap' ||
      pathname === '/api/stand-qr' ||
      pathname === '/api/stand/arm' ||
      pathname.startsWith('/api/stand/requests/') ||
      pathname === '/api/tokens' ||
      pathname.startsWith('/api/tokens/') ||
      pathname === '/api/customers' ||
      pathname.startsWith('/api/customers/') ||
      pathname === '/api/settings' ||
      pathname === '/api/backup' ||
      pathname === '/api/export/csv';

    if (isProtectedApi && !isAuthenticated(req)) {
      return sendJson(res, 401, { ok: false, code: 'AUTH_REQUIRED', message: 'الرجاء إدخال رمز الكاشير أولاً' });
    }

    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('event: connected\ndata: {"ok":true}\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // ---- Permanent Printed Stand QR Bundle ----
    if (method === 'GET' && pathname === '/api/stand-qr') {
      const standUrl = `${publicBaseUrl}/scan`;
      const qr = await makeQrBundle(standUrl, 420);
      return sendJson(res, 200, { ok: true, standUrl, qrSvg: qr.svg, qrDataUrl: qr.dataUrl });
    }

    // ---- Arm / Disarm the Printed Stand for 1 Customer ----
    if (method === 'POST' && pathname === '/api/stand/arm') {
      const ttlSeconds = Math.max(20, Math.min(300, Number(db.settings.standArmSeconds) || 90));
      const now = Date.now();
      standArm = { armedAt: now, expiresAt: now + ttlSeconds * 1000, ttlSeconds };
      broadcast('stand_armed', standArm);
      return sendJson(res, 200, { ok: true, standArm });
    }

    if (method === 'DELETE' && pathname === '/api/stand/arm') {
      standArm = null;
      broadcast('stand_disarmed', { reason: 'cancelled' });
      return sendJson(res, 200, { ok: true });
    }

    // ---- Cashier Approve / Reject Live Stand Scan Request ----
    const reqActionMatch = pathname.match(/^\/api\/stand\/requests\/([^/]+)\/(approve|reject)$/);
    if (method === 'POST' && reqActionMatch) {
      const reqId = decodeURIComponent(reqActionMatch[1]);
      const decision = reqActionMatch[2];
      const r = pendingScanRequests.get(reqId);
      if (!r || r.status !== 'pending') {
        return sendJson(res, 404, { ok: false, message: 'انتهت صلاحية هذا الطلب أو تم التعامل معه مسبقاً' });
      }
      if (decision === 'reject') {
        r.status = 'rejected';
        broadcast('scan_request_resolved', { id: reqId, status: 'rejected' });
        return sendJson(res, 200, { ok: true, status: 'rejected' });
      }
      // Approve!
      const result = executeCustomerStamp({
        existingCardId: r.existingCardId,
        plat: { platform: r.platform, label: r.deviceHint },
        publicBaseUrl,
        source: 'stand_approved',
      });
      r.status = 'approved';
      r.result = result;
      broadcast('scan_request_resolved', { id: reqId, status: 'approved', customer: result.customer });
      return sendJson(res, 200, { ok: true, status: 'approved', customer: result.customer, stats: computeStats() });
    }

    // ---- Cashier Bootstrap ----
    if (method === 'GET' && pathname === '/api/bootstrap') {
      const standUrl = `${publicBaseUrl}/scan`;
      const standQr = await makeQrBundle(standUrl, 360);
      return sendJson(res, 200, {
        settings: publicSettings(),
        publicBaseUrl,
        standUrl,
        standQrSvg: standQr.svg,
        standQrDataUrl: standQr.dataUrl,
        standArm: getActiveStandArm(),
        pendingRequests: listPendingScanRequests(),
        isHttps,
        walletStatus: {
          apple: appleWallet.getStatus(),
          google: googleWallet.getStatus(),
        },
        stats: computeStats(),
        customers: sortedCustomers(),
        recentEvents: db.events.slice(0, 40),
        activeToken: getCurrentActiveToken(),
      });
    }

    // ---- Customers Management ----
    if (method === 'GET' && pathname === '/api/customers') {
      return sendJson(res, 200, { customers: sortedCustomers(), stats: computeStats() });
    }

    if (method === 'POST' && pathname === '/api/customers') {
      const body = await readJsonBody(req);
      const initialStamps = Math.max(0, Math.min(20, Number(body.stamps) || 1));
      const customer = createCustomer({
        name: body.name || '',
        phone: body.phone || '',
        notes: body.notes || '',
        deviceHint: 'تسجيل كاشير',
        initialStamps,
      });
      const ev = recordEvent('manual_stamp', customer.id, {
        customerName: customer.name,
        stampsAfter: customer.stamps,
        isNewCustomer: true,
      });
      saveDb();
      broadcast('customer_updated', { customer: sanitizeCustomer(customer), event: ev, stats: computeStats() });
      return sendJson(res, 201, { ok: true, customer: sanitizeCustomer(customer), stats: computeStats() });
    }

    const custMatch = pathname.match(/^\/api\/customers\/([^/]+)(?:\/(stamp|redeem|merge))?$/);
    if (custMatch) {
      const id = decodeURIComponent(custMatch[1]).trim().toUpperCase();
      const action = custMatch[2] || '';
      const customer = db.customers[id];
      if (!customer) return sendJson(res, 404, { ok: false, message: `لم يتم العثور على البطاقة ${id}` });

      if (method === 'PATCH' && !action) {
        const body = await readJsonBody(req);
        if (typeof body.name === 'string') customer.name = body.name.trim();
        if (typeof body.phone === 'string') customer.phone = body.phone.trim();
        if (typeof body.notes === 'string') customer.notes = body.notes.trim();
        if (typeof body.stamps === 'number' && !Number.isNaN(body.stamps)) {
          const maxS = Math.max(1, Number(db.settings.stampsRequired) || 5);
          customer.stamps = Math.max(0, Math.min(maxS, Math.floor(body.stamps)));
        }
        customer.updatedAt = Date.now();
        saveDb();
        notifyWalletsInBackground(customer, publicBaseUrl);
        broadcast('customer_updated', { customer: sanitizeCustomer(customer), stats: computeStats() });
        return sendJson(res, 200, { ok: true, customer: sanitizeCustomer(customer), stats: computeStats() });
      }

      if (method === 'DELETE' && !action) {
        delete db.customers[id];
        saveDb();
        broadcast('customer_deleted', { id, stats: computeStats() });
        return sendJson(res, 200, { ok: true, stats: computeStats() });
      }

      if (method === 'POST' && action === 'stamp') {
        const body = await readJsonBody(req);
        const delta = Number(body.delta) === -1 ? -1 : 1;
        let outcome = { unlockedReward: false, bankedExtra: false };

        if (delta === -1) {
          if (customer.stamps > 0) {
            customer.stamps -= 1;
            customer.totalVisits = Math.max(0, (customer.totalVisits || 1) - 1);
          } else if ((customer.bankedRewards || 0) > 0) {
            customer.bankedRewards -= 1;
            customer.stamps = Math.max(0, (Number(db.settings.stampsRequired) || 5) - 1);
          }
          customer.updatedAt = Date.now();
        } else {
          outcome = applyStampToCustomer(customer);
        }

        const reqStamps = Number(db.settings.stampsRequired) || 5;
        const ev = recordEvent(delta === 1 ? 'manual_stamp' : 'undo_stamp', customer.id, {
          customerName: customer.name,
          stampsAfter: customer.stamps,
          unlockedReward: outcome.unlockedReward,
        });
        saveDb();

        if (delta === 1) {
          const header = outcome.unlockedReward
            ? `مبروك! ${db.settings.rewardTitle} جاهزة`
            : 'تم تسجيل ختم جديد في عافيتوز';
          const bodyMsg = `رصيد أختامك الآن ${customer.stamps} من ${reqStamps}. بالعافية!`;
          notifyWalletsInBackground(customer, publicBaseUrl, header, bodyMsg);
        } else {
          notifyWalletsInBackground(customer, publicBaseUrl);
        }

        broadcast('customer_updated', { customer: sanitizeCustomer(customer), event: ev, stats: computeStats() });
        return sendJson(res, 200, { ok: true, customer: sanitizeCustomer(customer), ...outcome, stats: computeStats() });
      }

      if (method === 'POST' && action === 'redeem') {
        const required = Math.max(1, Number(db.settings.stampsRequired) || 5);
        if ((customer.bankedRewards || 0) > 0) {
          customer.bankedRewards -= 1;
        } else if (customer.stamps >= required) {
          customer.stamps = 0;
        } else {
          return sendJson(res, 400, { ok: false, message: `العميل لديه ${customer.stamps} من ${required} أختام فقط.` });
        }
        customer.rewardsRedeemed = (customer.rewardsRedeemed || 0) + 1;
        customer.lastVisitAt = new Date().toISOString();
        customer.updatedAt = Date.now();

        const ev = recordEvent('redeem', customer.id, {
          customerName: customer.name,
          stampsAfter: customer.stamps,
          rewardTitle: db.settings.rewardTitle,
        });
        saveDb();

        notifyWalletsInBackground(
          customer,
          publicBaseUrl,
          'بالعافية! تم صرف وجبتك المجانية',
          `بدأت دورتك الجديدة الآن (${customer.stamps}/${required}) في مطعم عافيتوز.`
        );

        broadcast('customer_redeemed', { customer: sanitizeCustomer(customer), event: ev, stats: computeStats() });
        return sendJson(res, 200, { ok: true, customer: sanitizeCustomer(customer), stats: computeStats() });
      }
    }

    // ---- Settings ----
    if (method === 'PUT' && pathname === '/api/settings') {
      const body = await readJsonBody(req);
      const s = db.settings;
      if (typeof body.restaurantName === 'string' && body.restaurantName.trim()) {
        s.restaurantName = body.restaurantName.trim();
      }
      if (body.stampsRequired !== undefined) {
        s.stampsRequired = Math.max(2, Math.min(12, Math.floor(Number(body.stampsRequired) || 5)));
      }
      if (typeof body.rewardTitle === 'string' && body.rewardTitle.trim()) {
        s.rewardTitle = body.rewardTitle.trim();
      }
      if (body.standMode === 'secure' || body.standMode === 'auto') {
        s.standMode = body.standMode;
      }
      if (body.autoCooldownHours !== undefined) {
        s.autoCooldownHours = Math.max(0, Math.min(168, Number(body.autoCooldownHours) || 0));
      }
      if (body.standArmSeconds !== undefined) {
        s.standArmSeconds = Math.max(20, Math.min(300, Math.floor(Number(body.standArmSeconds) || 90)));
      }
      if (typeof body.newPin === 'string' && body.newPin.trim().length >= 4) {
        s.pinSalt = crypto.randomBytes(12).toString('hex');
        s.pinHash = hashPin(body.newPin.trim(), s.pinSalt);
      }
      saveDb();
      const updatedUrl = getPublicBaseUrl(req);
      broadcast('settings_updated', { settings: publicSettings(), publicBaseUrl: updatedUrl });
      return sendJson(res, 200, { ok: true, settings: publicSettings(), publicBaseUrl: updatedUrl });
    }

    if (method === 'POST' && pathname === '/api/backup') {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const snapPath = path.join(BACKUPS_DIR, `manual-${stamp}.json`);
      fs.copyFileSync(DB_PATH, snapPath);
      return sendJson(res, 200, { ok: true, fileName: path.basename(snapPath) });
    }

    if (method === 'GET' && pathname === '/api/export/csv') {
      const rows = [
        ['رقم البطاقة', 'اسم العميل', 'رقم الجوال', 'الأختام الحالية', 'مكافآت محفوظة', 'إجمالي الزيارات', 'المكافآت المصروفة', 'الجهاز', 'آخر زيارة'],
      ];
      for (const c of sortedCustomers()) {
        rows.push([
          c.id, c.name || '', c.phone || '', String(c.stamps || 0), String(c.bankedRewards || 0),
          String(c.totalVisits || 0), String(c.rewardsRedeemed || 0), c.deviceHint || '',
          c.lastVisitAt ? new Date(c.lastVisitAt).toLocaleString('ar-SA') : '',
        ]);
      }
      const csv = '\uFEFF' + rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
      const day = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="afiyetuz-customers-${day}.csv"`,
      });
      return res.end(csv);
    }

    // ---- HTML Routes ----
    if (method === 'GET' && (pathname === '/' || pathname === '/cashier')) {
      return serveFile(res, path.join(PUBLIC_DIR, 'cashier.html'));
    }
    if (method === 'GET' && pathname === '/scan') {
      return serveFile(res, path.join(PUBLIC_DIR, 'scan.html'));
    }
    if (method === 'GET' && pathname === '/claim') {
      return serveFile(res, path.join(PUBLIC_DIR, 'claim.html'));
    }
    if (method === 'GET' && pathname === '/card') {
      return serveFile(res, path.join(PUBLIC_DIR, 'card.html'));
    }

    // ---- Static Files ----
    const safeRel = path.normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '');
    const fullPath = path.join(PUBLIC_DIR, safeRel);
    if (fullPath.startsWith(PUBLIC_DIR)) {
      return serveFile(res, fullPath);
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  } catch (err) {
    console.error('[HTTP Error]', err);
    sendJson(res, 500, { ok: false, message: 'حدث خطأ داخلي في الخادم', error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  const apple = appleWallet.getStatus();
  const google = googleWallet.getStatus();
  console.log('');
  console.log('==============================================================');
  console.log('   نظام ولاء عافيتوز AFIYETUZ — استاند كود واحد + المحفظة');
  console.log('==============================================================');
  console.log(`   العنوان والمنفذ:      http://${HOST}:${PORT}`);
  console.log(`   تطبيق الكاشير:        http://localhost:${PORT}/cashier`);
  console.log(`   كود الاستاند الثابت:  http://localhost:${PORT}/scan`);
  console.log(`   رمز الكاشير الافتراضي: ${INITIAL_PIN}`);
  console.log(`   Apple Wallet:         ${apple.ready ? 'READY (مفعّل)' : 'بانتظار شهادة Apple'}`);
  console.log(`   Google Wallet:        ${google.ready ? 'READY (مفعّل)' : 'بانتظار مفتاح Google'}`);
  console.log('==============================================================');
  console.log('');
});
