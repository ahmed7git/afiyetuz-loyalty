'use strict';
/*
 * Notifications for the card on the phone's home screen (Web Push, RFC 8291 and RFC 8292).
 * Free, with no outside account: the message goes from this server to the phone maker's push service, encrypted.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// The address comes from the visitor's browser, so only the real push services are ever contacted.
const PUSH_HOSTS = [/(^|\.)push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^jmt17\.google\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const unb64 = (text) => Buffer.from(String(text || ''), 'base64url');

let keys = null;

// Made once and kept beside the data. A new pair would silence every phone until its card is opened again.
function init(dataDir) {
  const file = path.join(dataDir, 'web-push-keys.json');
  if (!fs.existsSync(file)) {
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = pair.privateKey.export({ format: 'jwk' });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(jwk), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }
  const jwk = JSON.parse(fs.readFileSync(file, 'utf8'));
  keys = {
    privateKey: crypto.createPrivateKey({ key: jwk, format: 'jwk' }),
    publicKey: b64(Buffer.concat([Buffer.from([4]), unb64(jwk.x), unb64(jwk.y)])),
  };
}

const getPublicKey = () => (keys ? keys.publicKey : '');

function parseSubscription(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || sub.endpoint.length > 1000 || !sub.keys) return null;
  let url;
  try { url = new URL(sub.endpoint); } catch { return null; }
  if (url.protocol !== 'https:' || url.port || url.username || !PUSH_HOSTS.some((h) => h.test(url.hostname))) return null;
  const p256dh = unb64(sub.keys.p256dh);
  const auth = unb64(sub.keys.auth);
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) return null;
  return { endpoint: url.href, p256dh: b64(p256dh), auth: b64(auth) };
}

function encrypt(text, sub, { ecdh = crypto.createECDH('prime256v1'), salt = crypto.randomBytes(16) } = {}) {
  let own;
  try { own = ecdh.getPublicKey(); } catch { own = ecdh.generateKeys(); }
  const theirs = unb64(sub.p256dh);
  const hkdf = (ikm, s, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, len));
  const ikm = hkdf(ecdh.computeSecret(theirs), unb64(sub.auth), Buffer.concat([Buffer.from('WebPush: info\0'), theirs, own]), 32);
  const cipher = crypto.createCipheriv('aes-128-gcm',
    hkdf(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), hkdf(ikm, salt, 'Content-Encoding: nonce\0', 12));
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(4096);
  return Buffer.concat([salt, size, Buffer.from([own.length]), own, body]);
}

function authorization(endpoint, contact) {
  const part = (o) => b64(JSON.stringify(o));
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: contact,
  })}`;
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64(sig)}, k=${keys.publicKey}`;
}

// Returns 'sent', 'gone' (the phone removed the card or its permission), 'refused' (trying again is useless) or 'failed'
async function sendOnce(sub, message, contact) {
  try {
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: authorization(sub.endpoint, contact),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '86400',
        Urgency: 'high',
      },
      body: encrypt(JSON.stringify(message), sub),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) return 'sent';
    if (res.status === 404 || res.status === 410) return 'gone';
    if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 413) {
      console.error(`[Web Push] ${new URL(sub.endpoint).hostname} refused ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return 'refused';
    }
    console.error(`[Web Push] ${new URL(sub.endpoint).hostname} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  } catch (err) {
    console.error('[Web Push]', err.message);
  }
  return 'failed';
}

// A slow or busy push service gets two more chances. Every try carries the same id, so a phone shows it once.
async function send(sub, message, contact) {
  const once = { ...message, id: crypto.randomUUID() };
  for (const wait of [0, 2000, 8000]) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    const result = await sendOnce(sub, once, contact);
    if (result !== 'failed') return result;
  }
  return 'failed';
}

module.exports = { init, getPublicKey, parseSubscription, encrypt, send };
