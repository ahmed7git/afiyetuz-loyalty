'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http2 = require('http2');
const JSZip = require('jszip');
const forge = require('node-forge');
const { cardRef } = require('./db');

const ROOT_DIR = path.join(__dirname, '..');
const CERTS_DIR = path.join(ROOT_DIR, 'certs');
const WALLET_ASSETS_DIR = path.join(ROOT_DIR, 'public', 'assets', 'wallet');
const STRIPS_DIR = path.join(ROOT_DIR, 'public', 'assets', 'wallet-art');

function readPemFromEnvOrFile(envB64, envRaw, envPath, defaultFile) {
  if (process.env[envB64]) {
    return Buffer.from(process.env[envB64], 'base64').toString('utf8');
  }
  if (process.env[envRaw]) {
    return process.env[envRaw].replace(/\\n/g, '\n');
  }
  const filePath = process.env[envPath] || path.join(CERTS_DIR, defaultFile);
  if (fs.existsSync(filePath)) {
    return fs.readFileSync(filePath, 'utf8');
  }
  return '';
}

const WALLETWALLET_ENDPOINT = 'https://api.walletwallet.dev/api/pkpass';
const VALID_COLOR_PRESETS = new Set(['dark', 'blue', 'green', 'red', 'purple', 'orange']);
const WW_PASS_CACHE = new Map();
const WW_CACHE_MAX = 200;

function getConfig() {
  const teamId = (process.env.APPLE_TEAM_ID || '').trim();
  const passTypeId = (process.env.APPLE_PASS_TYPE_ID || '').trim();
  const signerCertPem = readPemFromEnvOrFile(
    'APPLE_SIGNER_CERT_B64',
    'APPLE_SIGNER_CERT',
    'APPLE_SIGNER_CERT_PATH',
    'signerCert.pem'
  );
  const signerKeyPem = readPemFromEnvOrFile(
    'APPLE_SIGNER_KEY_B64',
    'APPLE_SIGNER_KEY',
    'APPLE_SIGNER_KEY_PATH',
    'signerKey.pem'
  );
  const wwdrCertPem = readPemFromEnvOrFile(
    'APPLE_WWDR_CERT_B64',
    'APPLE_WWDR_CERT',
    'APPLE_WWDR_CERT_PATH',
    'wwdr.pem'
  );
  const keyPassphrase = process.env.APPLE_SIGNER_KEY_PASSPHRASE || '';
  const walletWalletKey = (process.env.WALLETWALLET_API_KEY || '').trim();
  const walletWalletPro = String(process.env.WALLETWALLET_PRO || '').trim().toLowerCase() === 'true';
  const rawPreset = (process.env.WALLETWALLET_COLOR_PRESET || 'red').trim().toLowerCase();
  const walletWalletColorPreset = VALID_COLOR_PRESETS.has(rawPreset) ? rawPreset : 'red';

  return {
    teamId,
    passTypeId,
    signerCertPem,
    signerKeyPem,
    wwdrCertPem,
    keyPassphrase,
    walletWalletKey,
    walletWalletPro,
    walletWalletColorPreset,
  };
}

function getStatus() {
  const cfg = getConfig();
  const missing = [];
  if (!cfg.teamId) missing.push('APPLE_TEAM_ID');
  if (!cfg.passTypeId) missing.push('APPLE_PASS_TYPE_ID');
  if (!cfg.signerCertPem) missing.push('signerCert.pem / APPLE_SIGNER_CERT_B64');
  if (!cfg.signerKeyPem) missing.push('signerKey.pem / APPLE_SIGNER_KEY_B64');
  if (!cfg.wwdrCertPem) missing.push('wwdr.pem / APPLE_WWDR_CERT_B64');

  if (missing.length === 0) {
    return {
      ready: true,
      mode: 'native',
      passTypeId: cfg.passTypeId,
      missing: [],
    };
  }
  if (cfg.walletWalletKey) {
    return {
      ready: true,
      mode: 'walletwallet',
      passTypeId: 'walletwallet.dev',
      missing: [],
    };
  }
  return {
    ready: false,
    mode: 'none',
    passTypeId: cfg.passTypeId || 'pass.com.afiyetuz.loyalty',
    missing: [...missing, 'OR WALLETWALLET_API_KEY'],
  };
}

