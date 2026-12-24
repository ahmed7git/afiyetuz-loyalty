'use strict';

/*
 * Daily copy of the shop's data in data/backups, one compressed file a day for the last 14 days.
 * tools/restore-backup.js puts one back.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const FORMAT = 'afiyetuz-backup-1';
const KEEP_DAYS = 14;
const DAILY_NAME = /^afiyetuz-\d{4}-\d{2}-\d{2}\.json\.gz$/;

async function buildBackup(db) {
  const data = await db.exportAll();
  return gzip(JSON.stringify({ format: FORMAT, engine: db.engine, createdAt: new Date().toISOString(), ...data }));
}

async function readBackup(buffer) {
  const parsed = JSON.parse((await gunzip(buffer)).toString('utf8'));
  if (parsed.format !== FORMAT) throw new Error('هذا الملف ليس نسخة احتياطية من نظام عافيتوز');
  return parsed;
}

// Written beside the final name first, so a crash never leaves half a file that looks complete.
function writeBackupFile(dir, name, buffer) {
  const target = path.join(dir, name);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, buffer, { mode: 0o600 });
  fs.renameSync(tmp, target);
  return target;
}

function listDaily(dir) {
  return fs.readdirSync(dir).filter((f) => DAILY_NAME.test(f)).sort();
}

function latestBackup(dir) {
  const name = listDaily(dir).pop();
  if (!name) return null;
  const st = fs.statSync(path.join(dir, name));
  return { name, size: st.size, createdAt: st.mtime.toISOString() };
}

async function runDailyBackup(db, dir, dayKey) {
  const name = `afiyetuz-${dayKey}.json.gz`;
  if (fs.existsSync(path.join(dir, name))) return false;
  writeBackupFile(dir, name, await buildBackup(db));
  for (const old of listDaily(dir).slice(0, -KEEP_DAYS)) fs.unlinkSync(path.join(dir, old));
  return true;
}

// Checks every hour rather than at a fixed time: hosting may stop the app while nobody uses it.
function scheduleDailyBackups(db, dir, getDayKey) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const day = await getDayKey();
      if (await runDailyBackup(db, dir, day)) console.log(`[Backup] ${day} saved`);
    } catch (err) {
      console.error('[Backup] failed:', err.message);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 5000);
  setInterval(tick, 3600 * 1000);
}

module.exports = { buildBackup, readBackup, writeBackupFile, latestBackup, runDailyBackup, scheduleDailyBackups };
