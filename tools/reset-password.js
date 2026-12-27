'use strict';

/*
 * A forgotten password cannot be read back, only replaced. From the project folder on the server:
 *   node tools/reset-password.js admin             sets a new password for this account
 *   node tools/reset-password.js abdo --new-admin  opens a new admin account, if the name is free
 * It asks for the password twice and never shows it. Customers and stamps are not touched.
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');

// The same settings the site uses, from .env or the environment
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
}

let hidden = false;
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
const write = rl._writeToOutput.bind(rl);
rl._writeToOutput = (text) => { if (!hidden) write(text); };
const lines = [];
const waiting = [];
rl.on('line', (line) => { if (waiting.length) waiting.shift()(line); else lines.push(line); });
rl.on('SIGINT', () => { console.log('\nStopped. Nothing was changed.'); process.exit(1); });

async function ask(question, secret = false) {
  process.stdout.write(question);
  hidden = secret;
  const answer = lines.length ? lines.shift() : await new Promise((resolve) => waiting.push(resolve));
  hidden = false;
  if (secret) process.stdout.write('\n');
  return answer.trim();
}

(async () => {
  const username = String(process.argv[2] || '').trim().toLowerCase();
  const local = process.argv.includes('--local');
  if (!/^[a-z0-9._-]{2,64}$/.test(username)) throw new Error('Write the username, for example: node tools/reset-password.js admin');

  // The hosting panel gives its settings to the site only, so SSH may not have them
  if (!local) {
    const settings = [['MYSQL_HOST', 'DB_HOST', 'MySQL host: '], ['MYSQL_DATABASE', 'DB_NAME', 'Database name: '], ['MYSQL_USER', 'DB_USER', 'Database user: '], ['MYSQL_PASSWORD', 'DB_PASSWORD', 'Database password (hidden): ']];
    if (settings.some(([a, b]) => !process.env[a] && !process.env[b])) console.log('Database settings are not visible here. Copy them from Web > Sites > Environment.');
    for (const [a, b, question] of settings) {
      if (!process.env[a] && !process.env[b]) process.env[a] = await ask(question, a === 'MYSQL_PASSWORD');
    }
  }

  const { createDb, validateNewPin } = require('../lib/db');
  const db = createDb();
  if (db.engine !== 'mysql' && !local) throw new Error('No database settings were given. Nothing was changed.');
  await db.init();
  const user = await db.getStaffByUsername(username);
  const create = process.argv.includes('--new-admin');
  if (!user && !create) throw new Error(`There is no account named ${username}. Nothing was changed.`);
  if (user && create) throw new Error(`The name ${username} is taken. Run it without --new-admin to change its password.`);

  console.log(user ? `Account: ${username} (${user.role})` : `New admin account: ${username}`);
  const pin = await ask('New password, 6 digits or more (hidden): ', true);
  if (validateNewPin(pin)) throw new Error('Too short or too easy. Use 6 digits or more, not in a row. Nothing was changed.');
  if ((await ask('Type it again (hidden): ', true)) !== pin) throw new Error('The two are different. Nothing was changed.');

  if (user) await db.updateStaff(user.id, { pin, isActive: true });
  else await db.createStaff({ username, fullName: username, role: 'admin', pin });
  await db.addAuditLog({ action: user ? 'update_staff' : 'create_staff', actorName: 'SSH', details: { username } });
  console.log(`Done. Sign in as ${username} with the new password.`);
  await db.close();
  process.exit(0);
})().catch((err) => {
  console.error(`\n${err.message}`);
  process.exit(1);
});