// Artwork exists for 2 to 12 stamps, the range the settings allow
function stripName(stamps, required) {
  const req = Math.max(2, Math.min(12, required));
  return `strip-${Math.max(0, Math.min(req, stamps))}-of-${req}`;
}

// The free WalletWallet plan allows no logo, images or brand colour, so its pass is not offered to customers.
// Setting WALLETWALLET_PRO=true or adding an Apple certificate brings the button back.
function isOffered() {
  const { ready, mode } = getStatus();
  return ready && (mode === 'native' || getConfig().walletWalletPro);
}

function resolveStripFiles(stamps, required) {
  const name = stripName(stamps, required);
  return {
    strip1x: path.join(STRIPS_DIR, `${name}.png`),
    strip2x: path.join(STRIPS_DIR, `${name}@2x.png`),
  };
}

function createDetachedSignature(manifestBuffer, cfg) {
  const signerCert = forge.pki.certificateFromPem(cfg.signerCertPem);
  const wwdrCert = forge.pki.certificateFromPem(cfg.wwdrCertPem);
  const privateKey = cfg.keyPassphrase
    ? forge.pki.decryptRsaPrivateKey(cfg.signerKeyPem, cfg.keyPassphrase)
    : forge.pki.privateKeyFromPem(cfg.signerKeyPem);

  if (!privateKey) {
    throw new Error('Failed to load Apple signer private key (check passphrase/PEM format)');
  }

  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(manifestBuffer.toString('binary'), 'raw');
  p7.addCertificate(signerCert);
  p7.addCertificate(wwdrCert);
  p7.addSigner({
    key: privateKey,
    certificate: signerCert,
    digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() },
    ],
  });
  p7.sign({ detached: true });

  const derBytes = forge.asn1.toDer(p7.toAsn1()).getBytes();
  return Buffer.from(derBytes, 'binary');
}

function buildStampDots(stamps, required, isComplete) {
  if (isComplete) return '★ اكتملت — وجبتك مجانية!';
  const filled = Math.max(0, Math.min(required, stamps));
  const empty = Math.max(0, required - filled);
  return `${'● '.repeat(filled)}${'○ '.repeat(empty)}`.trim();
}

