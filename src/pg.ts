import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SQL } from 'bun';

/**
 * دسترسی مستقیم به PostgreSQL برای اسکیمای این پروژه.
 * کد برنامه هنوز روی SQLite کار می‌کند؛ این ماژول پایهٔ مهاجرت است:
 * همان SQL استاندارد، با جای‌نگهدار `?` و شناسهٔ درج‌شده.
 */

export type Row = Record<string, unknown>;

/** رشتهٔ اتصال؛ خالی‌بودن آن یعنی PostgreSQL تنظیم نشده است */
export function databaseUrl(): string {
  return Bun.env.DATABASE_URL ?? '';
}

export function isConfigured(): boolean {
  return databaseUrl().length > 0;
}

/** جای‌نگهدار `?` را به `$1..$n` تبدیل می‌کند؛ داخل رشته‌ها و توضیح‌ها دست نمی‌زند */
export function toPgQuery(text: string): string {
  let out = '';
  let i = 0;
  let n = 0;
  let quote: string | null = null;
  while (i < text.length) {
    const ch = text[i]!;
    if (quote) {
      out += ch;
      if (ch === quote) {
        if (text[i + 1] === quote) {
          out += quote;
          i += 2;
          continue;
        }
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '-' && text[i + 1] === '-') {
      const end = text.indexOf('\n', i);
      const stop = end === -1 ? text.length : end;
      out += text.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '?') {
      n += 1;
      out += `$${n}`;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** فایل SQL را به دستورهای جدا می‌شکند (PostgreSQL چند دستور را در یک پیام نمی‌پذیرد) */
export function splitStatements(text: string): string[] {
  const out: string[] = [];
  let current = '';
  let i = 0;
  let quote: string | null = null;
  while (i < text.length) {
    const ch = text[i]!;
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (text[i + 1] === quote) {
          current += quote;
          i += 2;
          continue;
        }
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      i += 1;
      continue;
    }
    if (ch === '-' && text[i + 1] === '-') {
      const end = text.indexOf('\n', i);
      const stop = end === -1 ? text.length : end;
      current += text.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === ';') {
      if (current.trim()) out.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** عدد صحیح بزرگ و شمارش‌ها را به number تبدیل می‌کند تا شکل ردیف‌ها با SQLite یکی بماند */
function normalizeRow(row: Row): Row {
  for (const key of Object.keys(row)) {
    if (typeof row[key] === 'bigint') row[key] = Number(row[key]);
  }
  return row;
}

export type ExecResult = { changes: number; lastInsertRowid: number };

/** جدول‌هایی که ستون id ندارند */
const NO_ID_TABLES = new Set([
  'app_setting',
  'fiat_item_country',
  'idempotency',
  'permission',
  'role_permission',
  'schema_migration',
  'user_permission',
  'user_role',
  'user_scope',
]);

export class Pg {
  private readonly sql: SQL;

  constructor(url = databaseUrl()) {
    if (!url) throw new Error('DATABASE_URL تنظیم نشده است.');
    this.sql = new SQL(url, { bigint: true, max: 10 });
  }

  async all<T = Row>(text: string, params: unknown[] = []): Promise<T[]> {
    const rows = (await this.sql.unsafe(toPgQuery(text), params as never[])) as unknown as Row[];
    return rows.map(normalizeRow) as T[];
  }

  async get<T = Row>(text: string, params: unknown[] = []): Promise<T | null> {
    const rows = await this.all<T>(text, params);
    return rows[0] ?? null;
  }

  async run(text: string, params: unknown[] = []): Promise<ExecResult> {
    const insert = /^\s*insert\s+into\s+([a-z_]+)/i.exec(text);
    if (insert && !/returning/i.test(text) && !NO_ID_TABLES.has(insert[1]!.toLowerCase())) {
      // PostgreSQL شناسهٔ درج را خودکار برنمی‌گرداند؛ با RETURNING همان رفتار SQLite را می‌دهیم
      const rows = await this.all(`${text} RETURNING id`, params);
      return { changes: rows.length, lastInsertRowid: Number(rows[0]?.id ?? 0) };
    }
    const res = (await this.sql.unsafe(toPgQuery(text), params as never[])) as unknown as Row[] & { count?: number };
    return { changes: Number(res.count ?? 0), lastInsertRowid: 0 };
  }

  async tx<T>(fn: (tx: Pg) => Promise<T>): Promise<T> {
    return this.sql.begin(async (client: SQL) => {
      const scoped = Object.create(this) as Pg;
      Object.defineProperty(scoped, 'sql', { value: client });
      return fn(scoped);
    }) as Promise<T>;
  }

  async execScript(text: string): Promise<void> {
    for (const statement of splitStatements(text)) await this.sql.unsafe(statement);
  }

  async close(): Promise<void> {
    await this.sql.close();
  }
}

export function pgMigrationsDir(): string {
  return join(process.cwd(), 'migrations', 'postgres');
}

/** اعمال migrationهای PostgreSQL؛ فهرست فایل‌های تازه را برمی‌گرداند */
export async function migratePg(pg: Pg): Promise<string[]> {
  await pg.run(`CREATE TABLE IF NOT EXISTS schema_migration (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);
  const applied = new Set((await pg.all<{ name: string }>('SELECT name FROM schema_migration')).map((r) => r.name));
  const dir = pgMigrationsDir();
  if (!existsSync(dir)) throw new Error(`پوشه migration پیدا نشد: ${dir}`);
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const newly: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(dir, file), 'utf8');
    await pg.tx(async (tx) => {
      await tx.execScript(sql);
      await tx.run('INSERT INTO schema_migration (name, applied_at) VALUES (?, ?)', [file, new Date().toISOString()]);
    });
    newly.push(file);
  }
  return newly;
}

/** فهرست جدول‌ها و ستون‌ها؛ برای مقایسهٔ اسکیمای دو پایگاه‌داده */
export async function pgColumns(pg: Pg): Promise<Map<string, string[]>> {
  const rows = await pg.all<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`,
  );
  const out = new Map<string, string[]>();
  for (const row of rows) {
    const list = out.get(row.table_name) ?? [];
    list.push(row.column_name);
    out.set(row.table_name, list);
  }
  return out;
}
