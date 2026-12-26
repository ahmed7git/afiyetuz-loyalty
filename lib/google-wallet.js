'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { cardRef } = require('./db');

const ROOT_DIR = path.join(__dirname, '..');
const CERTS_DIR = path.join(ROOT_DIR, 'certs');
const WALLET_API_BASE = 'https://walletobjects.googleapis.com/walletobjects/v1';

let cachedAccessToken = null;
let cachedAccessTokenExpiry = 0;
let classEnsured = false;

function loadServiceAccount() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (raw) {
    try {
      const text = raw.trim().startsWith('{')
        ? raw.trim()
        : Buffer.from(raw.trim(), 'base64').toString('utf8');
      return JSON.parse(text);
    } catch (err) {
      console.error('[Google Wallet] Invalid GOOGLE_SERVICE_ACCOUNT_JSON:', err.message);
      return null;
    }
  }
  const filePath = process.env.GOOGLE_SERVICE_ACCOUNT_PATH || path.join(CERTS_DIR, 'google-service-account.json');
  if (fs.existsSync(filePath)) {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      console.error('[Google Wallet] Invalid service account JSON file:', err.message);
      return null;
    }
  }
  return null;
}

function getConfig() {
  const issuerId = (process.env.GOOGLE_WALLET_ISSUER_ID || '').trim();
  const classSuffix = (process.env.GOOGLE_WALLET_CLASS_SUFFIX || 'afiyetuz_loyalty_v1').trim();
  const sa = loadServiceAccount();
  return { issuerId, classSuffix, sa };
}

function getStatus() {
  const cfg = getConfig();
  const missing = [];
  if (!cfg.issuerId) missing.push('GOOGLE_WALLET_ISSUER_ID');
  if (!cfg.sa || !cfg.sa.client_email || !cfg.sa.private_key) {
    missing.push('certs/google-service-account.json / GOOGLE_SERVICE_ACCOUNT_JSON');
  }
  return {
    ready: missing.length === 0,
    issuerId: cfg.issuerId || '',
    missing,
  };
}

