/**
 * Read-only raw-data backup of every base table in schema `public`.
 *
 *   DB_URL='postgresql://postgres.<ref>:<PASSWORD>@aws-0-us-west-2.pooler.supabase.com:5432/postgres' \
 *     node data/backup-supabase.mjs
 *
 * Writes backups/<UTC stamp>/<table>.json + manifest.json (git-ignored).
 * Safety: session is read-only (SELECTs only); never touches the `auth` schema;
 * columns whose name looks like an email are excluded; logs counts only.
 */
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const dbUrl = process.env.DB_URL;
if (!dbUrl) {
  console.error('DB_URL is not set (Supabase pooler connection string).');
  process.exit(1);
}
const EMAIL_COL = /e[-_]?mail/i;
const q = (id) => '"' + id.replace(/"/g, '""') + '"';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stamp = new Date().toISOString().slice(0, 16).replace(/:/g, '').replace(/(\d{2})(\d{2})$/, '$1$2');
// e.g. 2026-12-01T1530Z
const folder = `${stamp}Z`;
const outDir = path.join(root, 'backups', folder);
fs.mkdirSync(outDir, { recursive: true });

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const write = (name, data) => {
  const text = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(path.join(outDir, name), text);
  return sha(text);
};

const client = new pg.Client({ connectionString: dbUrl, ssl: { rejectUnauthorized: false } });
await client.connect();
await client.query('set default_transaction_read_only = on');

const tables = (await client.query(
  `select table_name from information_schema.tables
   where table_schema='public' and table_type='BASE TABLE' order by 1`)).rows.map((r) => r.table_name);

const manifest = { timestamp: new Date().toISOString(), project_ref: 'nczxyombguocejgurwop', tables: {}, excluded_columns: {} };

for (const t of tables) {
  const cols = (await client.query(
    `select column_name from information_schema.columns
     where table_schema='public' and table_name=$1 order by ordinal_position`, [t])).rows.map((r) => r.column_name);
  const keep = cols.filter((c) => !EMAIL_COL.test(c));
  const dropped = cols.filter((c) => EMAIL_COL.test(c));
  if (dropped.length) manifest.excluded_columns[t] = dropped;
  const { rows } = await client.query(`select ${keep.map(q).join(', ')} from public.${q(t)}`);
  const hash = write(`${t}.json`, rows);
  manifest.tables[t] = { rows: rows.length, sha256: hash };
  console.log(`${t}: ${rows.length} rows`);
}

try {
  const { rows } = await client.query('select * from cron.job');
  const hash = write('cron.job.json', rows);
  manifest.tables['cron.job'] = { rows: rows.length, sha256: hash };
  console.log(`cron.job: ${rows.length} rows`);
} catch { /* cron schema not readable: skip silently */ }

fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
await client.end();
console.log(`backup written to ${outDir}`);
