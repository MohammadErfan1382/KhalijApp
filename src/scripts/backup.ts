/**
 * پشتیبان‌گیری و بازیابی پایگاه‌داده.
 *
 *   bun run src/scripts/backup.ts                 → ساخت نسخه پشتیبان و بازبینی آن
 *   bun run src/scripts/backup.ts --restore FILE  → بازیابی از فایل پشتیبان
 *
 * پشتیبان با VACUUM INTO گرفته می‌شود تا پایگاه‌داده در حال استفاده هم نسخه‌ای
 * سازگار و بدون قفل‌شدگی تولید کند. پیش از بازیابی، از فایل جاری یک پشتیبان
 * ایمنی گرفته می‌شود.
 */
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { config } from '../config';

export type Counts = {
  items: number;
  markets: number;
  users: number;
  cashRates: number;
  publishedCash: number;
  routes: number;
  publishedFees: number;
  audit: number;
};

export function countRows(path: string): Counts {
  const d = new Database(path, { readonly: true });
  try {
    const one = (sql: string) => d.query<{ c: number }, []>(sql).get()!.c;
    return {
      items: one('SELECT COUNT(*) AS c FROM item'),
      markets: one('SELECT COUNT(*) AS c FROM market'),
      users: one('SELECT COUNT(*) AS c FROM app_user'),
      cashRates: one('SELECT COUNT(*) AS c FROM cash_rate'),
      publishedCash: one(`SELECT COUNT(*) AS c FROM cash_rate_version WHERE status = 'published'`),
      routes: one('SELECT COUNT(*) AS c FROM transfer_route'),
      publishedFees: one(`SELECT COUNT(*) AS c FROM transfer_fee_version WHERE status = 'published'`),
      audit: one('SELECT COUNT(*) AS c FROM audit_event'),
    };
  } finally {
    d.close();
  }
}

export function integrityOk(path: string): boolean {
  const d = new Database(path, { readonly: true });
  try {
    const row = d.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get();
    return row?.integrity_check === 'ok';
  } finally {
    d.close();
  }
}

export function backup(target?: string): { file: string; counts: Counts; integrity: boolean } {
  const file = target ?? join(process.cwd(), 'backups', `khalij-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`);
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) unlinkSync(file);
  const src = new Database(config.dbPath);
  try {
    src.run('PRAGMA wal_checkpoint(TRUNCATE);');
    src.run(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  } finally {
    src.close();
  }
  const integrity = integrityOk(file);
  const counts = countRows(file);
  if (!integrity) throw new Error('بازبینی یکپارچگی نسخه پشتیبان ناموفق بود.');
  return { file, counts, integrity };
}

export function restore(file: string): { counts: Counts; integrity: boolean; safetyBackup: string | null } {
  const source = resolve(file);
  if (!existsSync(source)) throw new Error(`فایل پشتیبان پیدا نشد: ${source}`);
  if (!integrityOk(source)) throw new Error('فایل پشتیبان سالم نیست (integrity_check).');
  let safetyBackup: string | null = null;
  if (existsSync(config.dbPath)) safetyBackup = backup().file;
  mkdirSync(dirname(config.dbPath), { recursive: true });
  copyFileSync(source, config.dbPath);
  for (const suffix of ['-wal', '-shm']) {
    const p = config.dbPath + suffix;
    if (existsSync(p)) unlinkSync(p);
  }
  return { counts: countRows(config.dbPath), integrity: integrityOk(config.dbPath), safetyBackup };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === '--restore') {
    const file = args[1];
    if (!file) {
      console.error('مسیر فایل پشتیبان را بدهید: --restore backups/file.sqlite');
      process.exit(1);
    }
    const result = restore(file);
    console.log(`بازیابی انجام شد از: ${resolve(file)}`);
    if (result.safetyBackup) console.log(`پشتیبان ایمنی از پایگاه‌داده قبلی: ${result.safetyBackup}`);
    console.log(`یکپارچگی: ${result.integrity ? 'سالم' : 'ناموفق'}`);
    console.log(`تعداد ردیف‌ها: ${JSON.stringify(result.counts)}`);
    if (!result.integrity) process.exit(1);
  } else {
    if (!existsSync(config.dbPath)) {
      console.error(`پایگاه‌داده پیدا نشد: ${config.dbPath} (ابتدا migrate/seed را اجرا کنید)`);
      process.exit(1);
    }
    const result = backup();
    console.log(`نسخه پشتیبان ساخته شد: ${result.file} (${statSync(result.file).size} بایت)`);
    console.log(`یکپارچگی: ${result.integrity ? 'سالم' : 'ناموفق'}`);
    console.log(`تعداد ردیف‌ها: ${JSON.stringify(result.counts)}`);
  }
}
