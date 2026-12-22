import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [command, arg1, arg2] = process.argv.slice(2);

function escapeSqlString(val) {
  return val.replaceAll("'", "''");
}

if (command === 'backup') {
  if (!arg1 || !arg2) {
    console.error('Usage: node sqlite-backup-helper.mjs backup <sourceDbPath> <destDbPath>');
    process.exit(2);
  }
  const src = path.resolve(arg1);
  const dst = path.resolve(arg2);
  if (!fs.existsSync(src)) {
    console.error(`Source database not found: ${src}`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (fs.existsSync(dst)) {
    fs.unlinkSync(dst);
  }

  const db = new DatabaseSync(src, { readOnly: false });
  try {
    db.exec('PRAGMA busy_timeout = 10000;');
    // VACUUM INTO creates a crash-consistent, compacted, WAL-free snapshot safely even under active traffic
    db.exec(`VACUUM INTO '${escapeSqlString(dst)}';`);
  } finally {
    db.close();
  }

  const checkDb = new DatabaseSync(dst, { readOnly: true });
  try {
    const res = checkDb.prepare('PRAGMA integrity_check;').get();
    if (!res || res.integrity_check !== 'ok') {
      console.error(`Backup integrity check failed: ${JSON.stringify(res)}`);
      process.exit(1);
    }
    const users = checkDb.prepare('SELECT COUNT(*) AS c FROM users').get();
    const panes = checkDb.prepare('SELECT COUNT(*) AS c FROM panes').get();
    const assets = checkDb.prepare('SELECT COUNT(*) AS c FROM assets').get();
    console.log(
      JSON.stringify({
        ok: true,
        integrity: res.integrity_check,
        counts: {
          users: Number(users?.c ?? 0),
          panes: Number(panes?.c ?? 0),
          assets: Number(assets?.c ?? 0),
        },
      }),
    );
  } finally {
    checkDb.close();
  }
} else if (command === 'verify') {
  if (!arg1) {
    console.error('Usage: node sqlite-backup-helper.mjs verify <dbPath>');
    process.exit(2);
  }
  const target = path.resolve(arg1);
  if (!fs.existsSync(target)) {
    console.error(`Database not found: ${target}`);
    process.exit(1);
  }
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    const res = db.prepare('PRAGMA integrity_check;').get();
    if (!res || res.integrity_check !== 'ok') {
      console.error(`Integrity check failed: ${JSON.stringify(res)}`);
      process.exit(1);
    }
    const users = db.prepare('SELECT COUNT(*) AS c FROM users').get();
    const panes = db.prepare('SELECT COUNT(*) AS c FROM panes').get();
    const assets = db.prepare('SELECT COUNT(*) AS c FROM assets').get();
    console.log(
      JSON.stringify({
        ok: true,
        integrity: res.integrity_check,
        counts: {
          users: Number(users?.c ?? 0),
          panes: Number(panes?.c ?? 0),
          assets: Number(assets?.c ?? 0),
        },
      }),
    );
  } finally {
    db.close();
  }
} else {
  console.error('Unknown command. Use "backup" or "verify".');
  process.exit(2);
}