async function buildWalletWalletPkpassBuffer({ customer, settings, publicBaseUrl, branches = [], cfg }) {
  const required = Math.max(1, Number(settings.stampsRequired) || 8);
  const stamps = Math.max(0, Number(customer.stamps) || 0);
  const banked = Math.max(0, Number(customer.bankedRewards) || 0);
  const isComplete = stamps >= required || banked > 0;
  const remaining = Math.max(0, required - stamps);

  const activeBranches = (branches || []).filter((b) => b && b.isActive !== false);
  const branchNamesText = activeBranches
    .map((b) => (b.city ? `${b.name} (${b.city})` : b.name))
    .join(' • ');

  const cacheKey = [
    customer.id,
    stamps,
    banked,
    required,
    customer.name || '',
    customer.totalVisits || 1,
    cfg.walletWalletColorPreset,
    cfg.walletWalletPro ? 'pro' : 'free',
    branchNamesText,
  ].join('|');

  if (WW_PASS_CACHE.has(cacheKey)) {
    return WW_PASS_CACHE.get(cacheKey);
  }

  const orgName = `${settings.restaurantName || 'عافيتوز'} ${settings.restaurantNameEn || 'AFIYETUZ'}`.trim().slice(0, 64);
  const logoText = (settings.restaurantName || 'عافيتوز').trim().slice(0, 64);
  const liveCardUrl = publicBaseUrl && publicBaseUrl.startsWith('https://')
    ? `${publicBaseUrl.replace(/\/$/, '')}/card?id=${encodeURIComponent(cardRef(customer))}`
    : '';

  // Keep headerFields(1) + secondaryFields(2) + backFields(<=5) <= 8 (well under WalletWallet's 10-field combined cap)
  const backFields = [
    {
      label: 'عرض الولاء الموحد',
      value: (
        settings.rewardNote ||
        `اجمع ${required} أختام في أي فرع من فروع ${logoText} واحصل على ${settings.rewardTitle || 'الوجبة التاسعة مجاناً'}`
      ).slice(0, 256),
    },
  ];
  if (branchNamesText) {
    backFields.push({ label: 'فروعنا المشاركة', value: branchNamesText.slice(0, 256) });
  }
  backFields.push({ label: 'إجمالي الزيارات', value: String(customer.totalVisits || 1) });
  backFields.push({ label: 'رقم البطاقة الموحد', value: String(customer.id).slice(0, 64) });
  if (liveCardUrl) {
    backFields.push({ label: 'عرض البطاقة المباشرة', value: liveCardUrl.slice(0, 256) });
  }

  const payload = {
    barcodeValue: cardRef(customer),
    barcodeFormat: 'QR',
    barcodeAltText: String(customer.id),
    logoText,
    organizationName: orgName,
    description: `بطاقة ولاء مطعم ${logoText}`.slice(0, 128),
    colorPreset: cfg.walletWalletColorPreset,
    sharingProhibited: true,
    headerFields: [
      {
        label: 'الأختام',
        value: `${stamps} / ${required}`,
      },
    ],
    primaryFields: [
      {
        label: 'أختام عافيتوز',
        value: buildStampDots(stamps, required, isComplete),
      },
    ],
    secondaryFields: [
      {
        label: 'صاحب البطاقة',
        value: (customer.name || 'عضو عافيتوز').slice(0, 256),
      },
      {
        label: 'حالة المكافأة',
        value: (
          isComplete
            ? `${settings.rewardTitle || 'وجبتك المجانية'} جاهزة!`
            : `متبقي ${remaining} ${remaining === 1 ? 'ختم' : 'أختام'}`
        ).slice(0, 256),
      },
    ],
    backFields,
  };

  // Optional Pro-plan enhancements when WALLETWALLET_PRO=true
  if (cfg.walletWalletPro && publicBaseUrl && publicBaseUrl.startsWith('https://')) {
    const base = publicBaseUrl.replace(/\/$/, '');
    payload.color = '#FFFFFF';
    payload.logoURL = `${base}/assets/wallet-art/google-logo.png`;
    payload.stripURL = `${base}/assets/wallet-art/${stripName(stamps, required)}@2x.png`;

    const geoLocations = activeBranches
      .filter((b) => b.latitude !== null && b.longitude !== null && !Number.isNaN(Number(b.latitude)) && !Number.isNaN(Number(b.longitude)))
      .slice(0, 10)
      .map((b) => ({
        latitude: Number(b.latitude),
        longitude: Number(b.longitude),
        relevantText: (b.proximityMessage || `أنت بالقرب من مطعم ${logoText} — ${b.name}!`).slice(0, 128),
      }));
    if (geoLocations.length > 0) {
      payload.locations = geoLocations;
    }
  }

  const res = await fetch(WALLETWALLET_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.walletWalletKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/vnd.apple.pkpass, application/json',
      'User-Agent': 'AfiyetuzLoyalty/1.0',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`WalletWallet API error (${res.status}): ${errText.slice(0, 300)}`);
  }

  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  let pkpassBuf;
  if (contentType.includes('application/json')) {
    const data = await res.json();
    if (!data || !data.applePass) {
      throw new Error('WalletWallet API JSON response did not include applePass');
    }
    pkpassBuf = Buffer.from(data.applePass, 'base64');
  } else {
    pkpassBuf = Buffer.from(await res.arrayBuffer());
  }

  if (pkpassBuf.length < 4 || pkpassBuf[0] !== 0x50 || pkpassBuf[1] !== 0x4b) {
    throw new Error('WalletWallet API returned an invalid .pkpass archive');
  }

  if (WW_PASS_CACHE.size >= WW_CACHE_MAX) {
    const oldestKey = WW_PASS_CACHE.keys().next().value;
    if (oldestKey !== undefined) WW_PASS_CACHE.delete(oldestKey);
  }
  WW_PASS_CACHE.set(cacheKey, pkpassBuf);
  return pkpassBuf;
}