function base64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signJwtRS256(payload, privateKeyPem) {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = base64url(JSON.stringify(payload));
  const unsigned = `${header}.${body}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(unsigned), privateKeyPem);
  return `${unsigned}.${base64url(sig)}`;
}

function sanitizeId(str) {
  return String(str || '').replace(/[^a-zA-Z0-9._-]/g, '_');
}

// Google keeps a copy of every image by URL: raise this whenever the artwork changes
const ART_VERSION = 3;

function resolveHeroImageUrl(stamps, required, publicBaseUrl) {
  // Artwork exists for 2 to 12 stamps, the range the settings allow
  const req = Math.max(2, Math.min(12, required));
  const filled = Math.max(0, Math.min(req, stamps));
  return `${publicBaseUrl.replace(/\/$/, '')}/assets/wallet-art/hero-${filled}-of-${req}.png?v=${ART_VERSION}`;
}

function extractGeoLocations(branches = []) {
  return (branches || [])
    .filter((b) => b && b.isActive !== false && b.latitude !== null && b.longitude !== null && !Number.isNaN(Number(b.latitude)) && !Number.isNaN(Number(b.longitude)))
    .map((b) => ({
      latitude: Number(b.latitude),
      longitude: Number(b.longitude),
    }));
}

function buildLoyaltyClass(cfg, settings, publicBaseUrl, branches = []) {
  const classId = `${cfg.issuerId}.${cfg.classSuffix}`;
  const base = publicBaseUrl.replace(/\/$/, '');
  const restName = settings.restaurantName || 'عافيتوز';
  const restEn = settings.restaurantNameEn || 'AFIYETUZ';
  const countryCode = (process.env.GOOGLE_WALLET_COUNTRY || 'YE').trim().toUpperCase();
  const locations = extractGeoLocations(branches);

  const cls = {
    id: classId,
    issuerName: `${restName} ${restEn}`.trim(),
    programName: `بطاقة ولاء ${restName}`,
    programLogo: {
      sourceUri: { uri: `${base}/assets/wallet-art/google-logo.png?v=${ART_VERSION}` },
      contentDescription: { defaultValue: { language: 'ar', value: `شعار مطعم ${restName}` } },
    },
    hexBackgroundColor: '#FFFFFF',
    reviewStatus: 'UNDER_REVIEW',
    countryCode,
    discoverableProgram: {
      state: 'LIVE',
      merchantSignupInfo: {
        signupWebsite: { uri: `${base}/scan` },
      },
      merchantSigninInfo: {
        signinWebsite: { uri: `${base}/card` },
      },
    },
  };
  if (locations.length > 0) {
    cls.merchantLocations = locations.slice(0, 10); // Google refuses more. The older "locations" field alerts nobody.
  }
  return cls;
}

function buildLoyaltyObject(cfg, customer, settings, publicBaseUrl, branches = []) {
  const classId = `${cfg.issuerId}.${cfg.classSuffix}`;
  const objectId = `${cfg.issuerId}.${sanitizeId(customer.id)}`;
  const required = Math.max(1, Number(settings.stampsRequired) || 8);
  const stamps = Math.max(0, Number(customer.stamps) || 0);
  const banked = Math.max(0, Number(customer.bankedRewards) || 0);
  const isComplete = stamps >= required || banked > 0;
  const remaining = Math.max(0, required - stamps);

  const obj = {
    id: objectId,
    classId,
    state: 'ACTIVE',
    accountId: customer.id,
    accountName: customer.name || 'عضو عافيتوز',
    heroImage: {
      sourceUri: { uri: resolveHeroImageUrl(stamps, required, publicBaseUrl) },
      contentDescription: {
        defaultValue: { language: 'ar', value: `أختام عافيتوز: ${stamps} من ${required}` },
      },
    },
    loyaltyPoints: {
      label: 'الأختام',
      balance: { string: `${stamps} من ${required}` },
    },
    secondaryLoyaltyPoints: {
      label: 'المكافأة',
      balance: {
        string: isComplete
          ? `${settings.rewardTitle || 'وجبة مجانية'} جاهزة!`
          : `متبقي ${remaining} ${remaining === 1 ? 'ختم' : 'أختام'}`,
      },
    },
    barcode: {
      type: 'QR_CODE',
      value: cardRef(customer),
      alternateText: customer.id,
    },
    textModulesData: [
      {
        id: 'offer',
        header: 'عرض الولاء الموحد',
        body: settings.rewardNote || `اجمع ${required} أختام في أي فرع واحصل على ${settings.rewardTitle || 'الوجبة التاسعة مجاناً'}`,
      },
      {
        id: 'visits',
        header: 'إجمالي الزيارات',
        body: String(customer.totalVisits || 1),
      },
    ],
  };
  return obj;
}

// Instant "Save to Google Wallet" signed link (customer taps once -> added directly to Google Wallet!)
function createSaveUrl({ customer, settings, publicBaseUrl, branches = [] }) {
  const cfg = getConfig();
  const status = getStatus();
  if (!status.ready) {
    throw new Error(`Google Wallet not configured. Missing: ${status.missing.join(', ')}`);
  }

  const loyaltyClass = buildLoyaltyClass(cfg, settings, publicBaseUrl, branches);
  const loyaltyObject = buildLoyaltyObject(cfg, customer, settings, publicBaseUrl, branches);

  const origins = [];
  if (publicBaseUrl && publicBaseUrl.startsWith('http')) {
    try { origins.push(new URL(publicBaseUrl).origin); } catch {}
  }

  const claims = {
    iss: cfg.sa.client_email,
    aud: 'google',
    typ: 'savetowallet',
    iat: Math.floor(Date.now() / 1000),
    origins,
    payload: {
      loyaltyClasses: [loyaltyClass],
      loyaltyObjects: [loyaltyObject],
    },
  };

  const token = signJwtRS256(claims, cfg.sa.private_key);
  return `https://pay.google.com/gp/v/save/${token}`;
}

async function getAccessToken(sa) {
  if (cachedAccessToken && Date.now() < cachedAccessTokenExpiry) {
    return cachedAccessToken;
  }
  const now = Math.floor(Date.now() / 1000);
  const assertion = signJwtRS256(
    {
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/wallet_object.issuer',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    },
    sa.private_key
  );

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(`Google OAuth failed: ${data.error_description || data.error || res.status}`);
  }
  cachedAccessToken = data.access_token;
  cachedAccessTokenExpiry = Date.now() + 50 * 60 * 1000;
  return cachedAccessToken;
}

