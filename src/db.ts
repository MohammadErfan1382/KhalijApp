import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from './config';

let database: Database | null = null;

export function db(): Database {
  if (!database) openDb(config.dbPath);
  return database!;
}

export function openDb(path: string): Database {
  if (database) {
    try {
      database.close();
    } catch {
      /* ignore */
    }
  }
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const d = new Database(path, { create: true });
  d.run('PRAGMA journal_mode = WAL;');
  d.run('PRAGMA foreign_keys = ON;');
  d.run('PRAGMA busy_timeout = 5000;');
  database = d;
  return d;
}

export function closeDb(): void {
  if (database) {
    try {
      database.close();
    } catch {
      /* ignore */
    }
  }
  database = null;
}

export function migrationsDir(): string {
  return join(process.cwd(), 'migrations');
}

export function migrate(d: Database = db()): string[] {
  d.run(`CREATE TABLE IF NOT EXISTS schema_migration (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  );`);
  const applied = new Set(
    d.query<{ name: string }, []>('SELECT name FROM schema_migration').all().map((r) => r.name),
  );
  const dir = migrationsDir();
  if (!existsSync(dir)) throw new Error(`پوشه migration پیدا نشد: ${dir}`);
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const newly: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(dir, file), 'utf8');
    d.transaction(() => {
      d.exec(sql);
      d.run('INSERT INTO schema_migration (name, applied_at) VALUES (?, ?)', [file, now()]);
    }).immediate();
    newly.push(file);
  }
  return newly;
}

export function now(): string {
  return new Date().toISOString();
}

/** تراکنش IMMEDIATE برای انتشار/به‌روزرسانی نسخه جاری */
export function txn<T>(fn: () => T): T {
  return db().transaction(fn).immediate();
}

export function setting(key: string, fallback: string): string {
  const row = db().query<{ value: string }, [string]>('SELECT value FROM app_setting WHERE key = ?').get(key);
  return row?.value ?? fallback;
}

export function setSetting(key: string, value: string): void {
  db().run(
    'INSERT INTO app_setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, value],
  );
}

export function staleMinutes(): number {
  const v = Number(setting('stale_after_minutes', String(config.staleAfterMinutes)));
  return Number.isFinite(v) && v > 0 ? v : 1440;
}

// ---------- انواع ردیف‌ها ----------
export type UserRow = {
  id: number;
  username: string | null;
  full_name: string;
  password_hash: string | null;
  mobile: string | null;
  email: string | null;
  status: 'pending' | 'active' | 'disabled';
  is_active: number;
  created_at: string;
  disabled_at: string | null;
  disabled_reason: string | null;
};

export type SessionRow = {
  id: number;
  token: string;
  user_id: number;
  csrf_token: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
};
