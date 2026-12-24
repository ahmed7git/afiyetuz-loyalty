'use strict';

/*
 * Puts a backup back. Stop the site first, then from the project folder:
 *   node tools/restore-backup.js data/backups/afiyetuz-2026-12-24.json.gz          shows what is inside
 *   node tools/restore-backup.js data/backups/afiyetuz-2026-12-24.json.gz --yes    replaces the current data
 * The current data is saved to data/backups first. Everyone has to sign in again afterwards.
 */
const fs = require('fs');
const path = require('path');

// The same settings the site uses, from .env or the environment
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
}

const { createDb, BACKUPS_DIR } = require('../lib/db');
const { buildBackup, readBackup, writeBackupFile } = require('../lib/backup');

const count = (b) => (b.tables
  ? { customers: b.tables.customers.length, staff: b.tables.staff_users.length, branches: b.tables.branches.length }
  : { customers: Object.keys(b.state.customers).length, staff: b.state.staff.length, branches: b.state.branches.length });

(async () => {
  const file = process.argv[2];
  if (!file) throw new Error('اكتب مسار ملف النسخة الاحتياطية');
  const backup = await readBackup(fs.readFileSync(file));
  const n = count(backup);
  console.log(`النسخة: ${backup.createdAt}  العملاء: ${n.customers}  الموظفون: ${n.staff}  الفروع: ${n.branches}`);

  const db = createDb();
  if (db.engine !== backup.engine) throw new Error(`النسخة من ${backup.engine} والنظام الحالي ${db.engine}. تأكد من إعدادات MYSQL في الطرفية`);
  if (process.argv[3] !== '--yes') {
    console.log('لم يتغير شيء. أضف --yes لاستبدال البيانات الحالية بهذه النسخة.');
    return db.close();
  }
  await db.init();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  console.log('حُفظت البيانات الحالية في:', writeBackupFile(BACKUPS_DIR, `before-restore-${stamp}.json.gz`, await buildBackup(db)));
  await db.importAll(backup);
  console.log('تمت الاستعادة. شغّل الموقع من جديد.');
  await db.close();
  process.exit(0);
})().catch((err) => {
  console.error('لم تتم الاستعادة:', err.message);
  process.exit(1);
});