// Creates the shared class, or brings its colours, logo and locations up to date.
async function upsertClass(headers, classObj) {
  const url = `${WALLET_API_BASE}/loyaltyClass/${encodeURIComponent(classObj.id)}`;
  const { reviewStatus, ...patchBody } = classObj;
  const send = (target, method, body) => fetch(target, { method, headers, body: JSON.stringify(body) });

  let res = await send(url, 'PATCH', patchBody);
  let error = '';
  const explain = async () => {
    const text = await res.text();
    let message = text;
    try { message = JSON.parse(text).error.message || text; } catch {}
    error = `${res.status}: ${String(message).slice(0, 200)}`;
    console.error('[Google Wallet] class update refused:', error);
  };
  if (res.status === 400) {
    // Some class states only accept an edit that is submitted for review again
    await explain();
    res = await send(url, 'PATCH', classObj);
  }
  if (res.status === 400) {
    // One refused optional field rejects the whole edit, so make sure at least the look goes through
    await explain();
    const { hexBackgroundColor, programLogo, programName, issuerName } = classObj;
    res = await send(url, 'PATCH', { hexBackgroundColor, programLogo, programName, issuerName, reviewStatus });
  }
  if (res.status === 404) res = await send(`${WALLET_API_BASE}/loyaltyClass`, 'POST', classObj);
  if (!res.ok) {
    await explain();
    return { ok: false, error };
  }
  const saved = await res.json().catch(() => ({}));
  console.log(`[Google Wallet] class saved: colour ${saved.hexBackgroundColor || '?'}, review ${saved.reviewStatus || '?'}, branches ${(saved.merchantLocations || []).length}`);
  return { ok: true, error: '', branches: (saved.merchantLocations || []).length };
}

// Syncs updated stamp count, branch geofence locations, and hero banner live to Google Wallet
async function syncPass({ customer, settings, publicBaseUrl, branches = [], notifyHeader, notifyBody }) {
  const cfg = getConfig();
  if (!getStatus().ready || !publicBaseUrl || !publicBaseUrl.startsWith('https://')) {
    return { synced: false };
  }

  try {
    const token = await getAccessToken(cfg.sa);
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const classObj = buildLoyaltyClass(cfg, settings, publicBaseUrl, branches);
    if (!classEnsured) {
      classEnsured = (await upsertClass(headers, classObj)).ok;
    }

    const loyaltyObj = buildLoyaltyObject(cfg, customer, settings, publicBaseUrl, branches);
    // Each stamp sends a message; keep only the latest instead of a growing list on the card
    if (notifyHeader && notifyBody) loyaltyObj.messages = [];
    const patchRes = await fetch(`${WALLET_API_BASE}/loyaltyObject/${encodeURIComponent(loyaltyObj.id)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(loyaltyObj),
    });

    let saved = patchRes;
    if (patchRes.status === 404) {
      saved = await fetch(`${WALLET_API_BASE}/loyaltyObject`, {
        method: 'POST',
        headers,
        body: JSON.stringify(loyaltyObj),
      });
    }
    if (!saved.ok) throw new Error(`card ${customer.id} not saved (${saved.status}): ${(await saved.text()).slice(0, 300)}`);

    if (notifyHeader && notifyBody) {
      await fetch(`${WALLET_API_BASE}/loyaltyObject/${encodeURIComponent(loyaltyObj.id)}/addMessage`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          message: {
            id: `msg_${Date.now()}`,
            header: notifyHeader,
            body: notifyBody,
            messageType: 'TEXT_AND_NOTIFY',
          },
        }),
      });
    }

    return { synced: true };
  } catch (err) {
    console.error('[Google Wallet] syncPass error:', err.message);
    return { synced: false, error: err.message };
  }
}

// Updates geofence branch locations on the shared LoyaltyClass for all Android pass holders at once
async function syncClassLocations({ settings, publicBaseUrl, branches = [] }) {
  const cfg = getConfig();
  if (!getStatus().ready || !publicBaseUrl || !publicBaseUrl.startsWith('https://')) {
    return { synced: false };
  }
  try {
    const token = await getAccessToken(cfg.sa);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const classObj = buildLoyaltyClass(cfg, settings, publicBaseUrl, branches);
    const result = await upsertClass(headers, classObj);
    classEnsured = result.ok;
    return { synced: result.ok, error: result.error, branches: result.branches || 0 };
  } catch (err) {
    console.error('[Google Wallet] syncClassLocations error:', err.message);
    return { synced: false, error: err.message };
  }
}

module.exports = {
  getStatus,
  createSaveUrl,
  syncPass,
  syncClassLocations,
};
