'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http2 = require('http2');
const JSZip = require('jszip');
const forge = require('node-forge');

const ROOT_DIR = path.join(__dirname, '..');
const CERTS_DIR = path.join(ROOT_DIR, 'certs');
const WALLET_ASSETS_DIR = path.join(ROOT_DIR, 'public', 'assets', 'wallet');
const STRIPS_DIR = path.join(ROOT_DIR, 'public', 'assets', 'strips');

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

  return { teamId, passTypeId, signerCertPem, signerKeyPem, wwdrCertPem, keyPassphrase };
}

function getStatus() {
  const cfg = getConfig();
  const missing = [];
  if (!cfg.teamId) missing.push('APPLE_TEAM_ID');
  if (!cfg.passTypeId) missing.push('APPLE_PASS_TYPE_ID');
  if (!cfg.signerCertPem) missing.push('signerCert.pem / APPLE_SIGNER_CERT_B64');
  if (!cfg.signerKeyPem) missing.push('signerKey.pem / APPLE_SIGNER_KEY_B64');
  if (!cfg.wwdrCertPem) missing.push('wwdr.pem / APPLE_WWDR_CERT_B64');
  return {
    ready: missing.length === 0,
    passTypeId: cfg.passTypeId || 'pass.com.afiyetuz.loyalty',
    missing,
  };
}

function resolveStripFiles(stamps, required) {
  const clampedReq = [4, 5, 6].includes(required) ? required : 5;
  const clampedStamps = Math.max(0, Math.min(clampedReq, Math.round((stamps / Math.max(1, required)) * clampedReq)));
  return {
    strip1x: path.join(STRIPS_DIR, `strip-${clampedStamps}-of-${clampedReq}.png`),
    strip2x: path.join(STRIPS_DIR, `strip-${clampedStamps}-of-${clampedReq}@2x.png`),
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

async function buildPkpassBuffer({ customer, settings, publicBaseUrl, branches = [] }) {
  const cfg = getConfig();
  const status = getStatus();
  if (!status.ready) {
    throw new Error(`Apple Wallet not configured. Missing: ${status.missing.join(', ')}`);
  }

  const required = Math.max(1, Number(settings.stampsRequired) || 5);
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
    backgroundColor: 'rgb(33, 19, 15)',
    foregroundColor: 'rgb(253, 248, 243)',
    labelColor: 'rgb(244, 185, 138)',
    barcodes: [
      {
        message: customer.id,
        format: 'PKBarcodeFormatQR',
        messageEncoding: 'iso-8859-1',
        altText: customer.id,
      },
    ],
    barcode: {
      message: customer.id,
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
          value: settings.rewardNote || `اجمع ${required} أختام في أي فرع من فروع ${settings.restaurantName || 'عافيتوز'} واحصل على ${settings.rewardTitle || 'الوجبة السادسة مجاناً'}`,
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
  if (!pushTokens.length || !getStatus().ready) return { sent: 0 };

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
  buildPkpassBuffer,
  sendPushUpdates,
};
