'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const QRCode = require('qrcode');
const webPush = require('./lib/web-push');

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

// Lightweight built-in .env loader (runs BEFORE reading env vars & DB config)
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

const appleWallet = require('./lib/apple-wallet');
const googleWallet = require('./lib/google-wallet');
const backup = require('./lib/backup');
const {
  createDb, getTodayKey, verifyPin, validateNewPin, isCommonPin, usesLegacyHash, hasCommonLegacyPin, cardRef, parseCardRef,
  DATA_DIR,
  BACKUPS_DIR,
} = require('./lib/db');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.IP || process.env.HOST || '0.0.0.0';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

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

const db = createDb();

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

function getPublicBaseUrl(req, settings = {}) {
  const envUrl = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim();
  if (envUrl) return envUrl.replace(/\/$/, '');
  const override = (settings.publicUrlOverride || '').trim();
  if (override) return override.replace(/\/$/, '');
  if (req && req.headers) {
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (host && !host.startsWith('localhost') && !host.startsWith('127.0.0.1')) {
      return `${proto}://${host}${BASE_PATH}`;
    }
  }
  return `http://${getLanIpFallback()}:${PORT}${BASE_PATH}`;
}

// ---------------------------------------------------------------------------
// SSE Real-Time Sync (Cashiers & Admins)
// ---------------------------------------------------------------------------
const sseClients = new Set(); // { res, user }

// The branch whose customers and figures this person sees, or null for the whole restaurant
function scopeOf(user) {
  return user.role === 'admin' ? null : user.branchId || null;
}

async function statsFor(scope, settings) {
  const todayKey = getTodayKey(settings.timezoneOffsetHours);
  const { stats } = await db.getAnalytics({ branchId: scope, todayKey, stampsRequired: settings.stampsRequired, statsOnly: true });
  return stats;
}

// A change to one card, sent to the people who may see that customer, each with their own branch's figures.
async function broadcastCustomer(eventName, payload, customerId, settings, { everyone = false } = {}) {
  try {
    const scopes = new Map();
    for (const { user } of sseClients) scopes.set(scopeOf(user), null);
    for (const scope of scopes.keys()) {
      if (scope && !everyone && !(await db.isCustomerOfBranch(customerId, scope))) continue;
      const stats = await statsFor(scope, settings);
      scopes.set(scope, `event: ${eventName}\ndata: ${JSON.stringify({ ...payload, stats })}\n\n`);
    }
    for (const client of sseClients) {
      const msg = scopes.get(scopeOf(client.user));
      if (!msg) continue;
      try { client.res.write(msg); } catch { sseClients.delete(client); }
    }
  } catch (err) {
    console.error('[Live Sync]', err.message);
  }
}

function broadcast(eventName, payload, targetBranchId = null) {
  const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    const scope = scopeOf(client.user);
    if (targetBranchId && scope && scope !== targetBranchId) {
      continue;
    }
    try {
      client.res.write(msg);
    } catch {
      sseClients.delete(client);
    }
  }
}

setInterval(() => {
  for (const client of sseClients) {
    try { client.res.write(': keepalive\n\n'); } catch { sseClients.delete(client); }
  }
}, 25000);

// ---------------------------------------------------------------------------
// Unified Multi-Branch Stand Arming & Live Approval Queue
// ---------------------------------------------------------------------------
// Map branchKey ('branch:<id>' or 'global') -> { key, userId, userName, branchId, branchName, armedAt, expiresAt, ttlSeconds }
const activeArms = new Map();
const pendingScanRequests = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [k, arm] of activeArms.entries()) {
    if (arm.expiresAt <= now) {
      activeArms.delete(k);
      broadcast('stand_disarmed', { branchId: arm.branchId, reason: 'expired' }, arm.branchId);
    }
  }
  for (const [id, r] of pendingScanRequests.entries()) {
    if (r.status === 'pending' && r.expiresAt <= now) {
      r.status = 'expired';
      broadcast('scan_request_resolved', { id, status: 'expired' }, r.branchId || null);
    }
    if (r.expiresAt < now - 300000) pendingScanRequests.delete(id);
  }
}, 2000);

// Only the stand of the scanned branch, or one opened by someone in charge of every branch. A code that does
// not say its branch must not use up another branch's stand: it goes to the staff as a request instead.
function getActiveArmForBranch(branchId) {
  const now = Date.now();
  for (const key of [branchId ? `branch:${branchId}` : '', 'global']) {
    const arm = activeArms.get(key);
    if (arm && arm.expiresAt > now) return arm;
  }
  return null;
}

// Older printed codes carry no branch. With a single open branch there is only one it can be.
async function resolveScanBranch(rawId) {
  const active = await db.listBranches({ activeOnly: true });
  return active.find((b) => b.id === Number(rawId)) || (active.length === 1 ? active[0] : null);
}

function standUrlFor(publicBaseUrl, branchId) {
  return `${publicBaseUrl}/scan${branchId ? `?b=${Number(branchId)}` : ''}`;
}

function getArmForUser(user) {
  const now = Date.now();
  const key = user.branchId ? `branch:${user.branchId}` : 'global';
  const arm = activeArms.get(key);
  if (arm && arm.expiresAt > now) return arm;
  return null;
}