async function buildPkpassBuffer({ customer, settings, publicBaseUrl, branches = [] }) {
  const cfg = getConfig();
  const status = getStatus();
  if (!status.ready) {
    throw new Error(`Apple Wallet not configured. Missing: ${status.missing.join(', ')}`);
  }
  if (status.mode === 'walletwallet') {
    return buildWalletWalletPkpassBuffer({ customer, settings, publicBaseUrl, branches, cfg });
  }

  const required = Math.max(1, Number(settings.stampsRequired) || 8);
  const stamps = Math.max(0, Number(customer.stamps) || 0);
  const banked = Math.max(0, Number(customer.bankedRewards) || 0);
  const isComplete = stamps >= required || banked > 0;
  const remaining = Math.max(0, required - stamps);

  const activeBranches = (branches || []).filter((b) => b && b.isActive !== false);
  const branchNamesText = activeBranches.map((b) => b.city ? `${b.name} (${b.city})` : b.name).join(' • ');

  const passJson = {
    formatVersion: 1,
    passTypeIdentifier: cfg.passTypeId,
    serialNumber: customer.id,
    teamIdentifier: cfg.teamId,
    organizationName: `${settings.restaurantName || 'عافيتوز'} ${settings.restaurantNameEn || 'AFIYETUZ'}`.trim(),
    description: `بطاقة ولاء مطعم ${settings.restaurantName || 'عافيتوز'}`,
    logoText: settings.restaurantName || 'عافيتوز',
    backgroundColor: 'rgb(255, 255, 255)',
    foregroundColor: 'rgb(33, 23, 20)',
    labelColor: 'rgb(220, 86, 45)',
    barcodes: [
      {
        message: cardRef(customer),
        format: 'PKBarcodeFormatQR',
        messageEncoding: 'iso-8859-1',
        altText: customer.id,
      },
    ],
    barcode: {
      message: cardRef(customer),
      format: 'PKBarcodeFormatQR',
      messageEncoding: 'iso-8859-1',
      altText: customer.id,
    },
    storeCard: {
      headerFields: [
        {
          key: 'stamps',
          label: 'الأختام',
          value: `${stamps} / ${required}`,
          changeMessage: 'تم تحديث رصيد أختامك في عافيتوز إلى %@',
        },
      ],
      secondaryFields: [
        {
          key: 'member',
          label: 'صاحب البطاقة',
          value: customer.name || 'عضو عافيتوز',
        },
        {
          key: 'rewardStatus',
          label: 'حالة المكافأة',
          value: isComplete
            ? `${settings.rewardTitle || 'وجبتك المجانية'} جاهزة!`
            : `متبقي ${remaining} ${remaining === 1 ? 'ختم' : 'أختام'}`,
          changeMessage: '%@',
        },
      ],
      backFields: [
        {
          key: 'offer',
          label: 'عرض الولاء الموحد',
          value: settings.rewardNote || `اجمع ${required} أختام في أي فرع من فروع ${settings.restaurantName || 'عافيتوز'} واحصل على ${settings.rewardTitle || 'الوجبة التاسعة مجاناً'}`,
        },
        ...(branchNamesText ? [{ key: 'branches', label: 'فروعنا المشاركة', value: branchNamesText }] : []),
        {
          key: 'visits',
          label: 'إجمالي الزيارات',
          value: String(customer.totalVisits || 1),
        },
        {
          key: 'redeemed',
          label: 'الوجبات المجانية المصروفة',
          value: String(customer.rewardsRedeemed || 0),
        },
        {
          key: 'serial',
          label: 'رقم البطاقة الموحد',
          value: customer.id,
        },
      ],
    },
  };

  // Geofence lock-screen proximity notifications near ANY Afiyetuz branch (up to Apple's 10-location max)
  const geoLocations = activeBranches
    .filter((b) => b.latitude !== null && b.longitude !== null && !Number.isNaN(Number(b.latitude)) && !Number.isNaN(Number(b.longitude)))
    .slice(0, 10)
    .map((b) => ({
      latitude: Number(b.latitude),
      longitude: Number(b.longitude),
      relevantText: b.proximityMessage || `أنت بالقرب من مطعم ${settings.restaurantName || 'عافيتوز'} — ${b.name}! تفضّل واجمع ختمك اليوم`,
    }));

  if (geoLocations.length > 0) {
    passJson.locations = geoLocations;
    passJson.maxDistance = 150;
  }

  // Only attach webServiceURL when hosted over public HTTPS (Apple Wallet requirement)
  if (publicBaseUrl && publicBaseUrl.startsWith('https://') && customer.authToken) {
    passJson.webServiceURL = `${publicBaseUrl.replace(/\/$/, '')}/api/apple-wallet`;
    passJson.authenticationToken = customer.authToken;
  }

  const files = new Map();
  files.set('pass.json', Buffer.from(JSON.stringify(passJson, null, 2), 'utf8'));

  const assetPairs = [
    ['icon.png', path.join(WALLET_ASSETS_DIR, 'icon.png')],
    ['icon@2x.png', path.join(WALLET_ASSETS_DIR, 'icon@2x.png')],
    ['icon@3x.png', path.join(WALLET_ASSETS_DIR, 'icon@3x.png')],
    ['logo.png', path.join(WALLET_ASSETS_DIR, 'logo.png')],
    ['logo@2x.png', path.join(WALLET_ASSETS_DIR, 'logo@2x.png')],
    ['logo@3x.png', path.join(WALLET_ASSETS_DIR, 'logo@3x.png')],
  ];
  const { strip1x, strip2x } = resolveStripFiles(stamps, required);
  assetPairs.push(['strip.png', strip1x]);
  assetPairs.push(['strip@2x.png', strip2x]);

  for (const [entryName, filePath] of assetPairs) {
    if (fs.existsSync(filePath)) {
      files.set(entryName, fs.readFileSync(filePath));
    }
  }

  // Build manifest.json (SHA-1 of every file)
  const manifest = {};
  for (const [name, buf] of files.entries()) {
    manifest[name] = crypto.createHash('sha1').update(buf).digest('hex');
  }
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
  const signatureBuf = createDetachedSignature(manifestBuf, cfg);

  const zip = new JSZip();
  for (const [name, buf] of files.entries()) {
    zip.file(name, buf);
  }
  zip.file('manifest.json', manifestBuf);
  zip.file('signature', signatureBuf);

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// Push silent APNs notification to every iPhone holding this pass so Wallet refreshes live!
async function sendPushUpdates(pushTokens = []) {
  const cfg = getConfig();
  const status = getStatus();
  if (!pushTokens.length || status.mode !== 'native') return { sent: 0 };

  return new Promise((resolve) => {
    let sent = 0;
    let client;
    try {
      client = http2.connect('https://api.push.apple.com', {
        cert: cfg.signerCertPem,
        key: cfg.signerKeyPem,
        passphrase: cfg.keyPassphrase || undefined,
      });
    } catch (err) {
      console.error('[APNs] connect error:', err.message);
      return resolve({ sent: 0, error: err.message });
    }

    client.on('error', (err) => {
      console.error('[APNs] client error:', err.message);
      try { client.close(); } catch {}
      resolve({ sent, error: err.message });
    });

    let pending = pushTokens.length;
    const doneOne = () => {
      pending -= 1;
      if (pending <= 0) {
        try { client.close(); } catch {}
        resolve({ sent });
      }
    };

    for (const token of pushTokens) {
      const req = client.request({
        ':method': 'POST',
        ':path': `/3/device/${token}`,
        'apns-topic': cfg.passTypeId,
        'apns-push-type': 'background',
      });
      req.setEncoding('utf8');
      req.on('response', (headers) => {
        if (Number(headers[':status']) === 200) sent += 1;
      });
      req.on('end', doneOne);
      req.on('error', doneOne);
      req.end('{}');
    }
  });
}

module.exports = {
  getStatus,
  isOffered,
  buildPkpassBuffer,
  sendPushUpdates,
};