async function listPendingForUser(user) {
  const now = Date.now();
  const out = [];
  for (const r of pendingScanRequests.values()) {
    if (r.status !== 'pending' || r.expiresAt <= now) continue;
    if (r.branchId && scopeOf(user) && r.branchId !== scopeOf(user)) continue;
    const cust = r.existingCardId ? await db.getCustomer(r.existingCardId) : null;
    out.push({
      id: r.id,
      existingCardId: r.existingCardId || '',
      customerName: cust ? cust.name : '',
      currentStamps: cust ? cust.stamps : 0,
      isNewCustomer: !cust,
      branchId: r.branchId || null,
      branchName: r.branchName || 'الباركود الموحد',
      deviceHint: r.deviceHint,
      unverified: Boolean(r.unverified),
      customerPhone: r.unverified && cust ? cust.phone : '',
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
    });
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

// ---------------------------------------------------------------------------
// Helpers: QR, Sanitizers, Wallet Sync
// ---------------------------------------------------------------------------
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

function detectPlatform(ua = '') {
  if (/iPhone|iPad|iPod/i.test(ua)) return { platform: 'ios', label: 'آيفون' };
  if (/Android/i.test(ua)) return { platform: 'android', label: 'أندرويد' };
  return { platform: 'other', label: 'جوال' };
}

function sanitizeUser(u) {
  if (!u) return null;
  const { pinHash, pinSalt, ...rest } = u;
  return rest;
}

// Staff view: everything except the Apple auth token, plus the card's secret reference.
function sanitizeCustomer(c) {
  if (!c) return null;
  const { authToken, ...rest } = c;
  return { ...rest, cardRef: c.cardRef || cardRef(c) };
}

// Card-holder view: no phone, staff notes or branch history.
function publicCustomer(c) {
  if (!c) return null;
  return {
    id: c.id,
    cardRef: c.cardRef || cardRef(c),
    name: c.name,
    stamps: c.stamps,
    bankedRewards: c.bankedRewards,
    totalVisits: c.totalVisits,
    rewardsRedeemed: c.rewardsRedeemed,
    lastVisitAt: c.lastVisitAt,
  };
}

// What a new customer typed after the first stamp. Arabic digits become Latin ones, so staff can search and call the number.
function readNewCustomerDetails(body) {
  const name = String(body.name || '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  const typed = String(body.phone || '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\s().\-\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  const phone = /^\+?\d{8,15}$/.test(typed) ? typed : '';
  return { name: (name.match(/\p{L}/gu) || []).length >= 2 ? name : '', phone };
}

// A card nobody has written a name or number on: its holder is asked for them right after the stamp
function needsDetails(c) {
  return !c.name && !c.phone;
}

function publicSettings(s) {
  const { nextCardNumber, legacyCardCutoff, publicUrlOverride, eightStampsApplied, reminderDays,
    weeklyOn, weeklyDay, weeklyHour, weeklyTitle, weeklyBody, weeklyLastSent, ...rest } = s;
  return rest;
}

function publicStampResult(result) {
  return { ...result, needsDetails: needsDetails(result.customer), customer: publicCustomer(result.customer), settings: publicSettings(result.settings) };
}

// Resolves "AF-1001-<key>". A wrong key is treated exactly like an unknown card.
// legacy: a bare serial issued before card keys existed; identity is NOT proven.
async function resolveCard(raw, settings) {
  const none = { customer: null, verified: false, legacy: false };
  const ref = parseCardRef(raw);
  if (!ref) return none;
  const customer = await db.getCustomer(ref.id);
  if (!customer) return none;
  if (ref.key) {
    const ok = crypto.timingSafeEqual(Buffer.from(cardRef(customer)), Buffer.from(`${ref.id}-${ref.key}`));
    return ok ? { customer, verified: true, legacy: false } : none;
  }
  const legacy = Number(ref.id.slice(3)) < Number(settings.legacyCardCutoff || 0);
  return { customer, verified: false, legacy };
}

// ---------------------------------------------------------------------------
// Login throttling (in memory, 15-minute windows)
// ---------------------------------------------------------------------------
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LIMITS = { pair: 8, ip: 40, user: 60 };
const loginFailures = new Map(); // key -> { count, resetAt }
const knownLogins = new Set(); // "user|ip" pairs that logged in before; exempt from the per-user cap only

function getClientIp(req) {
  const behindProxy = /^https:/i.test((process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim());
  if (behindProxy) {
    // Only the last hop is written by our own proxy; earlier entries can be forged by the client.
    const hops = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (hops.length) return hops[hops.length - 1];
  }
  return req.socket.remoteAddress || '';
}

function loginKeys(username, ip) {
  return [
    ['pair', `pair:${username}|${ip}`],
    ['ip', `ip:${ip}`],
    ...(knownLogins.has(`${username}|${ip}`) ? [] : [['user', `user:${username}`]]),
  ];
}

// Counts the attempt up front, so parallel guesses cannot slip past the limit. Returns seconds to wait, or 0.
function registerLoginAttempt(keys) {
  const now = Date.now();
  let waitMs = 0;
  for (const [kind, key] of keys) {
    const f = loginFailures.get(key);
    if (f && f.resetAt > now && f.count >= LOGIN_LIMITS[kind]) waitMs = Math.max(waitMs, f.resetAt - now);
  }
  if (waitMs) return Math.ceil(waitMs / 1000);
  for (const [, key] of keys) {
    const f = loginFailures.get(key);
    if (f && f.resetAt > now) f.count += 1;
    else loginFailures.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  }
  return 0;
}

function refundLoginAttempt(keys) {
  for (const [kind, key] of keys) {
    const f = loginFailures.get(key);
    if (!f) continue;
    if (kind === 'pair' || f.count <= 1) loginFailures.delete(key);
    else f.count -= 1;
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [k, f] of loginFailures) if (f.resetAt <= now) loginFailures.delete(k);
}, 60000);

function applyStampMutation(customer, stampsRequired) {
  const req = Math.max(1, Number(stampsRequired) || 8);
  let unlockedReward = false;
  let bankedExtra = false;
  if (customer.stamps >= req) {
    customer.bankedRewards = (customer.bankedRewards || 0) + 1;
    customer.stamps = 1;
    bankedExtra = true;
  } else {
    customer.stamps += 1;
    if (customer.stamps >= req) unlockedReward = true;
  }
  customer.totalVisits = (customer.totalVisits || 0) + 1;
  customer.lastVisitAt = new Date().toISOString();
  return { unlockedReward, bankedExtra };
}

// Raising the number of stamps must not take a finished card back to "5 of 8": its free meal is saved first.
async function saveFinishedCards(oldRequired, newRequired) {
  if (newRequired <= oldRequired) return 0;
  let saved = 0;
  for (const { id } of (await db.listCustomers({ limit: 1000000 })).filter((c) => c.stamps >= oldRequired)) {
    const change = await db.mutateCustomer(id, (c) => {
      if (c.stamps < oldRequired) return false;
      c.bankedRewards = (c.bankedRewards || 0) + 1;
      c.stamps = 0;
      return true;
    });
    if (change.saved) saved += 1;
  }
  return saved;
}

// One time only; afterwards the number is whatever the admin sets.
async function applyEightStamps() {
  const settings = await db.getSettings();
  if (settings.eightStampsApplied) return;
  const old = Math.max(1, Number(settings.stampsRequired) || 5);
  if (old !== 8) backup.writeBackupFile(BACKUPS_DIR, 'before-8-stamps.json.gz', await backup.buildBackup(db));
  const saved = await saveFinishedCards(old, 8);
  await db.updateSettings({
    stampsRequired: 8,
    rewardTitle: String(settings.rewardTitle || '').replace('السادسة', 'التاسعة') || 'الوجبة التاسعة مجاناً',
    rewardNote: '',
    eightStampsApplied: true,
  });
  if (old === 8) return;
  console.log(`[Stamps] ${old} -> 8, ${saved} finished cards saved as free meals`);
  const updated = await db.getSettings();
  syncAllBranchLocationsToWallets(updated, getPublicBaseUrl(null, updated)); // in the background
}

// The words of the message that follows a stamp, the same in every wallet
function stampMessage(customer, settings, unlockedReward, branchName = '') {
  const required = Math.max(1, Number(settings.stampsRequired) || 8);
  const left = required - customer.stamps;
  if (unlockedReward) {
    return [`مبروك! ${settings.rewardTitle} جاهزة`, `اكتملت أختامك (${required}/${required}). اعرض بطاقتك للكاشير واستلم وجبتك.`];
  }
  if (left === 1) return ['باقي ختم واحد على وجبتك المجانية', `رصيدك ${customer.stamps} من ${required}. نراك في زيارتك القادمة.`];
  return [`تم تسجيل ختمك في ${settings.restaurantName}`, `رصيدك الآن ${customer.stamps} من ${required}${branchName ? ` (${branchName})` : ''}. بالعافية!`];
}

// Sends to phones that turned notifications on from the card page. Returns how many were reached.
async function pushToPhones(customer, publicBaseUrl, title, body) {
  const phones = await db.listWebPush(customer.id);
  const contact = publicBaseUrl.startsWith('https://') ? new URL(publicBaseUrl).origin : 'mailto:admin@localhost';
  const message = { title, body, url: `${BASE_PATH}/card?id=${encodeURIComponent(cardRef(customer))}` };
  const results = await Promise.all(phones.map(async (phone) => {
    const result = await webPush.send(phone, message, contact);
    if (result === 'gone') await db.removeWebPush(phone.endpoint);
    return result;
  }));
  return results.filter((r) => r === 'sent').length;
}

// An offer or a reminder: the card is not changed. Google Wallet is for those who did not turn on the site's messages.
async function sendMessageToCustomer(customer, settings, publicBaseUrl, branches, title, body) {
  const byPhone = await pushToPhones(customer, publicBaseUrl, title, body);
  if (byPhone > 0) return true;
  if (!customer.googleWalletAdded || !googleWallet.getStatus().ready || !publicBaseUrl.startsWith('https://')) return false;
  return Boolean((await googleWallet.syncPass({ customer, settings, publicBaseUrl, branches, notifyHeader: title, notifyBody: body })).synced);
}

async function listReachable() {
  const withPhone = new Set((await db.listWebPush()).map((d) => d.customerId));
  const google = googleWallet.getStatus().ready;
  return (await db.listCustomers({ limit: 1000000 })).filter((c) => withPhone.has(c.id) || (google && c.googleWalletAdded));
}

let messagesRunning = false;
async function sendToMany(customers, settings, publicBaseUrl, write) {
  const branches = await db.listBranches({ activeOnly: true });
  let reached = 0;
  for (let i = 0; i < customers.length; i += 10) {
    const results = await Promise.all(customers.slice(i, i + 10).map(async ({ id }) => {
      try {
        const customer = await db.getCustomer(id); // current stamps, not the listed snapshot
        if (!customer) return false;
        const [title, body] = write(customer);
        return await sendMessageToCustomer(customer, settings, publicBaseUrl, branches, title, body);
      } catch (err) {
        console.error('[Messages]', err.message);
        return false;
      }
    }));
    reached += results.filter(Boolean).length;
  }
  return reached;
}

// Read it with the getUTC... methods: they give the restaurant's own clock
const restaurantTime = (settings, now) => new Date(now + Number(settings.timezoneOffsetHours || 0) * 3600000);

function stampsLeftText(left) {
  if (left <= 1) return 'ختم واحد';
  if (left === 2) return 'ختمان';
  return left <= 10 ? `${left} أختام` : `${left} ختماً`;
}

// Late by up to three hours is still sent: hosting may have been asleep at the exact hour
async function sendWeeklyMessage(now = Date.now()) {
  const settings = await db.getSettings();
  if (!settings.weeklyOn || messagesRunning) return 0;
  const configured = getPublicBaseUrl(null, settings);
  const publicBaseUrl = configured.startsWith('https://') ? configured : lastSecureBaseUrl;
  const clock = restaurantTime(settings, now);
  const late = clock.getUTCHours() - Number(settings.weeklyHour);
  const today = clock.toISOString().slice(0, 10);
  if (!publicBaseUrl || clock.getUTCDay() !== Number(settings.weeklyDay) || late < 0 || late > 3 || settings.weeklyLastSent === today) return 0;
  messagesRunning = true;
  try {
    await db.updateSettings({ weeklyLastSent: today }); // first, so a restart never sends twice
    const reminded = await db.listReminders();
    const targets = (await listReachable()).filter((c) => now - (reminded.get(c.id) || 0) > 3 * 86400000);
    const required = Math.max(1, Number(settings.stampsRequired) || 8);
    const reached = await sendToMany(targets, settings, publicBaseUrl, (c) => (
      c.bankedRewards > 0 || c.stamps >= required
        ? ['وجبتك المجانية بانتظارك', `مرّ على أي فرع من فروع ${settings.restaurantName} واستلمها.`]
        : [settings.weeklyTitle, settings.weeklyBody.replaceAll('{الباقي}', stampsLeftText(required - c.stamps))]
    ));
    console.log(`[Weekly] ${reached} of ${targets.length} reached`);
    return reached;
  } finally {
    messagesRunning = false;
  }
}

// One reminder per absence, in the afternoon or evening. Customers gone for much longer are left alone, so turning
// this on does not message everyone who ever came.
let lastSecureBaseUrl = '';
async function remindAbsentCustomers(now = Date.now()) {
  const settings = await db.getSettings();
  const days = Number(settings.reminderDays) || 0;
  const configured = getPublicBaseUrl(null, settings);
  const publicBaseUrl = configured.startsWith('https://') ? configured : lastSecureBaseUrl;
  const hour = restaurantTime(settings, now).getUTCHours();
  if (days <= 0 || !publicBaseUrl || hour < 13 || hour >= 20 || messagesRunning) return 0;
  if (settings.weeklyOn && restaurantTime(settings, now).getUTCDay() === Number(settings.weeklyDay)) return 0; // one message a day is enough
  messagesRunning = true;
  try {
    const sent = await db.listReminders();
    const due = (await listReachable()).filter((c) => {
      const last = Date.parse(c.lastVisitAt || '');
      const absent = (now - last) / 86400000;
      return absent >= days && absent < days + 14 && !((sent.get(c.id) || 0) > last) && (c.stamps > 0 || c.bankedRewards > 0);
    });
    for (const c of due) await db.markReminded(c.id); // first, so a restart never sends twice
    const required = Math.max(1, Number(settings.stampsRequired) || 8);
    const reached = await sendToMany(due, settings, publicBaseUrl, (c) => (
      c.bankedRewards > 0 || c.stamps >= required
        ? ['وجبتك المجانية بانتظارك', `مرّ على أي فرع من فروع ${settings.restaurantName} واستلمها.`]
        : [`اشتقنا لك في ${settings.restaurantName}`, `بطاقتك فيها ${c.stamps} من ${required}. أكملها واحصل على وجبتك المجانية.`]
    ));
    if (due.length) console.log(`[Reminders] ${reached} of ${due.length} reached`);
    return reached;
  } finally {
    messagesRunning = false;
  }
}

async function notifyWalletsInBackground(customer, settings, publicBaseUrl, notifyHeader, notifyBody) {
  try {
    // The site's own message arrives at once, while Google decides when to show its one. A phone that got the first
    // has its Google card updated silently, so nobody is told twice.
    let told = 0;
    if (notifyHeader && notifyBody) {
      told = await pushToPhones(customer, publicBaseUrl, notifyHeader, notifyBody)
        .catch((e) => { console.error('[Web Push]', e.message); return 0; });
    }
    const branches = await db.listBranches({ activeOnly: true });
    const pushTokens = await db.getPushTokensForSerial(customer.id);
    if (pushTokens.length > 0 && appleWallet.getStatus().ready) {
      appleWallet.sendPushUpdates(pushTokens).catch((e) => console.error('[APNs]', e.message));
    }
    if (googleWallet.getStatus().ready && publicBaseUrl.startsWith('https://')) {
      googleWallet
        .syncPass({ customer, settings, publicBaseUrl, branches, ...(told ? {} : { notifyHeader, notifyBody }) })
        .catch((e) => console.error('[Google Wallet]', e.message));
    }
  } catch (err) {
    console.error('[Wallet Notify]', err.message);
  }
}

// Rewrites every card already saved to Google Wallet, a few at a time, without notifying customers.
let googleRefreshRunning = false;
async function refreshGooglePasses(settings, publicBaseUrl, branches) {
  if (googleRefreshRunning) return;
  googleRefreshRunning = true;
  try {
    const saved = (await db.listCustomers({ limit: 1000000 })).filter((c) => c.googleWalletAdded);
    let failed = 0;
    for (let i = 0; i < saved.length; i += 5) {
      const results = await Promise.all(saved.slice(i, i + 5).map(async ({ id }) => {
        const customer = await db.getCustomer(id); // current stamps, not the listed snapshot
        return customer ? googleWallet.syncPass({ customer, settings, publicBaseUrl, branches }) : { synced: true };
      }));
      failed += results.filter((r) => !r.synced).length;
    }
    console.log(`[Google Wallet] refreshed ${saved.length - failed} of ${saved.length} saved cards`);
  } catch (err) {
    console.error('[Google Wallet] refresh failed:', err.message);
  } finally {
    googleRefreshRunning = false;
  }
}

async function syncAllBranchLocationsToWallets(settings, publicBaseUrl) {
  try {
    const branches = await db.listBranches({ activeOnly: true });
    await db.bumpAllCustomersUpdatedAt();
    let googleSynced = false;
    let googleError = '';
    let googleBranches = 0;
    let appleSent = 0;

    if (googleWallet.getStatus().ready && publicBaseUrl.startsWith('https://')) {
      const r = await googleWallet.syncClassLocations({ settings, publicBaseUrl, branches });
      googleSynced = Boolean(r.synced);
      googleError = r.error || '';
      googleBranches = r.branches || 0;
      refreshGooglePasses(settings, publicBaseUrl, branches);
    }
    if (appleWallet.getStatus().ready) {
      const tokens = await db.getAllApplePushTokens();
      if (tokens.length > 0) {
        const r = await appleWallet.sendPushUpdates(tokens);
        appleSent = r.sent || 0;
      }
    }
    return { googleSynced, googleError, googleBranches, appleSent, branchCount: branches.filter((b) => b.latitude !== null && b.longitude !== null).length };
  } catch (err) {
    console.error('[Sync Locations]', err.message);
    return { googleSynced: false, appleSent: 0, error: err.message };
  }
}

async function executeUnifiedStandStamp({ existingCardId, plat, publicBaseUrl, actor = null, branch = null, source = 'stand_stamp' }) {
  const settings = await db.getSettings();
  const todayKey = getTodayKey(settings.timezoneOffsetHours);
  const reqStamps = Math.max(1, Number(settings.stampsRequired) || 8);

  let customer = existingCardId ? await db.getCustomer(existingCardId) : null;

  // Enforce strict once-per-day scan rule BEFORE stamping!
  if (customer && settings.oncePerDay) {
    const already = await db.hasScannedToday(customer.id, todayKey);
    if (already) {
      return {
        ok: true,
        status: 'already_scanned_today',
        visitDay: todayKey,
        customer: sanitizeCustomer(customer),
        settings,
      };
    }
  }

  let isNewCustomer = false;
  let outcome = { unlockedReward: false, bankedExtra: false };

  if (!customer) {
    isNewCustomer = true;
    customer = await db.createCustomer({
      deviceHint: plat.label,
      initialStamps: 1,
      branchId: branch ? branch.id : (actor ? actor.branchId : null),
    });
    if (customer.stamps >= reqStamps) outcome.unlockedReward = true;
    if (settings.oncePerDay) {
      await db.recordDailyScan(customer.id, todayKey, {
        branchId: branch ? branch.id : (actor ? actor.branchId : null),
        cashierId: actor ? actor.id : null,
        source,
      });
    }
  } else {
    const branchId = branch ? branch.id : (actor ? actor.branchId : null);
    const done = await db.mutateCustomer(customer.id, (c) => {
      c.deviceHint = plat.label;
      c.lastBranchId = branchId || c.lastBranchId;
      outcome = applyStampMutation(c, reqStamps);
    }, {
      daily: settings.oncePerDay ? { visitDay: todayKey, branchId, cashierId: actor ? actor.id : null, source } : null,
    });
    if (!done.customer) throw new Error(`Card ${customer.id} was deleted while being stamped`);
    customer = done.customer;
    if (done.duplicate) {
      return {
        ok: true,
        status: 'already_scanned_today',
        visitDay: todayKey,
        customer: sanitizeCustomer(customer),
        settings,
      };
    }
  }

  const resolvedBranchId = branch ? branch.id : (actor ? actor.branchId : null);
  const resolvedBranchName = branch ? branch.name : (actor ? actor.branchName : 'جميع الفروع');

  await db.addAuditLog({
    action: source,
    actorUserId: actor ? actor.id : null,
    actorName: actor ? actor.fullName : 'مسح تلقائي (الاستاند)',
    branchId: resolvedBranchId,
    branchName: resolvedBranchName,
    customerId: customer.id,
    stampsAfter: customer.stamps,
    details: { isNewCustomer, unlockedReward: outcome.unlockedReward, deviceHint: plat.label },
  });

  const [msgHeader, msgBody] = stampMessage(customer, settings, outcome.unlockedReward, branch ? branch.name : (actor && actor.branchName) || '');
  notifyWalletsInBackground(customer, settings, publicBaseUrl, msgHeader, msgBody);

  await broadcastCustomer('token_claimed', {
    source,
    customer: sanitizeCustomer(customer),
    isNewCustomer,
    unlockedReward: outcome.unlockedReward,
    bankedExtra: outcome.bankedExtra,
    branchId: resolvedBranchId,
    branchName: resolvedBranchName,
  }, customer.id, settings, { everyone: !resolvedBranchId });

  const appleReady = appleWallet.isOffered();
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
    applePassUrl: appleReady ? `${BASE_PATH}/api/wallet/apple/${encodeURIComponent(cardRef(customer))}.pkpass` : '',
    googleWalletUrl: googleReady ? `${BASE_PATH}/api/wallet/google/${encodeURIComponent(cardRef(customer))}` : '',
    walletAlreadyAdded: (plat.platform === 'ios' && customer.appleWalletAdded) ||
      (plat.platform === 'android' && customer.googleWalletAdded),
    customer: sanitizeCustomer(customer),
    settings,
  };
}

// ---------------------------------------------------------------------------
// HTTP Helpers + Subpath Rewriting
// ---------------------------------------------------------------------------
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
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
    if (!k) return;
    try { map[k] = decodeURIComponent(v); } catch { map[k] = v; }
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

// Everything in public/ except the pictures only the wallets use. Changes whenever a page, style or script does.
const BUILD = (() => {
  const hash = crypto.createHash('sha256');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).forEach((d) => {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) { if (!/^(wallet|wallet-art|strips)$/.test(d.name)) walk(full); } else hash.update(d.name).update(fs.readFileSync(full));
  });
  walk(PUBLIC_DIR);
  return hash.digest('hex').slice(0, 10);
})();

// The version in a file's address: its own content for pictures and fonts, the whole build for styles and scripts
const fileVersions = new Map();
function versionOf(rel) {
  if (/\.(css|js)$/.test(rel)) return BUILD;
  if (!fileVersions.has(rel)) {
    let v = '';
    try { v = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, rel))).digest('hex').slice(0, 10); } catch {}
    fileVersions.set(rel, v);
  }
  return fileVersions.get(rel);
}

function addVersions(text) {
  return text.replace(/(["'(])(\/(?:assets|css|js|fonts)\/[\w./@-]+\.(?:png|webp|svg|woff2|css|js))(?=["')])/g, (all, open, rel) => {
    const v = versionOf(rel);
    return v ? `${open}${rel}?v=${v}` : all;
  });
}

function rewriteTextForBasePath(text, ext) {
  if (!BASE_PATH) return text;
  if (ext === '.css') {
    return text.replace(/url\(\s*(['"]?)\/(fonts|assets)\//g, `url($1${BASE_PATH}/$2/`);
  }
  if (ext === '.webmanifest') {
    return text.replace(/("\s*:\s*")\/(card|cashier|admin|assets\/)/g, `$1${BASE_PATH}/$2`);
  }
  if (ext === '.html' || ext === '.js') {
    return text
      .replace(/(href|src|action)=("|')\/(css|js|assets|fonts|api|card|scan|claim|privacy|cashier|admin|manifest|sw\.js)/g, `$1=$2${BASE_PATH}/$3`)
      .replace(/(['"`])\/(api|card|scan|claim|cashier|admin|assets|fonts|css|js|sw\.js|manifest)/g, `$1${BASE_PATH}/$2`)
      .replace(/window\.location\.origin\}\/card/g, `window.location.origin}${BASE_PATH}/card`);
  }
  return text;
}

const TEXT_TYPES = new Set(['.html', '.css', '.js', '.webmanifest', '.svg', '.json']);
const textCache = new Map(); // file and its time -> ready answer, also compressed

function readyText(filePath, ext, stat) {
  const key = `${filePath}|${stat.mtimeMs}|${stat.size}`;
  if (!textCache.has(key)) {
    let text = fs.readFileSync(filePath, 'utf8');
    if (path.basename(filePath) !== 'jsQR.js' && ext !== '.svg') {
      text = rewriteTextForBasePath(ext === '.webmanifest' ? text : addVersions(text).replace('__BUILD__', BUILD), ext);
    }
    const plain = Buffer.from(text);
    textCache.set(key, { plain, br: zlib.brotliCompressSync(plain, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }), gzip: zlib.gzipSync(plain), etag: `"${crypto.createHash('sha256').update(plain).digest('hex').slice(0, 16)}"` });
  }
  return textCache.get(key);
}

function serveFile(req, res, filePath) {
  const stat = fs.existsSync(filePath) ? fs.statSync(filePath) : null;
  if (!stat || stat.isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const isText = TEXT_TYPES.has(ext);
  const ready = isText ? readyText(filePath, ext, stat) : null;
  const etag = ready ? ready.etag : `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;

  // An address with a version never changes its content, so phones and Google may keep it for a year
  const asked = new URL(req.url, 'http://localhost').searchParams.get('v');
  const rel = `/${path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/')}`;
  const forever = asked && (rel.startsWith('/assets/wallet-art/') || asked === versionOf(rel));
  const headers = {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': forever ? 'public, max-age=31536000, immutable'
      : ['.png', '.webp', '.svg', '.woff2'].includes(ext) ? 'public, max-age=86400' : 'no-cache',
    ETag: etag,
  };
  if (isText) headers.Vary = 'Accept-Encoding';
  if (String(req.headers['if-none-match'] || '').replace(/W\//g, '').split(/\s*,\s*/).includes(etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  if (!ready) {
    res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
    return;
  }
  const accepts = String(req.headers['accept-encoding'] || '');
  const encoding = /\bbr\b/.test(accepts) ? 'br' : /\bgzip\b/.test(accepts) ? 'gzip' : '';
  const body = ready[encoding || 'plain'];
  res.writeHead(200, { ...headers, 'Content-Length': body.length, ...(encoding ? { 'Content-Encoding': encoding } : {}) });
  res.end(body);
}

async function getAuthUser(req) {
  const cookies = parseCookies(req);
  const sid = cookies.afiyetuz_session;
  if (!sid) return null;
  return db.getSessionUser(sid);
}

function hasPerm(user, perm) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  return Boolean(user.permissions && user.permissions[perm]);
}

// ---------------------------------------------------------------------------
// Main HTTP Server
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    let pathname = parsedUrl.pathname;
    if (BASE_PATH) {
      if (pathname === BASE_PATH) pathname = '/';
      else if (pathname.startsWith(BASE_PATH + '/')) pathname = pathname.slice(BASE_PATH.length) || '/';
    }
    const method = req.method.toUpperCase();

    // Pictures, fonts, styles and scripts: answered at once, without asking the database anything
    if (method === 'GET' && /^\/(assets|css|js|fonts)\//.test(pathname)) {
      const asset = path.join(PUBLIC_DIR, path.normalize(pathname));
      if (asset.startsWith(PUBLIC_DIR + path.sep)) return serveFile(req, res, asset);
    }

    const settings = await db.getSettings();
    const publicBaseUrl = getPublicBaseUrl(req, settings);
    const isHttps = publicBaseUrl.startsWith('https://');
    if (isHttps) lastSecureBaseUrl = publicBaseUrl;
    const todayKey = getTodayKey(settings.timezoneOffsetHours);

    // ---- Health Check ----
    if (method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, { ok: true, service: 'afiyetuz-loyalty', dbEngine: db.engine });
    }

    // ---- Auth Endpoints (Admin / Branch Manager / Cashier) ----
    if (method === 'GET' && pathname === '/api/auth/status') {
      const user = await getAuthUser(req);
      return sendJson(res, 200, { authenticated: Boolean(user), user: sanitizeUser(user) });
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const username = String(body.username || '').trim().toLowerCase();
      const pin = String(body.pin || '').trim();

      if (!username || !pin || username.length > 64 || pin.length > 64) {
        return sendJson(res, 400, { ok: false, message: 'أدخل اسم المستخدم والرمز السري' });
      }

      const ip = getClientIp(req);
      const attemptKeys = loginKeys(username, ip);
      const waitSeconds = registerLoginAttempt(attemptKeys);
      if (waitSeconds) {
        return sendJson(res, 429, {
          ok: false,
          code: 'TOO_MANY_ATTEMPTS',
          message: `محاولات كثيرة خاطئة — حاول مجدداً بعد ${Math.ceil(waitSeconds / 60)} دقيقة`,
        }, { 'Retry-After': String(waitSeconds) });
      }

      const user = await db.getStaffByUsername(username);
      const pinOk = await verifyPin(user, pin);
      if (!pinOk || !user.isActive) {
        return sendJson(res, 401, { ok: false, message: 'اسم المستخدم أو الرمز السري غير صحيح' });
      }
      refundLoginAttempt(attemptKeys);

      if (isCommonPin(pin)) {
        // Default/guessable PIN: no session is issued until it is replaced.
        const newPin = String(body.newPin || '').trim();
        if (!newPin) {
          return sendJson(res, 403, {
            ok: false,
            code: 'PIN_CHANGE_REQUIRED',
            message: 'رمزك الحالي سهل التخمين. اختر رمزاً جديداً من 6 خانات على الأقل للمتابعة.',
          });
        }
        const pinError = validateNewPin(newPin);
        if (pinError) return sendJson(res, 400, { ok: false, code: 'PIN_CHANGE_REQUIRED', message: pinError });
        await db.setStaffPin(user.id, newPin);
        await db.deleteUserSessions(user.id);
      } else if (usesLegacyHash(user)) {
        await db.setStaffPin(user.id, pin);
      }
      knownLogins.add(`${username}|${ip}`);

      const sid = await db.createSession(user.id, SESSION_TTL_MS);
      await db.touchStaffLogin(user.id);
      await db.addAuditLog({
        action: 'login',
        actorUserId: user.id,
        actorName: user.fullName,
        branchId: user.branchId,
        branchName: user.branchName || 'جميع الفروع',
      });

      const cookie = `afiyetuz_session=${sid}; Path=${COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${isHttps ? '; Secure' : ''}`;
      return sendJson(res, 200, { ok: true, user: sanitizeUser(user) }, { 'Set-Cookie': cookie });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const cookies = parseCookies(req);
      if (cookies.afiyetuz_session) await db.deleteSession(cookies.afiyetuz_session);
      return sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `afiyetuz_session=; Path=${COOKIE_PATH}; HttpOnly; Max-Age=0`,
      });
    }

    // ---- Official Apple Wallet Web Service API (/api/apple-wallet/v1/...) ----
    const awRegMatch = pathname.match(/^\/api\/apple-wallet\/v1\/devices\/([^/]+)\/registrations\/([^/]+)\/([^/]+)$/);
    if (awRegMatch) {
      const [, deviceId, passTypeId, serial] = awRegMatch.map(decodeURIComponent);
      const customer = await db.getCustomer(serial);
      const authHeader = String(req.headers.authorization || '');
      if (!customer || authHeader !== `ApplePass ${customer.authToken}`) {
        res.writeHead(401);
        return res.end();
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const { alreadyRegistered } = await db.registerAppleDevice({
          deviceId,
          passTypeId,
          serial,
          pushToken: String(body.pushToken || ''),
        });
        res.writeHead(alreadyRegistered ? 200 : 201);
        return res.end();
      }
      if (method === 'DELETE') {
        await db.unregisterAppleDevice(deviceId, serial);
        res.writeHead(200);
        return res.end();
      }
    }

    const awListMatch = pathname.match(/^\/api\/apple-wallet\/v1\/devices\/([^/]+)\/registrations\/([^/]+)$/);
    if (method === 'GET' && awListMatch) {
      const [, deviceId, passTypeId] = awListMatch.map(decodeURIComponent);
      const since = Number(parsedUrl.searchParams.get('passesUpdatedSince') || 0);
      const rows = await db.listUpdatedSerialsForDevice(deviceId, passTypeId, since);
      if (!rows.length) {
        res.writeHead(204);
        return res.end();
      }
      const latest = Math.max(...rows.map((r) => r.updatedAt));
      return sendJson(res, 200, { serialNumbers: rows.map((r) => r.id), lastUpdated: String(latest) });
    }

    const awPassMatch = pathname.match(/^\/api\/apple-wallet\/v1\/passes\/([^/]+)\/([^/]+)$/);
    if (method === 'GET' && awPassMatch) {
      const [, , serial] = awPassMatch.map(decodeURIComponent);
      const customer = await db.getCustomer(serial);
      const authHeader = String(req.headers.authorization || '');
      if (!customer || authHeader !== `ApplePass ${customer.authToken}`) {
        res.writeHead(401);
        return res.end();
      }
      const branches = await db.listBranches({ activeOnly: true });
      const pkpassBuf = await appleWallet.buildPkpassBuffer({ customer, settings, publicBaseUrl, branches });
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

    // ---- Direct Native Wallet Endpoints (with ALL active branch geofence locations!) ----
    const appleDownloadMatch = pathname.match(/^\/api\/wallet\/apple\/([^/]+)\.pkpass$/);
    if (method === 'GET' && appleDownloadMatch) {
      const cardId = decodeURIComponent(appleDownloadMatch[1]);
      const { customer, verified } = await resolveCard(cardId, settings);
      if (!verified) return sendJson(res, 404, { ok: false, message: 'البطاقة غير موجودة' });
      if (!appleWallet.getStatus().ready) {
        return sendJson(res, 503, { ok: false, code: 'APPLE_NOT_CONFIGURED', message: 'شهادة Apple Wallet غير مضافة بعد.' });
      }
      const branches = await db.listBranches({ activeOnly: true });
      const pkpassBuf = await appleWallet.buildPkpassBuffer({ customer, settings, publicBaseUrl, branches });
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
      const { customer, verified } = await resolveCard(cardId, settings);
      if (!verified) return sendJson(res, 404, { ok: false, message: 'البطاقة غير موجودة' });
      if (!googleWallet.getStatus().ready) {
        return sendJson(res, 503, { ok: false, code: 'GOOGLE_NOT_CONFIGURED', message: 'مفتاح Google Wallet غير مضاف بعد.' });
      }
      const branches = await db.listBranches({ activeOnly: true });
      const saveUrl = googleWallet.createSaveUrl({ customer, settings, publicBaseUrl, branches });
      await db.mutateCustomer(customer.id, (c) => { c.googleWalletAdded = true; });
      // Google ignores the card data in a save link once it already holds that card, so refresh its copy first.
      let timer;
      await Promise.race([
        googleWallet.syncPass({ customer, settings, publicBaseUrl, branches }),
        new Promise((resolve) => { timer = setTimeout(resolve, 6000); }),
      ]);
      clearTimeout(timer);
      res.writeHead(302, { Location: saveUrl, 'Cache-Control': 'no-store' });
      return res.end();
    }

    // -----------------------------------------------------------------------
    // PUBLIC UNIFIED BARCODE SCAN ENDPOINTS (1 Barcode Across All Branches!)
    // -----------------------------------------------------------------------
    if (method === 'POST' && pathname === '/api/stand/scan') {
      const body = await readJsonBody(req);
      const cookies = parseCookies(req);
      const candidates = [
        await resolveCard(body.existingCardId, settings),
        await resolveCard(cookies.afiyetuz_card_id, settings),
      ];
      const claimed = candidates.find((c) => c.verified) || candidates.find((c) => c.legacy);
      const existingCust = claimed ? claimed.customer : null;
      // A bare serial proves nothing: only a cashier may accept it, after checking who it belongs to.
      const unverified = Boolean(claimed && !claimed.verified);
      const validExisting = existingCust ? existingCust.id : '';
      const reqBranch = await resolveScanBranch(body.branchId);
      const plat = detectPlatform(req.headers['user-agent'] || '');

      // STRICT ONCE-PER-DAY CHECK FIRST (even before cashier approval popup!)
      if (existingCust && !unverified && settings.oncePerDay) {
        const scannedToday = await db.hasScannedToday(existingCust.id, todayKey);
        if (scannedToday) {
          return sendJson(res, 200, {
            ok: true,
            status: 'already_scanned_today',
            visitDay: todayKey,
            needsDetails: needsDetails(existingCust),
            customer: publicCustomer(existingCust),
            settings: publicSettings(settings),
          });
        }
      }

      // Mode 1: AUTO MODE (instant stamp, strictly once per day per customer)
      if (settings.standMode === 'auto' && !unverified) {
        const result = await executeUnifiedStandStamp({
          existingCardId: validExisting,
          plat,
          publicBaseUrl,
          branch: reqBranch,
          source: 'stand_stamp',
        });
        const cookieHeader = `afiyetuz_card_id=${encodeURIComponent(result.customer.cardRef)}; Path=${COOKIE_PATH}; Max-Age=315360000; SameSite=Lax${isHttps ? '; Secure' : ''}`;
        return sendJson(res, 200, publicStampResult(result), { 'Set-Cookie': cookieHeader });
      }

      // Mode 2: SECURE MODE — Already armed by a cashier -> Instant stamp & auto-lock!
      const armed = unverified ? null : getActiveArmForBranch(reqBranch ? reqBranch.id : null);
      if (armed) {
        activeArms.delete(armed.key);
        broadcast('stand_disarmed', { branchId: armed.branchId, reason: 'used' }, armed.branchId);
        const actor = await db.getStaffById(armed.userId);
        const branchObj = reqBranch || (armed.branchId ? await db.getBranch(armed.branchId) : null);
        const result = await executeUnifiedStandStamp({
          existingCardId: validExisting,
          plat,
          publicBaseUrl,
          actor,
          branch: branchObj,
          source: 'stand_approved',
        });
        const cookieHeader = `afiyetuz_card_id=${encodeURIComponent(result.customer.cardRef)}; Path=${COOKIE_PATH}; Max-Age=315360000; SameSite=Lax${isHttps ? '; Secure' : ''}`;
        return sendJson(res, 200, publicStampResult(result), { 'Set-Cookie': cookieHeader });
      }

      // Mode 3: SECURE MODE — Send instant live approval request to Cashiers!
      const reqId = crypto.randomBytes(8).toString('base64url');
      const now = Date.now();
      const expiresAt = now + 60000;
      const reqObj = {
        id: reqId,
        existingCardId: validExisting,
        unverified,
        branchId: reqBranch ? reqBranch.id : null,
        branchName: reqBranch ? reqBranch.name : 'الباركود الموحد',
        platform: plat.platform,
        deviceHint: plat.label,
        status: 'pending',
        createdAt: now,
        expiresAt,
        result: null,
      };
      pendingScanRequests.set(reqId, reqObj);

      broadcast(
        'scan_request_created',
        {
          id: reqId,
          existingCardId: validExisting,
          customerName: existingCust ? existingCust.name : '',
          currentStamps: existingCust ? existingCust.stamps : 0,
          isNewCustomer: !existingCust,
          unverified,
          customerPhone: unverified ? existingCust.phone : '',
          branchId: reqObj.branchId,
          branchName: reqObj.branchName,
          deviceHint: plat.label,
          createdAt: now,
          expiresAt,
        },
        reqObj.branchId
      );

      return sendJson(res, 202, {
        ok: true,
        status: 'pending_approval',
        requestId: reqId,
        expiresAt,
        existingCardId: validExisting,
      });
    }

    const standPollMatch = pathname.match(/^\/api\/stand\/request\/([^/]+)$/);
    if (method === 'GET' && standPollMatch) {
      const reqId = decodeURIComponent(standPollMatch[1]);
      const r = pendingScanRequests.get(reqId);
      if (!r) return sendJson(res, 404, { ok: false, status: 'expired' });
      if (r.status === 'approved' && r.result) {
        const cookieHeader = `afiyetuz_card_id=${encodeURIComponent(r.result.customer.cardRef)}; Path=${COOKIE_PATH}; Max-Age=315360000; SameSite=Lax${isHttps ? '; Secure' : ''}`;
        return sendJson(res, 200, publicStampResult(r.result), { 'Set-Cookie': cookieHeader });
      }
      return sendJson(res, 200, { ok: true, status: r.status === 'processing' ? 'pending' : r.status, expiresAt: r.expiresAt });
    }

    // ---- Public Customer Card API (includes active branches + scannedToday flag) ----
    if (method === 'GET' && pathname.startsWith('/api/card/')) {
      const cardId = decodeURIComponent(pathname.slice('/api/card/'.length)).trim();
      const ref = parseCardRef(cardId);
      if (ref && !ref.key) {
        // Same answer whether or not the serial exists.
        return sendJson(res, 403, {
          ok: false,
          code: 'CARD_KEY_REQUIRED',
          message: 'لحماية بطاقتك تم تحديث نظام الروابط — امسح باركود الاستاند عند الكاشير لتفعيل بطاقتك من جديد.',
        });
      }
      const { customer, verified } = await resolveCard(cardId, settings);
      if (!verified) return sendJson(res, 404, { ok: false, message: 'البطاقة غير موجودة' });

      const [qr, branches, scannedToday] = await Promise.all([
        makeQrBundle(cardRef(customer), 240),
        db.listBranches({ activeOnly: true }),
        db.hasScannedToday(customer.id, todayKey),
      ]);
      const appleStatus = { ready: appleWallet.isOffered() };
      const googleStatus = googleWallet.getStatus();
      const plat = detectPlatform(req.headers['user-agent'] || '');

      return sendJson(res, 200, {
        ok: true,
        customer: publicCustomer(customer),
        settings: publicSettings(settings),
        branches,
        scannedToday,
        platform: plat.platform,
        appleWalletReady: appleStatus.ready,
        googleWalletReady: googleStatus.ready,
        applePassUrl: appleStatus.ready ? `${BASE_PATH}/api/wallet/apple/${encodeURIComponent(cardRef(customer))}.pkpass` : '',
        googleWalletUrl: googleStatus.ready ? `${BASE_PATH}/api/wallet/google/${encodeURIComponent(cardRef(customer))}` : '',
        qrSvg: qr.svg,
        qrDataUrl: qr.dataUrl,
        pushKey: webPush.getPublicKey(),
      });
    }

    // ---- The card holder writes their own name and number. Only empty fields are filled, so staff corrections stay ----
    if (method === 'POST' && pathname === '/api/card/details') {
      const body = await readJsonBody(req);
      const { customer, verified } = await resolveCard(body.card, settings);
      if (!verified) return sendJson(res, 404, { ok: false, message: 'البطاقة غير موجودة' });
      const details = readNewCustomerDetails(body);
      const missing = ['name', 'phone'].filter((k) => !details[k]);
      if (missing.length) return sendJson(res, 422, { ok: false, missing, message: 'اكتب اسمك ورقم جوالك.' });
      const { customer: saved, saved: changed } = await db.mutateCustomer(customer.id, (c) => {
        if (c.name && c.phone) return false;
        c.name = c.name || details.name;
        c.phone = c.phone || details.phone;
        return true;
      });
      if (!saved) return sendJson(res, 404, { ok: false, message: 'البطاقة غير موجودة' });
      if (changed) {
        await db.addAuditLog({ action: 'edit_customer', actorName: 'العميل', branchId: saved.homeBranchId || null, customerId: saved.id, stampsAfter: saved.stamps });
        notifyWalletsInBackground(saved, settings, publicBaseUrl);
        await broadcastCustomer('customer_updated', { customer: sanitizeCustomer(saved) }, saved.id, settings);
      }
      return sendJson(res, 200, { ok: true, customer: publicCustomer(saved) });
    }

    // ---- Notifications for the home-screen card. The card's own key proves whose phone this is ----
    if (method === 'POST' && (pathname === '/api/push/subscribe' || pathname === '/api/push/unsubscribe')) {
      const body = await readJsonBody(req);
      const { customer, verified } = await resolveCard(String(body.card || ''), settings);
      if (!verified) return sendJson(res, 404, { ok: false, message: 'البطاقة غير موجودة' });
      if (pathname === '/api/push/unsubscribe') {
        const mine = (await db.listWebPush(customer.id)).find((d) => d.endpoint === body.endpoint);
        if (mine) await db.removeWebPush(mine.endpoint);
        return sendJson(res, 200, { ok: true });
      }
      const phone = webPush.parseSubscription(body.subscription);
      if (!phone) return sendJson(res, 400, { ok: false, message: 'تعذّر تفعيل الإشعارات على هذا الجوال' });
      const { isNew } = await db.saveWebPush({ customerId: customer.id, ...phone });
      if (isNew) {
        pushToPhones(customer, publicBaseUrl, 'تم تفعيل الإشعارات', 'سنخبرك هنا بكل ختم، وعندما تجهز وجبتك المجانية.')
          .catch((e) => console.error('[Web Push]', e.message));
      }
      return sendJson(res, 200, { ok: true });
    }

    // -----------------------------------------------------------------------
    // PROTECTED STAFF / CASHIER / ADMIN ENDPOINTS
    // -----------------------------------------------------------------------
    if (pathname.startsWith('/api/')) {
      const user = await getAuthUser(req);
      if (!user) {
        return sendJson(res, 401, { ok: false, code: 'AUTH_REQUIRED', message: 'الرجاء تسجيل الدخول أولاً' });
      }

      // ---- SSE Live Stream ----
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write('event: connected\ndata: {"ok":true}\n\n');
        const client = { res, user };
        sseClients.add(client);
        req.on('close', () => sseClients.delete(client));
        return;
      }

      // ---- Cashier Bootstrap ----
      if (method === 'GET' && pathname === '/api/bootstrap') {
        const scope = scopeOf(user);
        const standUrl = standUrlFor(publicBaseUrl, user.branchId);
        const [standQr, branches, customers, stats, pendingRequests] = await Promise.all([
          makeQrBundle(standUrl, 360),
          db.listBranches({ activeOnly: false }),
          db.listCustomers({ limit: 400, branchId: scope }),
          statsFor(scope, settings),
          listPendingForUser(user),
        ]);

        return sendJson(res, 200, {
          user: sanitizeUser(user),
          settings,
          publicBaseUrl,
          standUrl,
          standQrSvg: standQr.svg,
          standQrDataUrl: standQr.dataUrl,
          standArm: getArmForUser(user),
          pendingRequests,
          branches,
          walletStatus: { apple: { ready: appleWallet.isOffered() }, google: { ready: googleWallet.getStatus().ready } },
          stats,
          customers: customers.map(sanitizeCustomer),
        });
      }

      // ---- Stand Arm / Disarm (requires canApproveScan) ----
      if (method === 'POST' && pathname === '/api/stand/arm') {
        if (!hasPerm(user, 'canApproveScan')) {
          return sendJson(res, 403, { ok: false, message: 'ليس لديك صلاحية تفعيل الاستاند' });
        }
        const ttlSeconds = Math.max(20, Math.min(300, Number(settings.standArmSeconds) || 90));
        const now = Date.now();
        const key = user.branchId ? `branch:${user.branchId}` : 'global';
        const arm = {
          key,
          userId: user.id,
          userName: user.fullName,
          branchId: user.branchId || null,
          branchName: user.branchName || 'جميع الفروع',
          armedAt: now,
          expiresAt: now + ttlSeconds * 1000,
          ttlSeconds,
        };
        activeArms.set(key, arm);
        broadcast('stand_armed', arm, arm.branchId);
        return sendJson(res, 200, { ok: true, standArm: arm });
      }

      if (method === 'DELETE' && pathname === '/api/stand/arm') {
        const key = user.branchId ? `branch:${user.branchId}` : 'global';
        activeArms.delete(key);
        broadcast('stand_disarmed', { branchId: user.branchId, reason: 'cancelled' }, user.branchId);
        return sendJson(res, 200, { ok: true });
      }

      // ---- Approve / Reject Live Stand Request ----
      const reqActionMatch = pathname.match(/^\/api\/stand\/requests\/([^/]+)\/(approve|reject)$/);
      if (method === 'POST' && reqActionMatch) {
        if (!hasPerm(user, 'canApproveScan')) {
          return sendJson(res, 403, { ok: false, message: 'ليس لديك صلاحية اعتماد المسح' });
        }
        const reqId = decodeURIComponent(reqActionMatch[1]);
        const decision = reqActionMatch[2];
        const r = pendingScanRequests.get(reqId);
        if (!r || r.status !== 'pending') {
          return sendJson(res, 404, { ok: false, message: 'انتهت صلاحية هذا الطلب أو تم التعامل معه مسبقاً' });
        }
        if (decision === 'reject') {
          r.status = 'rejected';
          await db.addAuditLog({
            action: 'stand_rejected',
            actorUserId: user.id,
            actorName: user.fullName,
            branchId: user.branchId,
            branchName: user.branchName || '',
            customerId: r.existingCardId || null,
          });
          broadcast('scan_request_resolved', { id: reqId, status: 'rejected' }, r.branchId);
          return sendJson(res, 200, { ok: true, status: 'rejected' });
        }

        // Claimed before anything is awaited, so a second approval of the same request finds it taken.
        r.status = 'processing';
        const branchObj = r.branchId ? await db.getBranch(r.branchId) : (user.branchId ? await db.getBranch(user.branchId) : null);
        const result = await executeUnifiedStandStamp({
          existingCardId: r.existingCardId,
          plat: { platform: r.platform, label: r.deviceHint },
          publicBaseUrl,
          actor: user,
          branch: branchObj,
          source: 'stand_approved',
        }).catch((err) => {
          r.status = 'pending';
          throw err;
        });
        r.status = 'approved';
        r.result = result;
        broadcast('scan_request_resolved', { id: reqId, status: 'approved' }, r.branchId);
        return sendJson(res, 200, { ok: true, status: result.status, customer: result.customer, stats: await statsFor(scopeOf(user), settings) });
      }

      // ---- Resolve a scanned / typed card code ----
      if (method === 'POST' && pathname === '/api/cards/resolve') {
        const body = await readJsonBody(req);
        const { customer, verified, legacy } = await resolveCard(body.code, settings);
        if (!customer) return sendJson(res, 404, { ok: false, message: 'البطاقة غير موجودة أو الكود غير صحيح' });
        return sendJson(res, 200, { ok: true, customer: sanitizeCustomer(customer), verified, legacy });
      }

      // ---- Customers CRUD (RBAC Protected!) ----
      if (method === 'GET' && pathname === '/api/customers') {
        const customers = await db.listCustomers({
          limit: 100,
          q: String(parsedUrl.searchParams.get('q') || '').slice(0, 80),
          filter: parsedUrl.searchParams.get('filter') || '',
          branchId: scopeOf(user),
          stampsRequired: settings.stampsRequired,
        });
        return sendJson(res, 200, { ok: true, customers: customers.map(sanitizeCustomer) });
      }

      if (method === 'POST' && pathname === '/api/customers') {
        if (!hasPerm(user, 'canManualStamp')) {
          return sendJson(res, 403, { ok: false, message: 'ليس لديك صلاحية تسجيل عميل/ختم يدوياً' });
        }
        const body = await readJsonBody(req);
        // Only the admin may open a card with more than its first stamp
        const maxStamps = Math.max(1, Number(settings.stampsRequired) || 8);
        const initialStamps = user.role === 'admin' ? Math.max(0, Math.min(maxStamps, Math.floor(Number(body.stamps) || 1))) : 1;
        const customer = await db.createCustomer({
          name: body.name || '',
          phone: body.phone || '',
          notes: body.notes || '',
          deviceHint: 'تسجيل كاشير',
          initialStamps,
          branchId: user.branchId,
        });
        await db.addAuditLog({
          action: 'manual_stamp',
          actorUserId: user.id,
          actorName: user.fullName,
          branchId: user.branchId,
          branchName: user.branchName || 'جميع الفروع',
          customerId: customer.id,
          stampsAfter: customer.stamps,
          details: { isNewCustomer: true },
        });
        await broadcastCustomer('customer_updated', { customer: sanitizeCustomer(customer) }, customer.id, settings);
        return sendJson(res, 201, { ok: true, customer: sanitizeCustomer(customer), stats: await statsFor(scopeOf(user), settings) });
      }

      const custMatch = pathname.match(/^\/api\/customers\/([^/]+)(?:\/(stamp|redeem))?$/);
      if (custMatch) {
        const id = decodeURIComponent(custMatch[1]).trim().toUpperCase();
        const action = custMatch[2] || '';
        const customer = await db.getCustomer(id);
        if (!customer) return sendJson(res, 404, { ok: false, message: `لم يتم العثور على البطاقة ${id}` });
        // The button was pressed on figures that have changed since, most likely by a colleague's press.
        const staleReply = (current) => sendJson(res, 409, {
          ok: false,
          code: 'CARD_CHANGED',
          message: 'تغيّر رصيد هذه البطاقة قبل لحظات. راجع الرصيد الجديد ثم أعد المحاولة إذا لزم.',
          customer: sanitizeCustomer(current),
        });

        if (method === 'PATCH' && !action) {
          if (!hasPerm(user, 'canEditCustomer')) {
            return sendJson(res, 403, { ok: false, message: 'ليس لديك صلاحية تعديل بيانات العميل' });
          }
          const body = await readJsonBody(req);
          // Writing a number of stamps gives away free meals, so it is the admin's alone. Staff add stamps one by one.
          const setStamps = typeof body.stamps === 'number' && !Number.isNaN(body.stamps);
          if (setStamps && user.role !== 'admin') {
            return sendJson(res, 403, { ok: false, message: 'تعديل عدد الأختام متاح للأدمن فقط' });
          }
          const { customer: saved } = await db.mutateCustomer(id, (c) => {
            if (typeof body.name === 'string') c.name = body.name.trim();
            if (typeof body.phone === 'string') c.phone = body.phone.trim();
            if (typeof body.notes === 'string') c.notes = body.notes.trim();
            if (setStamps) {
              const maxS = Math.max(1, Number(settings.stampsRequired) || 8);
              c.stamps = Math.max(0, Math.min(maxS, Math.floor(body.stamps)));
            }
          });
          if (!saved) return sendJson(res, 404, { ok: false, message: `لم يتم العثور على البطاقة ${id}` });
          await db.addAuditLog({
            action: 'edit_customer',
            actorUserId: user.id,
            actorName: user.fullName,
            branchId: user.branchId,
            branchName: user.branchName || '',
            customerId: saved.id,
            stampsAfter: saved.stamps,
            details: setStamps ? { stampsBefore: customer.stamps, stampsAfter: saved.stamps } : undefined,
          });
          notifyWalletsInBackground(saved, settings, publicBaseUrl);
          await broadcastCustomer('customer_updated', { customer: sanitizeCustomer(saved) }, id, settings);
          return sendJson(res, 200, { ok: true, customer: sanitizeCustomer(saved), stats: await statsFor(scopeOf(user), settings) });
        }

        if (method === 'DELETE' && !action) {
          if (!hasPerm(user, 'canDeleteCustomer')) {
            return sendJson(res, 403, { ok: false, message: 'حذف البطاقات متاح للأدمن فقط' });
          }
          await db.deleteCustomer(id);
          await db.addAuditLog({
            action: 'delete_customer',
            actorUserId: user.id,
            actorName: user.fullName,
            branchId: user.branchId,
            branchName: user.branchName || '',
            customerId: id,
          });
          await broadcastCustomer('customer_deleted', { id }, id, settings, { everyone: true });
          return sendJson(res, 200, { ok: true, stats: await statsFor(scopeOf(user), settings) });
        }

        if (method === 'POST' && action === 'stamp') {
          if (!hasPerm(user, 'canManualStamp')) {
            return sendJson(res, 403, { ok: false, message: 'ليس لديك صلاحية إضافة ختم يدوي — استخدم مسح الاستاند' });
          }
          const body = await readJsonBody(req);
          const delta = Number(body.delta) === -1 ? -1 : 1;
          let outcome = { unlockedReward: false, bankedExtra: false };
          const change = await db.mutateCustomer(id, (c) => {
            if (Number.isInteger(body.seenVisits) && c.totalVisits !== body.seenVisits) return false;
            if (delta === 1) {
              c.lastBranchId = user.branchId || c.lastBranchId;
              outcome = applyStampMutation(c, settings.stampsRequired);
            } else if (c.stamps > 0) {
              c.stamps -= 1;
              c.totalVisits = Math.max(0, (c.totalVisits || 1) - 1);
            } else if ((c.bankedRewards || 0) > 0) {
              c.bankedRewards -= 1;
              c.stamps = Math.max(0, (Number(settings.stampsRequired) || 8) - 1);
            }
            return true;
          });
          if (!change.customer) return sendJson(res, 404, { ok: false, message: `لم يتم العثور على البطاقة ${id}` });
          if (!change.saved) return staleReply(change.customer);
          const saved = change.customer;
          await db.addAuditLog({
            action: delta === 1 ? 'manual_stamp' : 'undo_stamp',
            actorUserId: user.id,
            actorName: user.fullName,
            branchId: user.branchId,
            branchName: user.branchName || 'جميع الفروع',
            customerId: saved.id,
            stampsAfter: saved.stamps,
          });
          notifyWalletsInBackground(
            saved,
            settings,
            publicBaseUrl,
            ...(delta === 1 ? stampMessage(saved, settings, outcome.unlockedReward, user.branchName) : [])
          );
          await broadcastCustomer('customer_updated', { customer: sanitizeCustomer(saved) }, id, settings);
          return sendJson(res, 200, { ok: true, customer: sanitizeCustomer(saved), ...outcome, stats: await statsFor(scopeOf(user), settings) });
        }

        if (method === 'POST' && action === 'redeem') {
          if (!hasPerm(user, 'canRedeemReward')) {
            return sendJson(res, 403, { ok: false, message: 'ليس لديك صلاحية صرف المكافأة المجانية' });
          }
          const reqS = Math.max(1, Number(settings.stampsRequired) || 8);
          const body = await readJsonBody(req);
          let stale = false;
          const change = await db.mutateCustomer(id, (c) => {
            if (Number.isInteger(body.seenRedeemed) && c.rewardsRedeemed !== body.seenRedeemed) {
              stale = true;
              return false;
            }
            if ((c.bankedRewards || 0) > 0) c.bankedRewards -= 1;
            else if (c.stamps >= reqS) c.stamps = 0;
            else return false;
            c.rewardsRedeemed = (c.rewardsRedeemed || 0) + 1;
            c.lastBranchId = user.branchId || c.lastBranchId;
            c.lastVisitAt = new Date().toISOString();
            return true;
          });
          if (!change.customer) return sendJson(res, 404, { ok: false, message: `لم يتم العثور على البطاقة ${id}` });
          if (stale) return staleReply(change.customer);
          if (!change.saved) {
            return sendJson(res, 400, { ok: false, message: `العميل لديه ${change.customer.stamps} من ${reqS} أختام فقط.`, customer: sanitizeCustomer(change.customer) });
          }
          const saved = change.customer;

          await db.addAuditLog({
            action: 'redeem',
            actorUserId: user.id,
            actorName: user.fullName,
            branchId: user.branchId,
            branchName: user.branchName || 'جميع الفروع',
            customerId: saved.id,
            stampsAfter: saved.stamps,
            details: { rewardTitle: settings.rewardTitle },
          });
          notifyWalletsInBackground(
            saved,
            settings,
            publicBaseUrl,
            'بالعافية! تم صرف وجبتك المجانية',
            `بدأت دورتك الجديدة الآن (${saved.stamps}/${reqS}) في مطعم ${settings.restaurantName}.`
          );
          await broadcastCustomer('customer_redeemed', { customer: sanitizeCustomer(saved) }, id, settings);
          return sendJson(res, 200, { ok: true, customer: sanitizeCustomer(saved), stats: await statsFor(scopeOf(user), settings) });
        }
      }

      // ---- CSV Export ----
      if (method === 'GET' && pathname === '/api/export/csv') {
        if (!hasPerm(user, 'canExportCsv')) {
          return sendJson(res, 403, { ok: false, message: 'ليس لديك صلاحية تصدير البيانات' });
        }
        const customers = await db.listCustomers({ limit: 1000000, branchId: scopeOf(user) });
        const rows = [['رقم البطاقة', 'اسم العميل', 'رقم الجوال', 'الأختام الحالية', 'مكافآت محفوظة', 'إجمالي الزيارات', 'المكافآت المصروفة', 'الجهاز', 'آخر زيارة']];
        for (const c of customers) {
          rows.push([
            c.id, c.name || '', c.phone || '', String(c.stamps || 0), String(c.bankedRewards || 0),
            String(c.totalVisits || 0), String(c.rewardsRedeemed || 0), c.deviceHint || '',
            c.lastVisitAt ? new Date(c.lastVisitAt).toLocaleString('ar-SA') : '',
          ]);
        }
        const csv = '\uFEFF' + rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="afiyetuz-customers-${todayKey}.csv"`,
        });
        return res.end(csv);
      }

      // ---------------------------------------------------------------------
      // ADMIN & BRANCH MANAGER ENDPOINTS (/api/admin/...)
      // ---------------------------------------------------------------------
      if (pathname.startsWith('/api/admin/') || pathname === '/api/settings') {
        const isAdmin = user.role === 'admin';
        const isManager = user.role === 'branch_manager';

        // Settings update (admin only)
        if (method === 'PUT' && pathname === '/api/settings') {
          if (!isAdmin) return sendJson(res, 403, { ok: false, message: 'تعديل إعدادات النظام متاح للأدمن فقط' });
          const body = await readJsonBody(req);
          const patch = {};
          if (typeof body.restaurantName === 'string' && body.restaurantName.trim()) patch.restaurantName = body.restaurantName.trim();
          if (body.stampsRequired !== undefined) patch.stampsRequired = Math.max(2, Math.min(12, Math.floor(Number(body.stampsRequired) || 8)));
          if (typeof body.rewardTitle === 'string' && body.rewardTitle.trim()) patch.rewardTitle = body.rewardTitle.trim();
          if (typeof body.rewardNote === 'string') patch.rewardNote = body.rewardNote.trim();
          if (body.standMode === 'secure' || body.standMode === 'auto') patch.standMode = body.standMode;
          if (typeof body.oncePerDay === 'boolean') patch.oncePerDay = body.oncePerDay;
          if (body.reminderDays !== undefined) patch.reminderDays = Math.max(0, Math.min(180, Math.floor(Number(body.reminderDays) || 0)));
          if (body.standArmSeconds !== undefined) patch.standArmSeconds = Math.max(20, Math.min(300, Math.floor(Number(body.standArmSeconds) || 90)));
          if (typeof body.weeklyOn === 'boolean') {
            const title = String(body.weeklyTitle || '').trim();
            const text = String(body.weeklyBody || '').trim();
            const day = Number(body.weeklyDay);
            const hour = Number(body.weeklyHour);
            if (!title || !text || title.length > 60 || text.length > 160 || !Number.isInteger(day) || day < 0 || day > 6 || !Number.isInteger(hour) || hour < 8 || hour > 21) {
              return sendJson(res, 400, { ok: false, message: 'أكمل العنوان والنص، واختر اليوم والساعة' });
            }
            Object.assign(patch, { weeklyOn: body.weeklyOn, weeklyTitle: title, weeklyBody: text, weeklyDay: day, weeklyHour: hour });
            // Saved after this week's hour has passed: start next week instead of sending at once
            const clock = restaurantTime(settings, Date.now());
            if (body.weeklyOn && clock.getUTCDay() === day && clock.getUTCHours() >= hour) patch.weeklyLastSent = clock.toISOString().slice(0, 10);
          }
          const oldRequired = Math.max(1, Number(settings.stampsRequired) || 8);
          const ruleChanged = (patch.stampsRequired !== undefined && patch.stampsRequired !== oldRequired)
            || (patch.rewardTitle !== undefined && patch.rewardTitle !== settings.rewardTitle);
          if (ruleChanged && patch.rewardNote === undefined) patch.rewardNote = '';
          if (patch.stampsRequired !== undefined) await saveFinishedCards(oldRequired, patch.stampsRequired);
          const updated = await db.updateSettings(patch);
          if (ruleChanged) syncAllBranchLocationsToWallets(updated, publicBaseUrl); // in the background
          await db.addAuditLog({
            action: 'update_settings',
            actorUserId: user.id,
            actorName: user.fullName,
            branchName: 'الإدارة العامة',
            details: patch,
          });
          broadcast('settings_updated', { settings: updated });
          return sendJson(res, 200, { ok: true, settings: updated });
        }

        if (!isAdmin && !isManager) {
          return sendJson(res, 403, { ok: false, message: 'هذه اللوحة مخصصة للإدارة ومديري الفروع فقط' });
        }

        // An offer to every customer who can be notified (admin only)
        if (pathname === '/api/admin/messages' && (method === 'GET' || method === 'POST')) {
          if (!isAdmin) return sendJson(res, 403, { ok: false, message: 'إرسال العروض متاح للأدمن فقط' });
          const targets = await listReachable();
          if (method === 'GET') return sendJson(res, 200, { ok: true, reachable: targets.length });
          const body = await readJsonBody(req);
          const title = String(body.title || '').trim();
          const text = String(body.body || '').trim();
          if (!title || !text || title.length > 60 || text.length > 160) {
            return sendJson(res, 400, { ok: false, message: 'اكتب عنواناً (حتى 60 حرفاً) ونصاً (حتى 160 حرفاً)' });
          }
          if (!targets.length) return sendJson(res, 400, { ok: false, message: 'لا يوجد عملاء فعّلوا الإشعارات بعد' });
          if (messagesRunning) return sendJson(res, 409, { ok: false, message: 'يجري إرسال رسالة أخرى الآن. انتظر دقيقة ثم حاول' });
          messagesRunning = true;
          await db.addAuditLog({
            action: 'send_offer',
            actorUserId: user.id,
            actorName: user.fullName,
            branchName: 'الإدارة العامة',
            details: { title, body: text, customers: targets.length },
          }).catch((e) => console.error('[Audit]', e.message));
          sendToMany(targets, settings, publicBaseUrl, () => [title, text])
            .then((reached) => console.log(`[Offer] ${reached} of ${targets.length} reached`))
            .catch((e) => console.error('[Offer]', e.message))
            .finally(() => { messagesRunning = false; });
          return sendJson(res, 200, { ok: true, customers: targets.length });
        }

        // Admin Overview Bundle
        if (method === 'GET' && pathname === '/api/admin/overview') {
          const scopeBranch = scopeOf(user);
          const standUrl = standUrlFor(publicBaseUrl, user.branchId);
          const [standQr, branches, staff, analytics, auditLogs, customers] = await Promise.all([
            makeQrBundle(standUrl, 380),
            db.listBranches({ activeOnly: false }),
            db.listStaff({ branchId: scopeBranch }),
            db.getAnalytics({ branchId: scopeBranch, todayKey, stampsRequired: settings.stampsRequired }),
            db.listAuditLogs({ branchId: scopeBranch, limit: 120 }),
            db.listCustomers({ limit: 300, branchId: scopeBranch }),
          ]);

          return sendJson(res, 200, {
            user: sanitizeUser(user),
            dbEngine: db.engine,
            settings,
            publicBaseUrl,
            standUrl,
            standQrSvg: standQr.svg,
            standQrDataUrl: standQr.dataUrl,
            isHttps,
            walletStatus: { apple: { ...appleWallet.getStatus(), ready: appleWallet.isOffered() }, google: googleWallet.getStatus() },
            branches,
            staff: staff.map(sanitizeUser),
            analytics,
            auditLogs,
            customers: customers.map(sanitizeCustomer),
            backup: isAdmin ? backup.latestBackup(BACKUPS_DIR) : null,
          });
        }

        // The stand code of one branch, or the shared one
        if (method === 'GET' && pathname === '/api/admin/stand-qr') {
          const asked = Number(parsedUrl.searchParams.get('branchId')) || null;
          const branchId = scopeOf(user) || asked;
          if (branchId && !(await db.getBranch(branchId))) return sendJson(res, 404, { ok: false, message: 'الفرع غير موجود' });
          const url = standUrlFor(publicBaseUrl, branchId);
          const qr = await makeQrBundle(url, 380);
          return sendJson(res, 200, { ok: true, standUrl: url, standQrSvg: qr.svg, standQrDataUrl: qr.dataUrl });
        }

        // Full copy of the data, for keeping outside the hosting
        if (method === 'GET' && pathname === '/api/admin/backup') {
          if (!isAdmin) return sendJson(res, 403, { ok: false, message: 'النسخ الاحتياطي متاح للمدير العام فقط' });
          const file = await backup.buildBackup(db);
          await db.addAuditLog({ action: 'download_backup', actorUserId: user.id, actorName: user.fullName, branchName: 'الإدارة العامة' });
          res.writeHead(200, {
            'Content-Type': 'application/gzip',
            'Content-Disposition': `attachment; filename="afiyetuz-${todayKey}.json.gz"`,
            'Cache-Control': 'no-store',
            'Content-Length': file.length,
          });
          return res.end(file);
        }

        // Audit Log Filter Endpoint
        if (method === 'GET' && pathname === '/api/admin/audit') {
          const branchId = isManager ? user.branchId : (parsedUrl.searchParams.get('branchId') ? Number(parsedUrl.searchParams.get('branchId')) : null);
          const actorUserId = parsedUrl.searchParams.get('actorUserId') ? Number(parsedUrl.searchParams.get('actorUserId')) : null;
          const action = parsedUrl.searchParams.get('action') || '';
          const logs = await db.listAuditLogs({ branchId, actorUserId, action, limit: 200 });
          return sendJson(res, 200, { ok: true, auditLogs: logs });
        }

        // Branches CRUD (Admin only)
        if (method === 'POST' && pathname === '/api/admin/branches') {
          if (!isAdmin) return sendJson(res, 403, { ok: false, message: 'إدارة الفروع متاحة للأدمن فقط' });
          const body = await readJsonBody(req);
          if (!String(body.name || '').trim()) return sendJson(res, 400, { ok: false, message: 'اسم الفرع مطلوب' });
          const branch = await db.createBranch(body);
          await db.addAuditLog({ action: 'create_branch', actorUserId: user.id, actorName: user.fullName, branchId: branch.id, branchName: branch.name });
          syncAllBranchLocationsToWallets(settings, publicBaseUrl);
          return sendJson(res, 201, { ok: true, branch });
        }

        const branchMatch = pathname.match(/^\/api\/admin\/branches\/(\d+)$/);
        if (branchMatch) {
          if (!isAdmin) return sendJson(res, 403, { ok: false, message: 'إدارة الفروع متاحة للأدمن فقط' });
          const bid = Number(branchMatch[1]);
          if (method === 'PATCH') {
            const body = await readJsonBody(req);
            const updated = await db.updateBranch(bid, body);
            if (!updated) return sendJson(res, 404, { ok: false, message: 'الفرع غير موجود' });
            await db.addAuditLog({ action: 'update_branch', actorUserId: user.id, actorName: user.fullName, branchId: updated.id, branchName: updated.name });
            syncAllBranchLocationsToWallets(settings, publicBaseUrl);
            return sendJson(res, 200, { ok: true, branch: updated });
          }
          if (method === 'DELETE') {
            await db.deleteBranch(bid);
            await db.addAuditLog({ action: 'delete_branch', actorUserId: user.id, actorName: user.fullName, branchId: bid, branchName: `#${bid}` });
            syncAllBranchLocationsToWallets(settings, publicBaseUrl);
            return sendJson(res, 200, { ok: true });
          }
        }

        // Push Branch Proximity Geofence Locations to All Wallets Now
        if (method === 'POST' && pathname === '/api/admin/sync-wallet-locations') {
          if (!isAdmin) return sendJson(res, 403, { ok: false, message: 'متاح للأدمن فقط' });
          const result = await syncAllBranchLocationsToWallets(settings, publicBaseUrl);
          return sendJson(res, 200, { ok: true, ...result });
        }

        // Staff / Cashiers RBAC CRUD (Admin only)
        if (method === 'POST' && pathname === '/api/admin/staff') {
          if (!isAdmin) return sendJson(res, 403, { ok: false, message: 'إدارة الكاشيرات متاحة للأدمن فقط' });
          const body = await readJsonBody(req);
          if (!String(body.username || '').trim() || !String(body.fullName || '').trim()) {
            return sendJson(res, 400, { ok: false, message: 'اسم المستخدم والاسم الكامل مطلوبان' });
          }
          const pinError = validateNewPin(body.pin);
          if (pinError) return sendJson(res, 400, { ok: false, message: pinError });
          try {
            const created = await db.createStaff(body);
            await db.addAuditLog({
              action: 'create_staff',
              actorUserId: user.id,
              actorName: user.fullName,
              branchId: created.branchId,
              branchName: created.branchName || 'جميع الفروع',
              details: { username: created.username, role: created.role },
            });
            return sendJson(res, 201, { ok: true, staff: sanitizeUser(created) });
          } catch (err) {
            if (err.code === 'ER_DUP_ENTRY' || err.errno === 1062) {
              return sendJson(res, 409, { ok: false, message: 'اسم المستخدم موجود بالفعل — اختر اسماً آخر' });
            }
            throw err;
          }
        }

        const staffMatch = pathname.match(/^\/api\/admin\/staff\/(\d+)$/);
        if (staffMatch) {
          if (!isAdmin) return sendJson(res, 403, { ok: false, message: 'إدارة الكاشيرات متاحة للأدمن فقط' });
          const sid = Number(staffMatch[1]);
          if (method === 'PATCH') {
            const body = await readJsonBody(req);
            if (sid === user.id && body.isActive === false) {
              return sendJson(res, 400, { ok: false, message: 'لا يمكنك تعطيل حسابك الحالي' });
            }
            if (body.pin && String(body.pin).trim()) {
              const pinError = validateNewPin(body.pin);
              if (pinError) return sendJson(res, 400, { ok: false, message: pinError });
            }
            const updated = await db.updateStaff(sid, body, { keepSessionId: parseCookies(req).afiyetuz_session || '' });
            if (!updated) return sendJson(res, 404, { ok: false, message: 'الموظف غير موجود' });
            await db.addAuditLog({
              action: 'update_staff',
              actorUserId: user.id,
              actorName: user.fullName,
              branchId: updated.branchId,
              branchName: updated.branchName || '',
              details: { username: updated.username, role: updated.role, isActive: updated.isActive },
            });
            return sendJson(res, 200, { ok: true, staff: sanitizeUser(updated) });
          }
          if (method === 'DELETE') {
            if (sid === user.id) return sendJson(res, 400, { ok: false, message: 'لا يمكنك حذف حسابك الحالي' });
            await db.deleteStaff(sid);
            await db.addAuditLog({ action: 'delete_staff', actorUserId: user.id, actorName: user.fullName, details: { staffId: sid } });
            return sendJson(res, 200, { ok: true });
          }
        }
      }

      return sendJson(res, 404, { ok: false, message: 'API route not found' });
    }

    // ---- HTML Routes ----
    if (method === 'GET' && (pathname === '/' || pathname === '/cashier')) {
      return serveFile(req, res, path.join(PUBLIC_DIR, 'cashier.html'));
    }
    if (method === 'GET' && pathname === '/admin') {
      return serveFile(req, res, path.join(PUBLIC_DIR, 'admin.html'));
    }
    if (method === 'GET' && pathname === '/scan') {
      return serveFile(req, res, path.join(PUBLIC_DIR, 'scan.html'));
    }
    if (method === 'GET' && pathname === '/privacy') {
      return serveFile(req, res, path.join(PUBLIC_DIR, 'privacy.html'));
    }
    if (method === 'GET' && pathname === '/claim') {
      return serveFile(req, res, path.join(PUBLIC_DIR, 'claim.html'));
    }
    if (method === 'GET' && pathname === '/card.webmanifest') {
      const manifest = JSON.parse(rewriteTextForBasePath(fs.readFileSync(path.join(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8'), '.webmanifest'));
      const ref = parseCardRef(parsedUrl.searchParams.get('id') || '');
      if (ref && ref.key) manifest.start_url = `${BASE_PATH}/card?id=${encodeURIComponent(`${ref.id}-${ref.key}`)}`;
      res.writeHead(200, { 'Content-Type': MIME_TYPES['.webmanifest'], 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(manifest));
    }
    if (method === 'GET' && pathname === '/card') {
      if (detectPlatform(req.headers['user-agent'] || '').platform === 'ios') {
        // An iPhone home-screen icon has its own empty storage and opens the manifest's start_url, so each card
        // gets a manifest that opens that card. Apple allows notifications only for icons made with a manifest.
        const ref = parseCardRef(parsedUrl.searchParams.get('id') || '');
        const link = ref && ref.key ? `<link rel="manifest" href="/card.webmanifest?id=${encodeURIComponent(`${ref.id}-${ref.key}`)}">` : '';
        const html = fs.readFileSync(path.join(PUBLIC_DIR, 'card.html'), 'utf8').replace(/<link rel="manifest"[^>]*>/, link);
        res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'], 'Cache-Control': 'no-cache', Vary: 'User-Agent' });
        return res.end(rewriteTextForBasePath(addVersions(html), '.html'));
      }
      return serveFile(req, res, path.join(PUBLIC_DIR, 'card.html'));
    }

    // ---- Static Files ----
    const safeRel = path.normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '');
    const fullPath = path.join(PUBLIC_DIR, safeRel);
    if (fullPath.startsWith(PUBLIC_DIR)) {
      return serveFile(req, res, fullPath);
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  } catch (err) {
    console.error('[HTTP Error]', err);
    sendJson(res, 500, { ok: false, message: 'حدث خطأ داخلي في الخادم', error: err.message });
  }
});

// Boot Database then start HTTP server
async function revokeCommonPinSessions() {
  // Sessions opened with a default/guessable PIN may not belong to the real employee.
  for (const u of await db.listStaff()) {
    if (!hasCommonLegacyPin(u)) continue;
    await db.deleteUserSessions(u.id);
    console.warn(`[SECURITY] الحساب ${u.username} يستخدم رمزاً سهل التخمين — سيُطلب تغييره عند الدخول.`);
  }
}

db.init()
  .then(revokeCommonPinSessions)
  .then(applyEightStamps)
  .then(() => webPush.init(DATA_DIR))
  .then(() => {
    setInterval(() => sendWeeklyMessage().catch((e) => console.error('[Weekly]', e.message)), 5 * 60000).unref();
    setInterval(() => remindAbsentCustomers().catch((e) => console.error('[Reminders]', e.message)), 30 * 60000).unref();
    backup.scheduleDailyBackups(db, BACKUPS_DIR, async () => getTodayKey((await db.getSettings()).timezoneOffsetHours));
    server.listen(PORT, HOST, () => {
      const apple = appleWallet.getStatus();
      const google = googleWallet.getStatus();
      console.log('');
      console.log('==============================================================');
      console.log('   منصة ولاء عافيتوز AFIYETUZ — متعددة الفروع + أدمن + MySQL');
      console.log('==============================================================');
      console.log(`   العنوان والمنفذ:    http://${HOST}:${PORT}${BASE_PATH}`);
      console.log(`   قاعدة البيانات:     ${db.engine === 'mysql' ? 'MySQL / MariaDB (متصل)' : 'وضع محلي JSON (أضف MYSQL_HOST للربط)'}`);
      console.log(`   لوحة الأدمن:        http://localhost:${PORT}${BASE_PATH}/admin  (admin)`);
      console.log(`   تطبيق الكاشير:      http://localhost:${PORT}${BASE_PATH}/cashier (cashier1)`);
      console.log(`   الباركود الموحد:    http://localhost:${PORT}${BASE_PATH}/scan`);
      console.log(`   Apple Wallet:       ${apple.ready ? `READY (${apple.mode})` : 'بانتظار شهادة Apple أو WALLETWALLET_API_KEY'}`);
      console.log(`   Google Wallet:      ${google.ready ? 'READY' : 'بانتظار مفتاح Google'}`);
      console.log('==============================================================');
      console.log('');
    });
  })
  .catch((err) => {
    console.error('[BOOT ERROR] Failed to initialize database:', err);
    process.exit(1);
  });
